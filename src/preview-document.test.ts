import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseMarkdown, type MarkdownRequest, type MarkdownResponse } from './markdown'
import { PreviewDocument } from './preview-document'

class ControlledWorker {
  static instances: ControlledWorker[] = []
  private queue: MarkdownRequest[] = []
  onmessage?: (event: { data: MarkdownResponse }) => void
  postMessage = vi.fn((request: MarkdownRequest) => { this.queue.push(request) })
  terminate = vi.fn()

  constructor() {
    ControlledWorker.instances.push(this)
  }

  reply() {
    const request = this.queue.shift()
    if (!request) throw new Error('No pending worker message')
    const { documentId, revision, text } = request
    this.onmessage?.({ data: { documentId, revision, result: parseMarkdown(text) } })
  }
}

function source(revision: number, text: string) {
  return { revision, length: text.length, getText: vi.fn(() => text) }
}

beforeEach(() => {
  ControlledWorker.instances = []
  vi.stubGlobal('Worker', ControlledWorker)
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('document preview scheduling', () => {
  it('does no work without demand and cancels a request before materializing its text', () => {
    const document = new PreviewDocument('note')
    document.request('left', undefined)
    vi.advanceTimersByTime(120)
    expect(ControlledWorker.instances).toHaveLength(0)
    const pending = source(1, '# Hidden')
    document.request('left', pending)
    vi.advanceTimersByTime(20)
    document.request('left', undefined)
    vi.advanceTimersByTime(120)
    expect(ControlledWorker.instances).toHaveLength(0)
    expect(pending.getText).not.toHaveBeenCalled()
    expect(document.getState().parsed).toBeUndefined()
  })

  it('shares one request per revision and keeps work alive for the remaining view', () => {
    const document = new PreviewDocument('note')
    const left = source(1, '# Shared')
    const right = source(1, '# Shared')
    document.request('left', left, true)
    document.request('right', right, true)
    const [worker] = ControlledWorker.instances
    expect(ControlledWorker.instances).toHaveLength(1)
    expect(left.getText).toHaveBeenCalledTimes(1)
    expect(right.getText).not.toHaveBeenCalled()
    expect(worker.postMessage).toHaveBeenCalledTimes(1)

    document.request('left', undefined)
    expect(worker.terminate).not.toHaveBeenCalled()
    worker.reply()
    expect(document.getState().parsed?.result.outline.map(item => item.text)).toEqual(['Shared'])
    document.request('right', undefined)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale reply and dispatches only the latest change after a typing burst', () => {
    const document = new PreviewDocument('note')
    const changed = vi.fn()
    document.subscribe(changed)
    const first = source(1, '# Old')
    const skipped = source(2, '# Interim')
    const latest = source(3, '# Current')
    document.request('left', first, true)
    const [worker] = ControlledWorker.instances
    document.request('left', skipped)
    vi.advanceTimersByTime(20)
    document.request('left', latest)
    vi.advanceTimersByTime(40)
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
    worker.reply()
    expect(changed).not.toHaveBeenCalled()
    expect(document.getState().parsed).toBeUndefined()
    expect(skipped.getText).not.toHaveBeenCalled()
    expect(latest.getText).toHaveBeenCalledTimes(1)
    expect(worker.postMessage).toHaveBeenCalledTimes(2)
    worker.reply()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(document.getState().parsed?.request.revision).toBe(3)
    expect(document.getState().parsed?.result.outline.map(item => item.text)).toEqual(['Current'])
  })
})

describe('document preview block reuse', () => {
  it('reuses the body of an unchanged block at its updated source offset', () => {
    const document = new PreviewDocument('note')
    const fence = '```mermaid\nflowchart LR\nA --> B\n```'
    document.request('left', source(1, `Short intro\n\n${fence}`), true)
    const [worker] = ControlledWorker.instances
    worker.reply()
    const old = document.getState().parsed?.blocks[1]

    const changedText = `A longer introduction\n\n${fence}`
    document.request('left', source(2, changedText), true)
    worker.reply()
    const updated = document.getState().parsed?.blocks[1]
    expect(updated?.from).toBe(changedText.indexOf(fence))
    expect(updated?.key).toBe(old?.key)
    expect(updated?.content).toBe(old?.content)
  })

  it('rebuilds a paragraph when a newly defined reference changes its inline syntax', () => {
    const document = new PreviewDocument('note')
    document.request('left', source(1, '[Docs]'), true)
    const [worker] = ControlledWorker.instances
    worker.reply()
    expect(document.getState().parsed?.blocks[0].content.node).toMatchObject({
      type: 'paragraph', children: [{ type: 'text' }],
    })

    document.request('left', source(2, '[Docs]\n\n[Docs]: ./docs.md'), true)
    worker.reply()
    expect(document.getState().parsed?.blocks[0].content.node).toMatchObject({
      type: 'paragraph', children: [{ type: 'linkReference' }],
    })
  })

  it('rebuilds a code block after a change to its opening fence indentation', () => {
    const document = new PreviewDocument('note')
    const fence = '```js\n  const x = 1\n```'
    document.request('left', source(1, fence), true)
    const [worker] = ControlledWorker.instances
    worker.reply()
    expect(document.getState().parsed?.blocks[0].content.node).toMatchObject({ value: '  const x = 1' })

    document.request('left', source(2, '  ' + fence), true)
    worker.reply()
    expect(document.getState().parsed?.blocks[0].content.node).toMatchObject({ value: 'const x = 1' })
  })
})
