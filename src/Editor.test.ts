import { redo, undo, undoDepth } from '@codemirror/commands'
import { LanguageDescription, syntaxTree } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { classHighlighter, highlightTree } from '@lezer/highlight'
import { Transaction, type TransactionSpec } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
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
