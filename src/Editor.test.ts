import { redo, undo, undoDepth } from '@codemirror/commands'
import { LanguageDescription, syntaxTree } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { classHighlighter, highlightTree } from '@lezer/highlight'
import { Text, Transaction, type TransactionSpec } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import { contentSnapshot, contentText, documentContent, sameContent } from './document-content'
import { createEditorState, editorSnapshot } from './Editor'

function session(text: string, lineEndings: string[]) {
  let state = createEditorState({ text, lineEndings, bom: true })
  const dispatch = (transaction: Transaction) => { state = transaction.state }
  return {
    edit: (...specs: TransactionSpec[]) => dispatch(state.update(...specs)),
    undo: () => undo({ state, dispatch }),
    redo: () => redo({ state, dispatch }),
    undoDepth: () => undoDepth(state),
    snapshot: () => editorSnapshot(state, true, 0),
  }
}

describe('editor document snapshots', () => {
  it('preserves mixed endings, a BOM, an emoji and no final newline when only text changes', () => {
    const doc = session('repeat\nrepeat\n中文😀\nlast', ['crlf', 'lf', 'cr'])
    const original = doc.snapshot()
    doc.edit({ changes: { from: 14, to: 16, insert: 'English' } })
    expect(doc.snapshot()).toEqual({
      ...original, text: 'repeat\nrepeat\nEnglish😀\nlast',
    })
    expect(doc.undo()).toBe(true)
    expect(doc.snapshot()).toEqual(original)
  })

  it('restores the styles of deleted newlines when undoing and redoing a split and join', () => {
    const doc = session('a\nb\nc\nd\n', ['crlf', 'lf', 'crlf', 'cr'])
    const original = doc.snapshot()
    doc.edit({ changes: [{ from: 3, to: 4 }, { from: 6, insert: 'α\nβ\n' }] })
    const edited = doc.snapshot()
    expect(edited.lineEndings).toEqual(['crlf', 'crlf', 'crlf', 'crlf', 'cr'])
    expect(doc.undo()).toBe(true)
    expect(doc.snapshot()).toEqual(original)
    expect(doc.redo()).toBe(true)
    expect(doc.snapshot()).toEqual(edited)
  })

  it('does not use line content as a key when removing and restoring identical lines', () => {
    const doc = session('same\nsame\nsame\nsame', ['crlf', 'lf', 'cr'])
    const original = doc.snapshot()
    doc.edit({ changes: { from: 5, to: 10 } })
    expect(doc.snapshot().lineEndings).toEqual(['crlf', 'cr'])
    expect(doc.undo()).toBe(true)
    expect(doc.snapshot()).toEqual(original)
  })

  it('restores all removed newline styles in a single grouped delete', () => {
    const doc = session('ab\ncd\nef\ngh', ['lf', 'crlf', 'cr'])
    const original = doc.snapshot()
    for (const time of [10, 27, 40, 59]) {
      doc.edit({ changes: { from: 2, to: 3 }, userEvent: 'delete.forward', annotations: Transaction.time.of(time) })
    }
    expect(doc.undoDepth()).toBe(1)
    const edited = doc.snapshot()
    expect(edited.lineEndings).toEqual(['cr'])
    expect(doc.undo()).toBe(true)
    expect(doc.snapshot()).toEqual(original)
    expect(doc.redo()).toBe(true)
    expect(doc.snapshot()).toEqual(edited)
  })

  it('maps restored newline styles through non-historical changes', () => {
    const doc = session('ab\ncd\nef', ['crlf', 'lf'])
    doc.edit({ changes: { from: 2, to: 3 } })
    doc.edit({ changes: { from: 0, insert: '0\n' }, annotations: Transaction.addToHistory.of(false) })
    expect(doc.undo()).toBe(true)
    expect(doc.snapshot().text).toBe('0\nab\ncd\nef')
    expect(doc.snapshot().lineEndings).toEqual(['crlf', 'crlf', 'lf'])
  })

  it('uses LF for newline insertion into a new document', () => {
    const doc = session('', [])
    doc.edit({ changes: { from: 0, insert: '正文\n' } })
    expect(doc.snapshot().lineEndings).toEqual(['lf'])
  })

  it('preserves an empty line created between a bare CR and LF without changing undo metadata', () => {
    const doc = session('a\nb\nc\nd', ['cr', 'lf', 'lf'])
    const original = doc.snapshot()
    doc.edit({ changes: { from: 2, to: 3 } })
    expect(doc.snapshot()).toEqual({
      ...original, text: 'a\n\nc\nd', lineEndings: ['cr', 'crlf', 'lf'],
    })
    expect(doc.undo()).toBe(true)
    expect(doc.snapshot()).toEqual(original)
    expect(doc.redo()).toBe(true)
    expect(doc.snapshot().lineEndings).toEqual(['cr', 'crlf', 'lf'])
  })
})

describe('immutable document content', () => {
  it('shares the initial text tree across editors and compares an edit without materializing text', () => {
    const saved = documentContent({ text: '第一行\n正文😀\n', bom: true, lineEndings: ['crlf', 'lf'], revision: 4 })
    const first = createEditorState(saved)
    const second = createEditorState(saved)
    expect(first.doc).toBe(saved.doc)
    expect(second.doc).toBe(first.doc)

    const edited = { ...saved, doc: first.doc.replace(0, 1, Text.of(['首'])), revision: 5 }
    const stringify = vi.spyOn(edited.doc, 'toString')
    expect(sameContent(saved, edited)).toBe(false)
    expect(stringify).not.toHaveBeenCalled()
    expect(contentText(edited)).toBe('首一行\n正文😀\n')
    expect(contentSnapshot(edited)).toEqual({
      text: '首一行\n正文😀\n', bom: true, lineEndings: ['crlf', 'lf'], revision: 5,
    })
    expect(stringify).toHaveBeenCalledTimes(1)
    stringify.mockRestore()
    expect(contentText(saved)).toBe('第一行\n正文😀\n')
  })

  it('compares the persisted BOM and newline bytes while leaving the raw styles intact', () => {
    const content = documentContent({ text: 'a\n\nb', bom: true, lineEndings: ['cr', 'lf'], revision: 2 })
    const persisted = { ...content, revision: 3, lineEndings: ['cr', 'crlf'] }
    expect(sameContent(content, persisted)).toBe(true)
    expect(sameContent(content, { ...persisted, bom: false })).toBe(false)
    expect(sameContent(content, { ...persisted, lineEndings: ['lf', 'lf'] })).toBe(false)
    expect(contentSnapshot(content).lineEndings).toEqual(['cr', 'crlf'])
    expect(content.lineEndings).toEqual(['cr', 'lf'])
  })
})

it('recognizes the grammar of a Markdown code fence inside the source editor', async () => {
  await LanguageDescription.matchLanguageName(languages, 'javascript')?.load()
  const text = '```javascript\nconst result = "value"\n```'
  const state = createEditorState({ text, lineEndings: ['lf', 'lf'], bom: false })
  const tokens: Array<{ text: string; classes: string }> = []
  highlightTree(syntaxTree(state), classHighlighter, (from, to, classes) => {
    tokens.push({ text: text.slice(from, to), classes })
  })
  expect(tokens).toEqual(expect.arrayContaining([
    { text: 'const', classes: 'tok-keyword' },
    { text: '"value"', classes: 'tok-string' },
  ]))
})
