import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import { defaultKeymap, history, historyField, historyKeymap, invertedEffects } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { closeSearchPanel, highlightSelectionMatches, openSearchPanel, search, searchKeymap, searchPanelOpen } from '@codemirror/search'
import { Annotation, Compartment, EditorState, MapMode, StateEffect, StateField, Transaction, type ChangeSet } from '@codemirror/state'
import {
  EditorView, highlightActiveLine, keymap, lineNumbers, type ViewUpdate,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import type { Anchor, Snapshot } from './platform'

type Initial = Omit<Snapshot, 'revision'> & { revision?: number }
type EditorKind = 'markdown' | 'text'
type Language = 'en' | 'zh'
type LineEndingState = { values: string[]; preferred: string }

export interface DocumentChange {
  snapshot: Snapshot
  changes: ChangeSet
  fromRevision: number
  endings: LineEndingState
  history: unknown
}

interface EditorProps {
  initial: Initial
  initialChange?: DocumentChange
  kind?: EditorKind
  language?: Language
  onChange(change: DocumentChange): void
  onScroll?(): void
  onReady?(): void
  onCompositionChange?(composing: boolean): void
}

export type ViewAnchor = Anchor
export type { Snapshot }

export interface EditorHandle {
  applyChange(change: DocumentChange): void
  getAnchor(): Anchor | null
  scrollToAnchor(anchor: Anchor): void
  focus(): void
  openFind(): void
  getView(): EditorView | null
}

type EndingMark = { offset: number; ending: string }
const mirrored = Annotation.define<boolean>()
const replaceEndings = StateEffect.define<LineEndingState>()
const mirrorHistory = new Compartment()

const restoreEndings = StateEffect.define<EndingMark[]>({
  map: (marks, change) => marks.flatMap(mark => {
    const offset = change.mapPos(mark.offset, 1, MapMode.TrackAfter)
    return offset === null ? [] : [{ offset, ending: mark.ending }]
  }),
})

function preferredEnding(endings: string[]) {
  const counts = new Map<string, number>()
  for (const ending of endings) counts.set(ending, (counts.get(ending) ?? 0) + 1)
  let preferred = 'lf'
  let highest = 0
  for (const [ending, count] of counts) {
    if (count > highest) {
      preferred = ending
      highest = count
    }
  }
  return preferred
}

const lineEndings = StateField.define<LineEndingState>({
  create: () => ({ values: [], preferred: 'lf' }),
  update(previous, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(replaceEndings)) return effect.value
    }
    if (!transaction.docChanged) return previous
    const changes: { first: number; last: number; count: number }[] = []
    transaction.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
      const first = transaction.startState.doc.lineAt(from).number - 1
      const last = transaction.startState.doc.lineAt(to).number - 1
      const count = inserted.lines - 1
      if (first !== last || count) changes.push({ first, last, count })
    })
    if (!changes.length) return previous

    const values: string[] = []
    let index = 0
    for (const { first, last, count } of changes) {
      while (index < first) values.push(previous.values[index++])
      for (let i = 0; i < count; i++) values.push(previous.preferred)
      index = last
    }
    while (index < previous.values.length) values.push(previous.values[index++])

    // History rebuilds the text then restores the styles of newline characters it brought back.
    for (const effect of transaction.effects) {
      if (!effect.is(restoreEndings)) continue
      for (const mark of effect.value) {
        if (transaction.newDoc.sliceString(mark.offset, mark.offset + 1) === '\n') {
          values[transaction.newDoc.lineAt(mark.offset).number - 1] = mark.ending
        }
      }
    }
    return { values, preferred: previous.preferred }
  },
})

function invertEndings(transaction: Transaction): StateEffect<EndingMark[]>[] {
  const { doc } = transaction.startState
  const values = transaction.startState.field(lineEndings).values
  const marks: EndingMark[] = []
  transaction.changes.iterChangedRanges((from, to) => {
    const first = doc.lineAt(from).number
    const last = doc.lineAt(to).number
    for (let number = first; number < last; number++) {
      marks.push({ offset: doc.line(number).to, ending: values[number - 1] })
    }
  })
  return marks.length ? [restoreEndings.of(marks)] : []
}

const sourceTheme = EditorView.theme({
  '&': { height: '100%', minHeight: '0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { overflow: 'auto', overscrollBehavior: 'contain' },
  '.cm-content': { boxSizing: 'border-box', caretColor: 'var(--accent-ink)' },
  '.cm-gutters': { color: 'var(--muted)', backgroundColor: 'transparent', border: '0' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '28px', padding: '0 5px 0 8px' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-focused .cm-activeLine': { backgroundColor: 'var(--code-bg)' },
  '.cm-content::selection, .cm-content ::selection':
    { backgroundColor: 'var(--selection) !important' },
  '.cm-searchMatch': { backgroundColor: 'var(--warning-bg)', color: 'var(--warning-ink)' },
  '.cm-searchMatch.cm-searchMatch-selected': { outline: '1px solid var(--focus)' },
})

const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--cm-keyword)', fontWeight: '650' },
  { tag: tags.strong, fontWeight: '650' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.monospace, tags.string], color: 'var(--cm-string)' },
  { tag: [tags.quote, tags.comment, tags.processingInstruction], color: 'var(--cm-comment)' },
  { tag: [tags.link, tags.url], color: 'var(--accent-ink)' },
  { tag: tags.number, color: 'var(--cm-number)' },
  { tag: [tags.keyword, tags.atom, tags.bool, tags.null], color: 'var(--cm-keyword)' },
  { tag: [tags.typeName, tags.className, tags.propertyName], color: 'var(--accent-ink)' },
  { tag: [tags.regexp, tags.escape], color: 'var(--cm-number)' },
])

const editorLanguage = new Compartment()
const editorSyntax = new Compartment()
const chinesePhrases = {
  Find: '查找',
  Replace: '替换',
  next: '下一处',
  previous: '上一处',
  all: '全部选中',
  'match case': '区分大小写',
  regexp: '正则',
  'by word': '全字匹配',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'Go to line': '跳转到行',
  go: '跳转',
  'current match': '当前匹配',
  'on line': '所在行',
  'replaced match on line $': '已替换第 $ 行的匹配项',
  'replaced $ matches': '已替换 $ 项',
  'Control character': '控制字符',
}

function languageSettings(kind: EditorKind, language: Language) {
  const label = language === 'zh'
    ? (kind === 'markdown' ? 'Markdown 编辑器' : '纯文本编辑器')
    : (kind === 'markdown' ? 'Markdown editor' : 'Plain text editor')
  return [EditorState.phrases.of(language === 'zh' ? chinesePhrases : {}),
    EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false' })]
}

function syntaxSettings(kind: EditorKind) {
  return kind === 'markdown' ? [
    markdown({ base: markdownLanguage, codeLanguages: languages, completeHTMLTags: false, pasteURLAsLink: false }),
    syntaxHighlighting(markdownHighlight),
  ] : []
}

export function createEditorState(
  initial: Initial,
  onUpdate?: (update: ViewUpdate) => void,
  kind: EditorKind = 'markdown',
  language: Language = 'en',
  initialChange?: DocumentChange,
) {
  return EditorState.create({
    doc: initial.text,
    extensions: [
      lineEndings.init(() => initialChange?.endings ?? { values: initial.lineEndings, preferred: preferredEnding(initial.lineEndings) }),
      invertedEffects.of(invertEndings),
      history(),
      mirrorHistory.of(initialChange ? historyField.init(() => initialChange.history) : []),
      lineNumbers(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      editorSyntax.of(syntaxSettings(kind)),
      sourceTheme,
      EditorView.lineWrapping,
      editorLanguage.of(languageSettings(kind, language)),
      keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap]),
      ...(onUpdate ? [EditorView.updateListener.of(onUpdate)] : []),
    ],
  })
}

export function editorSnapshot(state: EditorState, bom: boolean, revision: number): Snapshot {
  const original = state.field(lineEndings).values
  let endings = original
  if (original.includes('cr')) {
    const lines = state.doc.iterLines()
    for (let index = 0; index < original.length; index++) {
      const line = lines.next().value
      // A bare CR followed by LF at an empty line would decode as one CRLF.
      if (line === '' && original[index - 1] === 'cr' && original[index] === 'lf') {
        if (endings === original) endings = original.slice()
        endings[index] = 'crlf'
      }
    }
  }
  return { text: state.doc.toString(), bom, lineEndings: endings, revision }
}

function upperVisibleAnchor(view: EditorView): Anchor | null {
  const scroll = view.scrollDOM
  if (!scroll.clientHeight) return null
  if (scroll.scrollTop <= 1) return { offset: 0, fraction: 0 }
  if (scroll.scrollTop >= scroll.scrollHeight - scroll.clientHeight - 1) {
    return { offset: view.state.doc.length, fraction: 1 }
  }
  const relativeTop = scroll.getBoundingClientRect().top - view.documentTop
  const block = view.lineBlockAtHeight(relativeTop)
  const fraction = Math.min(1, Math.max(0, (relativeTop - block.top) / Math.max(1, block.height)))
  return { offset: block.from, fraction }
}

export const Editor = forwardRef<EditorHandle, EditorProps>(function Editor(props, ref) {
  const mount = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorView>(null)
  const callbacks = useRef(props)
  const initial = useRef(props.initial)
  const initialChange = useRef(props.initialChange)
  const revision = useRef(initial.current.revision ?? 0)
  const language = useRef(props.language ?? 'en')
  const kind = useRef(props.kind ?? 'markdown')

  useLayoutEffect(() => { callbacks.current = props })

  useLayoutEffect(() => {
    if (!mount.current) return
    const view = new EditorView({
      parent: mount.current,
      state: createEditorState(initial.current, update => {
        if (!update.docChanged || update.transactions.some(tr => tr.annotation(mirrored))) return
        const fromRevision = revision.current++
        callbacks.current.onChange({
          snapshot: editorSnapshot(update.state, initial.current.bom, revision.current),
          changes: update.changes,
          fromRevision,
          endings: update.state.field(lineEndings),
          history: update.state.field(historyField),
        })
      }, kind.current, language.current, initialChange.current),
    })
    editor.current = view

    const scroll = () => callbacks.current.onScroll?.()
    const composeStart = () => callbacks.current.onCompositionChange?.(true)
    const composeEnd = () => callbacks.current.onCompositionChange?.(false)
    view.scrollDOM.addEventListener('scroll', scroll, { passive: true })
    view.contentDOM.addEventListener('compositionstart', composeStart)
    view.contentDOM.addEventListener('compositionend', composeEnd)
    callbacks.current.onReady?.()

    return () => {
      view.scrollDOM.removeEventListener('scroll', scroll)
      view.contentDOM.removeEventListener('compositionstart', composeStart)
      view.contentDOM.removeEventListener('compositionend', composeEnd)
      view.destroy()
      editor.current = null
    }
  }, [])

  useLayoutEffect(() => {
    const next = props.language ?? 'en'
    const nextKind = props.kind ?? 'markdown'
    const view = editor.current
    if (!view || (language.current === next && kind.current === nextKind)) return
    const changedLanguage = language.current !== next
    const wasFinding = changedLanguage && searchPanelOpen(view.state)
    const hadFocus = view.dom.contains(document.activeElement)
    view.dispatch({ effects: [
      editorLanguage.reconfigure(languageSettings(nextKind, next)),
      ...(kind.current === nextKind ? [] : [editorSyntax.reconfigure(syntaxSettings(nextKind))]),
    ] })
    language.current = next
    kind.current = nextKind
    if (wasFinding) {
      closeSearchPanel(view)
      if (hadFocus) openSearchPanel(view)
    }
  }, [props.language, props.kind])

  useImperativeHandle(ref, () => ({
    applyChange(change) {
      const view = editor.current
      if (!view || change.snapshot.revision <= revision.current) return
      const changes = revision.current === change.fromRevision && change.changes.length === view.state.doc.length
        ? change.changes
        : { from: 0, to: view.state.doc.length, insert: change.snapshot.text }
      revision.current = change.snapshot.revision
      const update = view.state.update({
        changes,
        effects: replaceEndings.of(change.endings),
        annotations: [mirrored.of(true), Transaction.addToHistory.of(false)],
        filter: false,
      })
      // The shared history already uses the new document's coordinates.
      const historyUpdate = update.state.update({
        effects: mirrorHistory.reconfigure(historyField.init(() => change.history)),
      })
      view.dispatch([update, historyUpdate])
    },
    getAnchor() {
      return editor.current ? upperVisibleAnchor(editor.current) : null
    },
    scrollToAnchor(anchor) {
      const view = editor.current
      if (!view) return
      view.requestMeasure({
        key: mount,
        read(current) {
          const scroll = current.scrollDOM
          if (!scroll.clientHeight) return null
          const { offset, fraction } = anchor
          if (offset === 0 && fraction === 0) return 0
          if (offset >= current.state.doc.length && fraction >= 1) return scroll.scrollHeight
          const block = current.lineBlockAt(Math.max(0, Math.min(current.state.doc.length, offset)))
          return scroll.scrollTop + current.documentTop - scroll.getBoundingClientRect().top + block.top + block.height * fraction
        },
        write(top, current) {
          if (top !== null && Math.abs(current.scrollDOM.scrollTop - top) > 1) current.scrollDOM.scrollTop = top
        },
      })
    },
    focus() { editor.current?.focus() },
    openFind() { if (editor.current) openSearchPanel(editor.current) },
    getView() { return editor.current },
  }), [])

  return <div ref={mount} className="editor-mount" />
})
