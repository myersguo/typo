import { invoke } from '@tauri-apps/api/core'
import type { Language, Locale } from './i18n'

export interface Snapshot {
  text: string
  bom: boolean
  lineEndings: string[]
  revision: number
}

export interface DocumentFile extends Snapshot {
  kind?: 'markdown' | 'text'
  documentId: string
  name: string
  path: string | null
  diskVersion: string | null
  draftId?: string
  restored?: boolean
}

export interface Saved {
  kind?: 'markdown' | 'text'
  name: string
  path: string
  diskVersion: string
  revision: number
}

export interface Draft {
  id: string
  name: string
  updated: number
}

export interface DraftDiscard {
  draftId: string
  revision: number
}

export interface Workspace {
  id: string
  name: string
}

export type CopyPathTarget =
  | { kind: 'document'; documentId: string }
  | { kind: 'workspaceEntry'; workspaceId: string; relative: string }

export interface Entry {
  name: string
  relative: string
  directory: boolean
  kind?: 'markdown' | 'text' | 'image' | 'pdf' | 'binary' | 'directory'
}

export type RenamedDocument = Pick<DocumentFile, 'documentId' | 'name' | 'kind' | 'path' | 'diskVersion'>

export interface RenameResult {
  entry: Entry
  documents: RenamedDocument[]
  draftWarning?: boolean
}

export interface Anchor {
  offset: number
  fraction: number
}

export interface Heading {
  offset: number
  depth: number
  text: string
}

export type Mode = 'edit' | 'preview' | 'split'
export type Direction = 'right' | 'down'
export type EditorSide = 'left' | 'right'
export type EditorRow = 'top' | 'bottom'
export type Theme = 'system' | 'light' | 'dark'
export type AutoSaveMode = 'off' | 'afterDelay' | 'onFocusChange' | 'onWindowChange'
export const AUTO_SAVE_DELAY_MS = 1000

export interface Preferences {
  mode: Mode
  direction: Direction
  editorSide: EditorSide
  editorRow: EditorRow
  right: number
  down: number
  sync: boolean
  theme: Theme
  sidebar: boolean
  language: Language
  autoSave: AutoSaveMode
}

export const defaults: Preferences = {
  mode: 'split', direction: 'right', editorSide: 'left', editorRow: 'top', right: 0.5, down: 0.5,
  sync: true, theme: 'system', sidebar: false, language: 'system', autoSave: 'off',
}

export function sameText(a: Snapshot, b: Snapshot) {
  return a.text === b.text && a.bom === b.bom &&
    a.lineEndings.length === b.lineEndings.length &&
    a.lineEndings.every((ending, index) => ending === b.lineEndings[index])
}

export function boundedRatio(value: number, size: number, minimum: number) {
  const limit = Math.min(0.5, minimum / Math.max(1, size))
  return Math.max(limit, Math.min(1 - limit, value))
}

export function preferencesFrom(value: Partial<Preferences> | null): Preferences {
  const autoSave = value?.autoSave
  return {
    mode: value?.mode === 'edit' || value?.mode === 'preview' ? value.mode : defaults.mode,
    direction: value?.direction === 'down' ? 'down' : 'right',
    editorSide: value?.editorSide === 'right' ? 'right' : defaults.editorSide,
    editorRow: value?.editorRow === 'bottom' ? 'bottom' : defaults.editorRow,
    right: typeof value?.right === 'number' && Number.isFinite(value.right) ? boundedRatio(value.right, 1, 0.1) : defaults.right,
    down: typeof value?.down === 'number' && Number.isFinite(value.down) ? boundedRatio(value.down, 1, 0.1) : defaults.down,
    sync: value?.sync !== false,
    theme: value?.theme === 'light' || value?.theme === 'dark' ? value.theme : 'system',
    sidebar: value?.sidebar === true,
    language: value?.language === 'zh' || value?.language === 'en' ? value.language : 'system',
    autoSave: autoSave === 'afterDelay' || autoSave === 'onFocusChange' || autoSave === 'onWindowChange'
      ? autoSave : defaults.autoSave,
  }
}

export const platform = {
  newDocument: () => invoke<DocumentFile>('new_document'),
  openDocuments: () => invoke<DocumentFile[]>('open_documents'),
  openEntry: (workspaceId: string, relative: string) => invoke<DocumentFile | null>('open_entry', { workspaceId, relative }),
  openDocumentLink: (documentId: string, reference: string) =>
    invoke<DocumentFile | null>('open_document_link', { documentId, reference }),
  copyPath: (target: CopyPathTarget, relative: boolean) => invoke<void>('copy_path', { target, relative }),
  reload: (documentId: string) => invoke<DocumentFile>('reload_document', { documentId }),
  save: (documentId: string, snapshot: Snapshot, diskVersion: string | null, as: boolean) =>
    invoke<Saved | null>(as ? 'save_document_as' : 'save_document', { documentId, snapshot, diskVersion }),
  writeDraft: (documentId: string, snapshot: Snapshot, diskVersion: string | null) =>
    invoke<void>('write_draft', { documentId, snapshot, diskVersion }),
  discardDraft: (draftId: string, revision?: number) => invoke<void>('discard_draft', { draftId, revision }),
  drafts: () => invoke<Draft[]>('list_drafts'),
  restore: (draftId: string) => invoke<DocumentFile>('restore_draft', { draftId }),
  close: (documentId: string) => invoke<void>('close_document', { documentId }),
  confirmExit: (drafts: DraftDiscard[]) => invoke<void>('confirm_exit', { drafts }),
  titlebarDoubleClick: () => invoke<void>('titlebar_double_click'),
  setLanguage: (language: Locale) => invoke<void>('set_language', { language }),
  openWorkspace: () => invoke<Workspace | null>('open_workspace'),
  list: (workspaceId: string, relative: string) => invoke<Entry[]>('list_directory', { workspaceId, relative }),
  createEntry: (workspaceId: string, parent: string, name: string, directory: boolean) =>
    invoke<Entry>('create_entry', { workspaceId, parent, name, directory }),
  renameEntry: (workspaceId: string, relative: string, name: string) =>
    invoke<RenameResult>('rename_entry', { workspaceId, relative, name }),
  preferences: () => invoke<Preferences | null>('get_preferences'),
  setPreferences: (preferences: Preferences) => invoke<void>('set_preferences', { preferences }),
  ready: () => invoke<DocumentFile[]>('frontend_ready'),
  getImage: async (documentId: string, reference: string) => {
    const value = await invoke<ArrayBuffer | number[]>('read_image', { documentId, reference })
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : Uint8Array.from(value)
    const type = bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png'
      : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
        : bytes[0] === 0x47 && bytes[1] === 0x49 ? 'image/gif'
          : bytes[0] === 0x52 && bytes[1] === 0x49 ? 'image/webp' : ''
    if (!type) throw new Error('This image format is not supported.')
    return new Blob([bytes], { type })
  },
  importImage: (documentId: string, bytes?: number[]) => invoke<string | null>('import_image', { documentId, bytes }),
  openExternal: (url: string) => invoke<void>('open_external', { url }),
}

export function errorText(error: unknown, language: Locale = 'en') {
  const message = typeof error === 'string' ? error
    : error && typeof error === 'object' && 'message' in error ? String(error.message) : ''
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (message && (language === 'zh' || !/\p{Script=Han}/u.test(message))) return message
  if (language === 'zh') return '未能完成操作。'
  const labels: Record<string, string> = {
    conflict: 'The file changed on disk or is already open.',
    notFound: 'The file is no longer available.',
    permission: 'Access to the selected file was denied.',
    invalid: 'The selected file or path cannot be opened.',
    encoding: 'The file is not valid UTF-8 text.',
    needsSaveAs: 'Choose a save location first.',
  }
  return labels[code] ?? 'The operation could not be completed.'
}

export function isConflict(error: unknown) {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'conflict'
}
