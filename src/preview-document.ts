import type { RootContent } from 'mdast'
import type { MarkdownDocument, MarkdownRequest, MarkdownResponse } from './markdown'

export interface PreviewSource {
  revision: number
  length: number
  getText(): string
}

export interface BlockContent {
  node: RootContent
  text: string
  from: number
  linePrefix: string
}

interface RenderBlock {
  key: number
  from: number
  content: BlockContent
}

interface RenderReferences {
  definitions: MarkdownDocument['definitions']
  headingIds: Set<string>
}

interface ParsedPreview {
  request: MarkdownRequest
  result: MarkdownDocument
  blocks: RenderBlock[]
  references: RenderReferences
}

interface PreviewState {
  parsed?: ParsedPreview
  failedRevision?: number
}

const empty: PreviewState = {}
export const manualPreviewLength = 650_000

function sameReferences(previous: RenderReferences, current: MarkdownDocument) {
  if (previous.definitions.size !== current.definitions.size || previous.headingIds.size !== current.headings.size) return false
  for (const [id, definition] of current.definitions) {
    const existing = previous.definitions.get(id)
    if (!existing || existing.url !== definition.url || existing.title !== definition.title) return false
  }
  for (const id of current.headings.keys()) if (!previous.headingIds.has(id)) return false
  return true
}

function renderBlocks(text: string, result: MarkdownDocument, previous: RenderBlock[], nextKey: () => number) {
  const blocks = result.tree.children.flatMap(node => {
    if (node.type === 'definition') return []
    const from = node.position?.start.offset ?? 0
    const lineStart = from ? text.lastIndexOf('\n', from - 1) + 1 : 0
    // A fence's source position omits its leading indent, which affects its contents.
    return [{ node, text: text.slice(from, node.position?.end.offset), from, linePrefix: text.slice(lineStart, from) }]
  })
  const same = (content: BlockContent, block: RenderBlock) =>
    content.node.type === block.content.node.type && content.text === block.content.text &&
    content.linePrefix === block.content.linePrefix
  // Edits usually leave most top-level blocks intact. Compare both ends so that
  // inserting text near the top preserves the content and keys of the suffix.
  let first = 0
  const common = Math.min(blocks.length, previous.length)
  while (first < common && same(blocks[first], previous[first])) first++
  let tail = 0
  while (first + tail < common && same(blocks[blocks.length - tail - 1], previous[previous.length - tail - 1])) tail++
  return blocks.map((block, index): RenderBlock => {
    const existing = index < first ? previous[index]
      : index >= blocks.length - tail ? previous[previous.length - blocks.length + index] : undefined
    if (existing) return { ...existing, from: block.from }
    return { key: nextKey(), from: block.from, content: block }
  })
}

export class PreviewDocument {
  private listeners = new Set<() => void>()
  private sources = new Map<string, PreviewSource>()
  private state: PreviewState = empty
  private worker?: Worker
  private workerUnavailable = false
  private running?: MarkdownRequest
  private pending?: PreviewSource
  private timer?: ReturnType<typeof setTimeout>
  private burstStarted?: number
  private nextKey = 0

  constructor(private documentId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) {
        this.stop()
        this.state = empty
      }
    }
  }

  getState = () => this.state

  request(viewId: string, source: PreviewSource | undefined, immediate = false, force = false) {
    const previous = this.latest()
    if (source) this.sources.set(viewId, source)
    else this.sources.delete(viewId)
    const latest = this.latest()
    if (!latest) {
      this.stop()
      return
    }
    if (!force && latest.revision === previous?.revision &&
      (this.running?.revision === latest.revision || this.state.parsed?.request.revision === latest.revision ||
        this.state.failedRevision === latest.revision || this.pending?.revision === latest.revision && !immediate)) return
    clearTimeout(this.timer)
    this.timer = undefined
    if (!force && (this.state.parsed?.request.revision === latest.revision || this.running?.revision === latest.revision)) {
      this.pending = undefined
      this.burstStarted = undefined
      return
    }
    this.pending = latest
    if (immediate) this.dispatch()
    else {
      const now = performance.now()
      this.burstStarted ??= now
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.dispatch()
      }, Math.max(0, Math.min(40, this.burstStarted + 120 - now)))
    }
  }

  private latest() {
    let latest: PreviewSource | undefined
    for (const source of this.sources.values()) if (!latest || source.revision > latest.revision) latest = source
    return latest
  }

  private stop() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.burstStarted = undefined
    this.pending = undefined
    this.running = undefined
    this.worker?.terminate()
    this.worker = undefined
  }

  private deliver(request: MarkdownRequest, response: MarkdownResponse) {
    if (this.running !== request) return
    this.running = undefined
    if (response.documentId === request.documentId && response.revision === request.revision &&
      this.latest()?.revision === request.revision) {
      if ('result' in response) {
        const { parsed } = this.state
        const { result } = response
        const references = parsed && sameReferences(parsed.references, result) ? parsed.references
          : { definitions: result.definitions, headingIds: new Set(result.headings.keys()) }
        this.state = {
          parsed: { request, result, references,
            blocks: renderBlocks(request.text, result, parsed?.references === references ? parsed.blocks : [], () => this.nextKey++) },
        }
      } else this.state = { ...this.state, failedRevision: request.revision }
      for (const listener of this.listeners) listener()
    }
    if (!this.timer) this.dispatch()
  }

  private async parseInWindow(request: MarkdownRequest) {
    const { documentId, revision, text } = request
    try {
      const { parseMarkdown } = await import('./markdown')
      if (this.running === request && this.latest()?.revision === revision) {
        this.deliver(request, { documentId, revision, result: parseMarkdown(text) })
      } else this.deliver(request, { documentId, revision, error: 'Preview unavailable' })
    } catch {
      this.deliver(request, { documentId, revision, error: 'Preview unavailable' })
    }
  }

  private dispatch() {
    const source = this.pending
    if (this.running || !source) return
    this.pending = undefined
    this.burstStarted = undefined
    const request = { documentId: this.documentId, revision: source.revision, text: source.getText() }
    this.running = request

    if (!this.worker && !this.workerUnavailable) {
      try {
        const worker = new Worker(new URL('./markdown.worker.ts', import.meta.url), { type: 'module' })
        this.worker = worker
        worker.onmessage = ({ data }: MessageEvent<MarkdownResponse>) => {
          if (this.worker === worker && this.running) this.deliver(this.running, data)
        }
        worker.onerror = event => {
          event.preventDefault()
          if (this.worker !== worker) return
          worker.terminate()
          this.worker = undefined
          this.workerUnavailable = true
          if (this.running) void this.parseInWindow(this.running)
        }
      } catch {
        this.workerUnavailable = true
      }
    }
    if (this.worker) this.worker.postMessage(request)
    else void this.parseInWindow(request)
  }
}
