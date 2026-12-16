import { Text } from '@codemirror/state'
import type { Snapshot } from './platform'

export interface DocumentContent {
  readonly doc: Text
  readonly bom: boolean
  readonly lineEndings: string[]
  readonly revision: number
}

const strings = new WeakMap<Text, string>()
const normalizedEndings = new WeakMap<DocumentContent, string[]>()

export function documentContent(snapshot: Snapshot): DocumentContent {
  const { text, bom, lineEndings, revision } = snapshot
  const doc = Text.of(text.split('\n'))
  strings.set(doc, text)
  return { doc, bom, lineEndings, revision }
}

export function contentText({ doc }: DocumentContent): string {
  let text = strings.get(doc)
  if (text === undefined) {
    text = doc.toString()
    strings.set(doc, text)
  }
  return text
}

function serializedEndings(content: DocumentContent): string[] {
  const cached = normalizedEndings.get(content)
  if (cached) return cached
  const original = content.lineEndings
  let endings = original
  if (original.includes('cr')) {
    const lines = content.doc.iterLines()
    for (let index = 0; index < original.length; index++) {
      const line = lines.next().value
      // A bare CR followed by LF at an empty line would decode as one CRLF.
      if (line === '' && original[index - 1] === 'cr' && original[index] === 'lf') {
        if (endings === original) endings = original.slice()
        endings[index] = 'crlf'
      }
    }
  }
  normalizedEndings.set(content, endings)
  return endings
}

export function contentSnapshot(content: DocumentContent): Snapshot {
  return {
    text: contentText(content),
    bom: content.bom,
    lineEndings: serializedEndings(content),
    revision: content.revision,
  }
}

export function sameContent(a: DocumentContent, b: DocumentContent): boolean {
  if (a === b) return true
  if (a.bom !== b.bom || !a.doc.eq(b.doc)) return false
  if (a.lineEndings === b.lineEndings) return true
  const left = serializedEndings(a)
  const right = serializedEndings(b)
  return left.length === right.length && left.every((ending, index) => ending === right[index])
}
