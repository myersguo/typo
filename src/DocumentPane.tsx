import { BookOpen, FileText, X } from 'lucide-react'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, KeyboardEvent } from 'react'
import { contentText, type DocumentContent } from './document-content'
import { Editor, type DocumentChange, type EditorHandle } from './Editor'
import { Preview, type PreviewHandle } from './Preview'
import type { PreviewDocument } from './preview-document'
import {
  boundedRatio, platform,
  type Anchor, type Direction, type DocumentFile, type EditorRow, type EditorSide, type Heading, type Mode,
} from './platform'

type Pane = 'editor' | 'preview'
type Anchors = Record<Pane, Anchor | null>
type Layout = { active: boolean; mode: Mode; direction: Direction; editorSide: EditorSide; editorRow: EditorRow }

interface Props {
  file: DocumentFile
  viewId: string
  initialContent: DocumentContent
  initialChange?: DocumentChange
  previewDocument: PreviewDocument
  active: boolean
  focused: boolean
  outlineActive: boolean
  mode: Mode
  direction: Direction
  editorSide: EditorSide
  editorRow: EditorRow
  ratio: number
  sync: boolean
  language: 'en' | 'zh'
  onFocus?(): void
  onEditorBlur?(): void
  onChange(change: DocumentChange): void
  onRatio(ratio: number): void
  onOutline(items: Heading[]): void
  onError(error: unknown): void
  onImportImage(file?: File): void
  onOpenDocumentLink(reference: string, fragment?: string): void
}

export interface DocumentPaneHandle {
  applyChange(change: DocumentChange): void
  isComposing(): boolean
  afterInput(action: () => void): void
  focus(): void
  find(): void
  navigate(offset: number): void
  navigateFragment(fragment: string): void
  insertImage(relative: string): void
}

export type { DocumentChange } from './Editor'

const phrase = {
  en: {
    markdown: 'Markdown', source: 'Markdown source', text: 'Plain text',
    rendered: 'Rendered Markdown', preview: 'Preview', resize: 'Resize Markdown pane',
    find: 'Find in preview', next: 'Next', closeFind: 'Close find', noMatches: 'No matches',
    image: 'Image', counts: (index: number, total: number) => `${index} of ${total}`,
  },
  zh: {
    markdown: 'Markdown 源码', source: 'Markdown 源码', text: '纯文本',
    rendered: 'Markdown 预览', preview: '预览', resize: '调整 Markdown 窗格',
    find: '在预览中查找', next: '下一处', closeFind: '关闭查找', noMatches: '未找到匹配项',
    image: '图片', counts: (index: number, total: number) => `第 ${index} 处，共 ${total} 处`,
  },
}

export const DocumentPane = forwardRef<DocumentPaneHandle, Props>(function DocumentPane(props, ref) {
  const { active, direction, editorSide, editorRow, file, focused, language, ratio: requestedRatio, sync } = props
  const kind = file.kind ?? 'markdown'
  const requestedMode = kind === 'text' ? 'edit' : props.mode
  const { initialContent } = props
  const [layout, setLayout] = useState<Layout>({ active, mode: requestedMode, direction, editorSide, editorRow })
  const [frame, setFrame] = useState({ width: 600, height: 400 })
  const [, renderPreviewRevision] = useState(initialContent.revision)
  const [fragmentPending, setFragmentPending] = useState(false)
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ index: number; total: number }>()
  const editor = useRef<EditorHandle>(null)
  const preview = useRef<PreviewHandle>(null)
  const panes = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const latest = useRef(initialContent)
  const published = useRef(initialContent)
  const activePane = useRef<Pane>('editor')
  const anchors = useRef<Anchors>({ editor: null, preview: null })
  const suppressed = useRef<Record<Pane, number>>({ editor: 0, preview: 0 })
  const scrollingFrame = useRef(0)
  const composition = useRef(false)
  const compositionQueue = useRef<(() => void)[]>([])
  const applying = useRef(false)
  const dragAnchors = useRef<Anchors | null>(null)
  const pendingRestore = useRef<Anchors | null>(null)
  const pendingPreview = useRef<Anchor | null>(null)
  const pendingFragment = useRef<string | null>(null)
  const previewRevision = useRef(-1)
  const previousSync = useRef(sync)
  const words = phrase[language]
  const { mode } = layout
  const previewRequested = layout.active && kind === 'markdown' && (mode !== 'edit' || props.outlineActive || fragmentPending)
  const previewContent = published.current
  const previewSource = useMemo(() => ({
    revision: previewContent.revision,
    length: previewContent.doc.length,
    getText: () => contentText(previewContent),
  }), [previewContent])
  const usable = Math.max(0, (layout.direction === 'right' ? frame.width : frame.height) - 1)
  const minimum = layout.direction === 'right' ? 280 : 160
  const ratio = boundedRatio(requestedRatio, usable, minimum)
  const editorAfterPreview = layout.direction === 'right' ? layout.editorSide === 'right' : layout.editorRow === 'bottom'
  const dividerPosition = editorAfterPreview ? 1 - ratio : ratio
  const sourceId = `source-pane-${props.viewId}`

  useEffect(() => {
    const element = panes.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width || !entry.contentRect.height) return
      setFrame({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(scrollingFrame.current)
    }
  }, [])

  function captureAnchor(side: Pane): Anchor | null {
    if (side === 'editor' && mode !== 'preview') return editor.current?.getAnchor() ?? anchors.current.editor
    if (side === 'preview' && mode !== 'edit') return preview.current?.getAnchor() ?? anchors.current.preview
    return anchors.current[side]
  }

  function capture(): Anchors {
    return { editor: captureAnchor('editor'), preview: captureAnchor('preview') }
  }

  useLayoutEffect(() => {
    if (layout.active === active && mode === requestedMode && layout.direction === direction &&
      layout.editorSide === editorSide && layout.editorRow === editorRow) return
    cancelAnimationFrame(scrollingFrame.current)
    const position = layout.active ? capture() : { ...anchors.current }
    const primary = position[activePane.current] ?? position.editor ?? position.preview
    if (mode !== requestedMode) {
      setSearch(false)
      if (requestedMode === 'preview') position.preview = primary
      else if (mode === 'preview') position.editor ??= primary
      else if (sync && requestedMode === 'split') position.preview = primary
    }
    anchors.current = position
    pendingRestore.current = position
    pendingPreview.current = position.preview
    if (!active) previewRevision.current = -1
    setLayout({ active, mode: requestedMode, direction, editorSide, editorRow })
  }, [active, direction, editorSide, editorRow, requestedMode, layout, mode, sync])

  function move(side: Pane, anchor: Anchor | null) {
    if (!anchor) return
    suppressed.current[side] = performance.now() + 180
    if (side === 'editor') editor.current?.scrollToAnchor(anchor)
    else preview.current?.scrollToAnchor(anchor)
    anchors.current[side] = anchor
  }

  function restore(position: Anchors) {
    if (mode !== 'preview') move('editor', position.editor)
    if (mode !== 'edit') move('preview', position.preview)
  }

  function focus() {
    if (!layout.active) return
    if (mode === 'preview') preview.current?.focus()
    else editor.current?.focus()
  }

  useLayoutEffect(() => {
    if (!layout.active) return
    const position = pendingRestore.current
    pendingRestore.current = null
    let second = 0
    const first = requestAnimationFrame(() => {
      if (focused && (!panes.current?.contains(document.activeElement) ||
        document.activeElement?.closest('[hidden]'))) focus()
      second = requestAnimationFrame(() => { if (position) restore(position) })
    })
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second) }
  }, [layout, focused])

  useLayoutEffect(() => {
    const relink = !previousSync.current && sync
    previousSync.current = sync
    if (!relink || !layout.active || mode !== 'split' || previewRevision.current !== latest.current.revision) return
    const side = activePane.current
    move(side === 'editor' ? 'preview' : 'editor', captureAnchor(side))
  }, [sync, layout, mode])

  function publish(content: DocumentContent) {
    published.current = content
    if (previewRequested) renderPreviewRevision(content.revision)
  }

  function updateContent(content: DocumentContent) {
    latest.current = content
    if (!composition.current) publish(content)
  }

  function changed(change: DocumentChange) {
    updateContent(change.content)
    props.onChange(change)
  }

  function compose(composing: boolean) {
    composition.current = composing
    if (!composing) requestAnimationFrame(() => {
      if (composition.current) return
      publish(latest.current)
      for (const action of compositionQueue.current.splice(0)) action()
    })
  }

  function follow(side: Pane) {
    if (!layout.active || applying.current || suppressed.current[side] > performance.now()) return
    activePane.current = side
    cancelAnimationFrame(scrollingFrame.current)
    scrollingFrame.current = requestAnimationFrame(() => {
      const anchor = captureAnchor(side)
      if (!anchor) return
      anchors.current[side] = anchor
      if (mode === 'split' && sync && previewRevision.current === latest.current.revision) {
        move(side === 'editor' ? 'preview' : 'editor', anchor)
      }
    })
  }

  function previewCommitted(revision: number) {
    previewRevision.current = revision
    requestAnimationFrame(() => {
      if (previewRevision.current !== latest.current.revision) return
      if (navigateToPendingFragment()) return
      const pending = pendingPreview.current
      if (pending) {
        pendingPreview.current = null
        move('preview', pending)
      } else if (mode === 'split' && sync && !applying.current) {
        move('preview', activePane.current === 'editor' ? captureAnchor('editor') : anchors.current.preview)
      }
    })
  }

  function paneInput(side: Pane) {
    activePane.current = side
    suppressed.current[side] = 0
  }

  function moveDivider(next: number) {
    props.onRatio(boundedRatio(editorAfterPreview ? 1 - next : next, usable, minimum))
  }

  function dividerKey(event: KeyboardEvent<HTMLDivElement>) {
    const back = layout.direction === 'right' ? 'ArrowLeft' : 'ArrowUp'
    const next = layout.direction === 'right' ? 'ArrowRight' : 'ArrowDown'
    if (![back, next, 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const position = capture()
    let target = dividerPosition + (event.key === back ? -0.04 : 0.04)
    if (event.key === 'Home') target = editorAfterPreview ? 1 : 0
    else if (event.key === 'End') target = editorAfterPreview ? 0 : 1
    moveDivider(target)
    requestAnimationFrame(() => restore(position))
  }

  function find() {
    if (!layout.active) return
    if (mode !== 'preview') editor.current?.openFind()
    else {
      setSearch(true)
      requestAnimationFrame(() => searchInput.current?.focus())
    }
  }

  function searchPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setResult(preview.current?.find(query))
  }

  function closeFind() {
    setSearch(false)
    setResult(undefined)
    preview.current?.find('')
    preview.current?.focus()
  }

  function navigate(offset: number) {
    if (mode !== 'preview') move('editor', { offset, fraction: 0 })
    if (mode !== 'edit') move('preview', { offset, fraction: 0 })
  }

  function navigateToPendingFragment() {
    const fragment = pendingFragment.current
    if (fragment === null || !layout.active || previewRevision.current !== latest.current.revision) return false
    pendingFragment.current = null
    setFragmentPending(false)
    const offset = preview.current?.findHeading(fragment)
    if (offset === undefined) return false
    pendingPreview.current = null
    navigate(offset)
    return true
  }

  useImperativeHandle(ref, () => ({
    applyChange(change) {
      if (change.content.revision <= latest.current.revision) return
      editor.current?.applyChange(change)
      updateContent(change.content)
    },
    isComposing: () => composition.current,
    afterInput(action) {
      if (composition.current) compositionQueue.current.push(action)
      else action()
    },
    focus,
    find,
    navigate,
    navigateFragment(fragment) {
      if (kind !== 'markdown') return
      pendingFragment.current = fragment
      if (!navigateToPendingFragment() && pendingFragment.current !== null) setFragmentPending(true)
    },
    insertImage(relative) {
      if (kind !== 'markdown') return
      const view = editor.current?.getView()
      view?.dispatch(view.state.replaceSelection(`![${words.image}](${relative})`))
      if (focused) editor.current?.focus()
    },
  }))

  const loadImage = useCallback((reference: string) => platform.getImage(file.documentId, reference), [file.documentId, file.path])
  const error = useRef(props.onError)
  error.current = props.onError
  const openLink = useCallback((href: string) => { void platform.openExternal(href).catch(error.current) }, [])
  const documentLink = useRef(props.onOpenDocumentLink)
  documentLink.current = props.onOpenDocumentLink
  const openDocumentLink = useCallback((reference: string, fragment?: string) => {
    documentLink.current(reference, fragment)
  }, [])

  return <div ref={panes} className={`panes mode-${mode} direction-${layout.direction}${editorAfterPreview ? ' editor-after-preview' : ''}`}
    data-document-id={file.documentId} hidden={!layout.active}
    style={{ '--split-percent': `${(dividerPosition * 100).toFixed(3)}%` } as CSSProperties}
    onFocusCapture={props.onFocus} onPointerDownCapture={props.onFocus}>
    <section id={sourceId} className="pane source-pane" aria-label={kind === 'markdown' ? words.source : words.text}
      hidden={mode === 'preview'}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) props.onEditorBlur?.()
      }}
      onPointerDown={() => paneInput('editor')} onWheel={() => paneInput('editor')} onKeyDown={() => paneInput('editor')}
      onDragOver={kind === 'markdown' ? event => {
        if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault()
      } : undefined}
      onDrop={kind === 'markdown' ? event => {
        const image = Array.from(event.dataTransfer.files).find(item => item.type.startsWith('image/'))
        if (image) { event.preventDefault(); props.onImportImage(image) }
      } : undefined}
      onPasteCapture={kind === 'markdown' ? event => {
        const image = Array.from(event.clipboardData.files).find(item => item.type.startsWith('image/'))
        if (image) { event.preventDefault(); props.onImportImage(image) }
      } : undefined}>
      {mode === 'split' && <div className="pane-label"><FileText /> {words.markdown}</div>}
      <Editor ref={editor} initial={initialContent} initialChange={props.initialChange} kind={kind} language={language} onChange={changed}
        onScroll={() => follow('editor')} onCompositionChange={compose} />
    </section>
    {mode === 'split' && <div className="splitter" tabIndex={0} role="separator"
      aria-label={words.resize} aria-controls={sourceId}
      aria-orientation={layout.direction === 'right' ? 'vertical' : 'horizontal'}
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={Math.round(boundedRatio(0, usable, minimum) * 100)}
      aria-valuemax={Math.round(boundedRatio(1, usable, minimum) * 100)}
      onKeyDown={dividerKey} onPointerDown={event => {
        event.preventDefault()
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        dragAnchors.current = capture()
        applying.current = true
      }} onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
        const bounds = panes.current?.getBoundingClientRect()
        if (bounds && usable) {
          moveDivider(layout.direction === 'right'
            ? (event.clientX - bounds.left) / bounds.width
            : (event.clientY - bounds.top) / bounds.height)
        }
      }} onLostPointerCapture={() => {
        applying.current = false
        if (dragAnchors.current) restore(dragAnchors.current)
        dragAnchors.current = null
      }} />}
    {kind === 'markdown' && layout.active && <section className="pane render-pane" aria-label={words.rendered}
      hidden={mode === 'edit'}
      onPointerDown={() => paneInput('preview')} onWheel={() => paneInput('preview')} onKeyDown={() => paneInput('preview')}>
      {mode === 'split' && <div className="pane-label"><BookOpen /> {words.preview}</div>}
      {search && mode === 'preview' && <form className="preview-find" onSubmit={searchPreview} onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); closeFind() }
      }}>
        <input ref={searchInput} aria-label={words.find} placeholder={words.find} value={query}
          onChange={event => {
            const value = event.target.value
            setQuery(value)
            setResult(value ? preview.current?.find(value, false, true) : undefined)
            if (!value) preview.current?.find('')
          }} />
        <span role="status">{result && (result.total ? words.counts(result.index + 1, result.total) : words.noMatches)}</span>
        <button className="secondary" type="submit">{words.next}</button>
        <button className="icon-button" type="button" aria-label={words.closeFind} onClick={closeFind}><X /></button>
      </form>}
      <Preview ref={preview} previewDocument={props.previewDocument} source={previewSource} viewId={props.viewId}
        active={mode !== 'edit'} outlineActive={props.outlineActive}
        fragmentPending={fragmentPending} language={language}
        onScroll={() => follow('preview')} onCommit={previewCommitted} onOutline={props.onOutline}
        onLayoutChange={() => {
          if (mode === 'split' && sync && !applying.current && previewRevision.current === latest.current.revision) {
            move('preview', activePane.current === 'editor' ? captureAnchor('editor') : anchors.current.preview)
          }
        }}
        getImage={loadImage} openExternal={openLink} openDocumentLink={openDocumentLink} />
    </section>}
  </div>
})
