import { listen, TauriEvent } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  BookOpen, ChevronDown, Columns2, Copy, Ellipsis, FilePlus2, FileText, FolderOpen, FolderPlus, ImagePlus, Link2, Link2Off,
  ListTree, PanelBottom, PanelLeft, PanelRight, PanelTop, Pencil, Plus, Rows2, Save, Search, Settings2, SplitSquareHorizontal, X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { CSSProperties, DragEvent, FormEvent, KeyboardEvent, PointerEvent } from 'react'
import { Directory } from './Directory'
import { PreviewDocument } from './preview-document'
import { contentSnapshot, documentContent, sameContent, type DocumentContent } from './document-content'
import { DocumentPane, type DocumentChange, type DocumentPaneHandle } from './DocumentPane'
import { resolveLanguage, translate, type Language, type Message } from './i18n'
import {
  AUTO_SAVE_DELAY_MS, boundedRatio, defaults, errorText, isConflict, platform, preferencesFrom,
  type AutoSaveMode, type CopyPathTarget,
  type Direction, type DocumentFile, type Draft, type DraftDiscard, type EditorRow, type EditorSide, type Entry, type Heading, type Mode,
  type Preferences, type RenamedDocument, type Theme, type Workspace,
} from './platform'
import { activeTab, groupOf, initialLayout, workspaceLayout, type GroupId, type WorkspaceAction } from './workspace'

type Choice = { id: string; label: Message; primary?: boolean }
type Question = { title: Message; description: Message; choices: Choice[]; finish(answer: string): void }
type Menu = 'preview' | 'groups' | 'settings' | 'drafts'
type Context = { kind: 'tab'; id: string; x: number; y: number } |
  { kind: 'entry'; workspaceId: string; entry?: Entry; x: number; y: number }
type TabDrag = { id: string; from: GroupId }
type AutoSaveRequest =
  | { mode: 'afterDelay'; revision: number }
  | { mode: 'onFocusChange' | 'onWindowChange' }

type EntryOperation =
  | { action: 'create'; workspaceId: string; parent: string; directory: boolean }
  | { action: 'rename'; workspaceId: string; entry: Entry }

interface ViewSettings {
  mode: Mode
  direction: Direction
  editorSide: EditorSide
  editorRow: EditorRow
  right: number
  down: number
  sync: boolean
}

interface DocumentSession {
  file: DocumentFile
  previewDocument: PreviewDocument
  content: DocumentContent
  lastChange?: DocumentChange
  saved: DocumentContent | null
  dirty: boolean
  outline: Heading[]
  timer?: number
  autoSaveTimer?: number
  saving?: Promise<boolean>
  savingAutomatically?: boolean
  external: boolean
  externalSequence: number
}

interface DocumentTab {
  id: string
  record: DocumentSession
  view: ViewSettings
}

const modes = [
  { id: 'edit', label: 'Edit', icon: FileText },
  { id: 'preview', label: 'Preview', icon: BookOpen },
  { id: 'split', label: 'Split', icon: SplitSquareHorizontal },
] as const

const previewLayouts = [
  { id: 'split-right', label: 'Edit on left', icon: PanelLeft, direction: 'right', editorSide: 'left' },
  { id: 'split-left', label: 'Edit on right', icon: PanelRight, direction: 'right', editorSide: 'right' },
  { id: 'split-down', label: 'Edit on top', icon: PanelTop, direction: 'down', editorRow: 'top' },
  { id: 'split-up', label: 'Edit on bottom', icon: PanelBottom, direction: 'down', editorRow: 'bottom' },
] as const
type PreviewLayout = (typeof previewLayouts)[number]

const autoSaveModes = [
  ['off', 'Off'], ['afterDelay', 'After delay (1 second)'],
  ['onFocusChange', 'On editor focus change'], ['onWindowChange', 'On window focus change'],
] as const

const tabDragType = 'application/x-typo-tab'

function paneAt(target: EventTarget | null): GroupId | undefined {
  const pane = target instanceof Element ? target.closest<HTMLElement>('[data-pane]')?.dataset.pane : undefined
  if (pane === 'first' || pane === 'second') return pane
}

function isMarkdown(file: DocumentFile) {
  return file.kind ? file.kind === 'markdown' : !file.path || /\.(?:md|markdown)$/i.test(file.name)
}

function documentView(prefs: Preferences, creating: boolean): ViewSettings {
  return {
    mode: creating && prefs.mode === 'preview' ? 'split' : prefs.mode,
    direction: prefs.direction,
    editorSide: prefs.editorSide,
    editorRow: prefs.editorRow,
    right: prefs.right,
    down: prefs.down,
    sync: prefs.sync,
  }
}

export function App() {
  const [prefs, setPrefs] = useState<Preferences>(defaults)
  const [ready, setReady] = useState(false)
  const [layout, setLayout] = useState(initialLayout)
  const [, redraw] = useReducer((version: number) => version + 1, 0)
  const currentLayout = useRef(initialLayout)
  const preferences = useRef(defaults)
  const preferencesEdited = useRef(false)
  const sessions = useRef(new Map<string, DocumentSession>())
  const tabs = useRef(new Map<string, DocumentTab>())
  const nextTabId = useRef(0)
  const panes = useRef(new Map<string, DocumentPaneHandle>())
  const currentWorkspace = useRef<Workspace | null>(null)
  const operations = useRef<(action: string) => void>(() => {})
  const receiveOpen = useRef<(file: DocumentFile) => void>(() => {})
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [revealPath, setRevealPath] = useState<string>()
  const [directoryVersion, changeDirectoryVersion] = useReducer((v: number) => v + 1, 0)
  const [sideTab, setSideTab] = useState<'files' | 'outline'>('files')
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [notice, setNotice] = useState('')
  const [menu, setMenu] = useState<Menu | null>(null)
  const [context, setContext] = useState<Context | null>(null)
  const tabDrag = useRef<TabDrag | null>(null)
  const [draggedTab, setDraggedTab] = useState<string>()
  const [dropPane, setDropPane] = useState<GroupId>()
  const [question, setQuestion] = useState<Question | null>(null)
  const [entryOperation, setEntryOperation] = useState<EntryOperation | null>(null)
  const [entryName, setEntryName] = useState('')
  const [entryError, setEntryError] = useState('')
  const [entryBusy, setEntryBusy] = useState(false)
  const entryInput = useRef<HTMLInputElement>(null)
  const entrySubmitting = useRef(false)
  const renameInFlight = useRef<Promise<void> | null>(null)
  const unopenedRenames = useRef(new Map<string, RenamedDocument>())
  const [windowWidth, setWindowWidth] = useState(window.innerWidth)
  const contextMenu = useRef<HTMLDivElement>(null)
  const modal = useRef<HTMLDialogElement>(null)
  const appRoot = useRef<HTMLElement>(null)
  const groupSpace = useRef<HTMLDivElement>(null)
  const dragStart = useRef<{ x: number; y: number } | null>(null)
  const asking = useRef(false)
  const quitting = useRef(false)
  const opening = useRef(false)
  const closing = useRef(new Set<string>())
  const locale = resolveLanguage(prefs.language)
  const localeRef = useRef(locale)
  localeRef.current = locale
  const t = (message: Message) => translate(locale, message)
  const selected = activeTab(layout)
  const selectedTab = selected ? tabs.current.get(selected) : undefined
  const session = selectedTab?.record
  const markdown = !!session && isMarkdown(session.file)
  const contextFile = context?.kind === 'tab' ? tabs.current.get(context.id)?.record.file : undefined
  const copyTarget: CopyPathTarget | undefined = context?.kind === 'entry'
    ? { kind: 'workspaceEntry', workspaceId: context.workspaceId, relative: context.entry?.relative ?? '' }
    : contextFile?.path ? { kind: 'document', documentId: contextFile.documentId } : undefined

  const showError = useCallback((error: unknown) => setNotice(errorText(error, localeRef.current)), [])
  const refreshDrafts = useCallback(async (isCurrent: () => boolean = () => true) => {
    try {
      const recovered = await platform.drafts()
      if (isCurrent()) setDrafts(recovered)
    } catch (error) {
      if (isCurrent()) showError(error)
    }
  }, [showError])

  function dispatch(action: WorkspaceAction) {
    const previous = currentLayout.current
    const next = workspaceLayout(previous, action)
    const drag = tabDrag.current
    if (drag && (!next.second || groupOf(next, drag.id) !== drag.from)) endTabDrag()
    currentLayout.current = next
    setLayout(next)
    const leaving = activeTab(previous)
    if (leaving && leaving !== activeTab(next) && preferences.current.autoSave === 'onFocusChange') {
      void save(tabs.current.get(leaving)?.record, false, { mode: 'onFocusChange' })
    }
    return next
  }

  function changePreference(update: Partial<Preferences>) {
    const next = { ...preferences.current, ...update }
    preferencesEdited.current = true
    preferences.current = next
    setPrefs(next)
  }

  useEffect(() => {
    let stopped = false
    const unlisten: (() => void)[] = []
    async function initialize() {
      async function subscribe<T>(event: string, handler: (payload: T) => void) {
        const off = await listen<T>(event, message => handler(message.payload))
        if (stopped) off()
        else unlisten.push(off)
      }
      await Promise.all([
        subscribe<string>('menu_action', action => operations.current(action)),
        subscribe<string>('open_failed', showError),
        subscribe<DocumentFile>('open_requested', file => { if (file) receiveOpen.current(file) }),
        subscribe('close_requested', () => operations.current('quit')),
        subscribe(TauriEvent.WINDOW_BLUR, () => operations.current('window-blur')),
        subscribe('directory_changed', changeDirectoryVersion),
        subscribe<{ documentId: string }>('document_changed', ({ documentId }) => {
          const record = sessions.current.get(documentId)
          if (!record) return
          record.external = true
          record.externalSequence++
          redraw()
        }),
      ])
      let preferenceFailure: { error: unknown } | undefined
      const stored = await platform.preferences().then(preferencesFrom, error => {
        preferenceFailure = { error }
        return defaults
      })
      if (stopped) return
      if (!preferencesEdited.current) {
        preferences.current = stored
        setPrefs(stored)
      }
      setReady(true)
      try {
        const queued = await platform.ready()
        if (stopped) return
        for (const file of queued) receiveOpen.current(file)
      } catch (error) {
        if (!stopped) showError(error)
      }
      if (!stopped) await refreshDrafts(() => !stopped)
      // Opening queued files clears notices, so report the read failure afterwards.
      if (!stopped && preferenceFailure) showError(preferenceFailure.error)
    }
    void initialize().catch(error => { if (!stopped) showError(error) })
    return () => {
      stopped = true
      for (const off of unlisten) off()
    }
  }, [refreshDrafts, showError])

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = prefs.theme
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
  }, [prefs.theme, locale])

  useEffect(() => {
    if (ready) void platform.setLanguage(locale).catch(showError)
  }, [ready, locale, showError])

  useEffect(() => {
    if (!ready || !preferencesEdited.current) return
    const timer = window.setTimeout(() => void platform.setPreferences(prefs).catch(showError), 120)
    return () => window.clearTimeout(timer)
  }, [ready, prefs, showError])

  useEffect(() => {
    function measure() { setWindowWidth(window.innerWidth) }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  useLayoutEffect(() => {
    const bounds = contextMenu.current?.getBoundingClientRect()
    if (!context || !bounds) return
    const x = Math.max(8, Math.min(context.x, windowWidth - bounds.width - 8))
    const y = Math.max(8, Math.min(context.y, window.innerHeight - bounds.height - 8))
    if (x !== context.x || y !== context.y) setContext({ ...context, x, y })
  }, [context, windowWidth])

  useLayoutEffect(() => {
    const dialog = modal.current
    if (!dialog) return
    if ((question || entryOperation) && !dialog.open) dialog.showModal()
    else if (!question && !entryOperation && dialog.open) dialog.close()
    if (entryOperation && entryInput.current) {
      entryInput.current.focus()
      const value = entryInput.current.value
      const extension = entryOperation.action === 'rename' && !entryOperation.entry.directory
        ? value.lastIndexOf('.') : -1
      entryInput.current.setSelectionRange(0, extension > 0 ? extension : value.length)
    }
  }, [question, entryOperation])

  useEffect(() => {
    if (!menu && !context) return
    function dismiss(event: globalThis.PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('[data-popover]')) {
        setMenu(null)
        setContext(null)
      }
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenu(null)
        setContext(null)
      }
    }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', escape)
    }
  }, [menu, context])

  function ask(title: Message, description: Message, choices: Choice[]) {
    if (asking.current) return Promise.resolve('cancel')
    asking.current = true
    return new Promise<string>(resolve => {
      setQuestion({ title, description, choices, finish(answer) {
        asking.current = false
        setQuestion(null)
        resolve(answer)
      } })
    })
  }

  function makeSession(file: DocumentFile): DocumentSession {
    const rename = unopenedRenames.current.get(file.documentId)
    if (rename) {
      unopenedRenames.current.delete(file.documentId)
      file = { ...file, ...rename }
    }
    const content = documentContent(file)
    return {
      file, content, previewDocument: new PreviewDocument(file.documentId),
      saved: file.restored ? null : content, dirty: !!file.restored,
      outline: [], external: false, externalSequence: 0,
    }
  }

  function focusPane(id: string | null) {
    if (id) requestAnimationFrame(() => panes.current.get(id)?.focus())
  }

  function viewsOf(record: DocumentSession) {
    return [...tabs.current.values()].filter(tab => tab.record === record)
  }

  function tabInGroup(record: DocumentSession, group: GroupId) {
    return currentLayout.current[group]?.tabs.find(id => tabs.current.get(id)?.record === record)
  }

  function showTab(record: DocumentSession, group: GroupId, view: ViewSettings) {
    const target = currentLayout.current[group] ? group : currentLayout.current.focused
    const existing = tabInGroup(record, target)
    if (closing.current.has(record.file.documentId)) return existing
    const id = existing ?? String(++nextTabId.current)
    if (!existing) tabs.current.set(id, { id, record, view })
    dispatch({ type: 'open', id, group: target })
    focusPane(id)
    return id
  }

  function showDocument(file: DocumentFile, creating = false, group = currentLayout.current.focused) {
    if (closing.current.has(file.documentId)) return
    let record = sessions.current.get(file.documentId)
    if (!record) {
      record = makeSession(file)
      sessions.current.set(file.documentId, record)
    }
    const id = showTab(record, group, documentView(preferences.current, creating))
    setNotice('')
    return id
  }

  receiveOpen.current = file => showDocument(file)

  async function openFiles(group = currentLayout.current.focused) {
    if (opening.current) return
    opening.current = true
    try {
      const files = await platform.openDocuments()
      for (const file of files) showDocument(file, false, group)
    } catch (error) {
      showError(error)
    } finally {
      opening.current = false
    }
  }

  async function open(action: () => Promise<DocumentFile | null>, creating = false, group?: GroupId) {
    if (opening.current) return
    opening.current = true
    try {
      const file = await action()
      if (file) showDocument(file, creating, group)
    } catch (error) {
      showError(error)
    } finally {
      opening.current = false
    }
  }

  async function openDocumentLink(sourceId: string, reference: string, fragment?: string) {
    const source = tabs.current.get(sourceId)
    if (opening.current || !source) return
    opening.current = true
    try {
      const target = await platform.openDocumentLink(source.record.file.documentId, reference)
      if (!target) return
      const tabId = showDocument(target, false, groupOf(currentLayout.current, sourceId))
      if (tabId && fragment !== undefined) {
        requestAnimationFrame(() => panes.current.get(tabId)?.navigateFragment(fragment))
      }
    } catch (error) {
      showError(error)
    } finally {
      opening.current = false
    }
  }

  function scheduleDraft(record: DocumentSession) {
    window.clearTimeout(record.timer)
    record.timer = undefined
    if (!record.dirty) return
    const { content } = record
    record.timer = window.setTimeout(() => {
      record.timer = undefined
      const { file } = record
      if (sessions.current.get(file.documentId) !== record || !record.dirty || record.content !== content) return
      void platform.writeDraft(file.documentId, contentSnapshot(content), file.diskVersion).catch(showError)
    }, 2000)
  }

  function canAutoSave(record: DocumentSession, request: AutoSaveRequest) {
    const { documentId, path } = record.file
    return preferences.current.autoSave === request.mode && !!path && record.dirty && !record.external &&
      !quitting.current && !closing.current.has(documentId) && sessions.current.get(documentId) === record &&
      (request.mode !== 'afterDelay' || request.revision === record.content.revision)
  }

  function scheduleAutoSave(record: DocumentSession) {
    window.clearTimeout(record.autoSaveTimer)
    record.autoSaveTimer = undefined
    const request = { mode: 'afterDelay', revision: record.content.revision } as const
    if (!canAutoSave(record, request)) return
    record.autoSaveTimer = window.setTimeout(() => {
      record.autoSaveTimer = undefined
      void save(record, false, request)
    }, AUTO_SAVE_DELAY_MS)
  }

  function changeAutoSave(autoSave: AutoSaveMode) {
    if (preferences.current.autoSave === autoSave) return
    changePreference({ autoSave })
    for (const record of sessions.current.values()) scheduleAutoSave(record)
  }

  function change(tab: DocumentTab, update: DocumentChange) {
    const { record } = tab
    const { content } = update
    if (tabs.current.get(tab.id) !== tab || sessions.current.get(record.file.documentId) !== record) return
    const wasDirty = record.dirty
    record.dirty = !record.saved || !sameContent(record.saved, content)
    record.content = content
    record.lastChange = update
    for (const sibling of viewsOf(record)) {
      if (sibling !== tab) panes.current.get(sibling.id)?.applyChange(update)
    }
    if (wasDirty !== record.dirty) redraw()
    scheduleDraft(record)
    scheduleAutoSave(record)
    if (wasDirty && !record.dirty && !record.saving) {
      void platform.discardDraft(record.file.draftId ?? record.file.documentId, content.revision).catch(showError)
    }
  }

  function finishPaneInput(id: string) {
    const pane = panes.current.get(id)
    if (pane?.isComposing()) return new Promise<void>(resolve => pane.afterInput(resolve))
  }

  async function finishInput(record: DocumentSession) {
    await Promise.all(viewsOf(record).map(tab => finishPaneInput(tab.id)))
  }

  async function save(record: DocumentSession | undefined, as = false, automatic?: AutoSaveRequest): Promise<boolean> {
    if (!record || (automatic && !canAutoSave(record, automatic))) return false
    await finishInput(record)
    while (renameInFlight.current || record.saving) {
      if (renameInFlight.current) {
        await renameInFlight.current
      } else if (record.saving) {
        const pending = record.saving
        const wasAutomatic = record.savingAutomatically
        if ((as || !record.file.path) && !wasAutomatic) return pending
        if (!await pending && !(as && wasAutomatic)) return false
      }
    }
    const { file } = record
    if (sessions.current.get(file.documentId) !== record) return false
    if (automatic && !canAutoSave(record, automatic)) return false
    if (!as && file.path && !record.dirty && !record.external) return true
    const content = record.content
    const observedExternal = record.externalSequence
    const task = (async () => {
      try {
        const result = await platform.save(file.documentId, contentSnapshot(content), file.diskVersion, as || !file.path)
        if (!result) return false
        record.file = {
          ...file, name: result.name, path: result.path, diskVersion: result.diskVersion, restored: false,
          kind: result.kind ?? (/\.(?:md|markdown)$/i.test(result.name) ? 'markdown' : 'text'),
        }
        record.saved = content
        record.dirty = !sameContent(content, record.content)
        if (record.externalSequence === observedExternal) record.external = false
        if (!automatic) setNotice('')
        scheduleDraft(record)
        if (!record.dirty || record.autoSaveTimer === undefined) scheduleAutoSave(record)
        void refreshDrafts()
        return true
      } catch (error) {
        if (isConflict(error)) {
          record.external = true
          if (error && typeof error === 'object' && 'recoveryPath' in error && typeof error.recoveryPath === 'string') {
            setNotice(`${t('A conflicting version was saved for recovery.')} ${error.recoveryPath}`)
          }
        } else showError(error)
        return false
      } finally {
        record.saving = undefined
        record.savingAutomatically = undefined
        redraw()
      }
    })()
    record.saving = task
    record.savingAutomatically = !!automatic
    redraw()
    return task
  }

  async function discard(record: DocumentSession, revision = record.content.revision) {
    const { file } = record
    if (record.content.revision === revision) window.clearTimeout(record.timer)
    await platform.discardDraft(file.draftId ?? file.documentId, revision)
  }

  function removeTab(id: string) {
    const wasActive = activeTab(currentLayout.current) === id
    tabs.current.delete(id)
    const next = dispatch({ type: 'close', id })
    if (wasActive) focusPane(activeTab(next))
  }

  async function closeTab(id: string) {
    const tab = tabs.current.get(id)
    if (!tab) return
    const { record } = tab
    const { documentId } = record.file
    if (closing.current.has(documentId)) return
    closing.current.add(documentId)
    try {
      await finishPaneInput(id)
      if (tabs.current.get(id) !== tab || sessions.current.get(documentId) !== record) return
      if (viewsOf(record).some(sibling => sibling !== tab)) {
        removeTab(id)
        return
      }
      if (record.saving) await record.saving
      if (tabs.current.get(id) !== tab || sessions.current.get(documentId) !== record) return
      if (record.dirty) {
        const answer = await ask('Close this tab?', 'Your latest edits are still in this tab.', [
          { id: 'cancel', label: 'Cancel' }, { id: 'discard', label: 'Discard changes' }, { id: 'save', label: 'Save', primary: true },
        ])
        if (answer === 'cancel') return
        if (answer === 'save' && (!await save(record) || record.dirty)) return
        if (answer === 'discard') {
          const revision = record.content.revision
          await discard(record, revision)
          if (record.content.revision !== revision) return
        }
      }
      if (sessions.current.get(documentId) !== record) return
      window.clearTimeout(record.timer)
      window.clearTimeout(record.autoSaveTimer)
      sessions.current.delete(documentId)
      unopenedRenames.current.delete(documentId)
      removeTab(id)
      await platform.close(documentId)
      void refreshDrafts()
    } catch (error) {
      showError(error)
    } finally {
      closing.current.delete(documentId)
      if (record.autoSaveTimer === undefined) scheduleAutoSave(record)
    }
  }

  async function quit() {
    if (quitting.current) return
    quitting.current = true
    let frozen: HTMLElement | null = null
    let exiting = false
    try {
      if (renameInFlight.current) await renameInFlight.current
      const records = [...sessions.current.values()]
      for (const record of records) {
        await finishInput(record)
        if (record.saving) await record.saving
      }
      const modified = records.filter(record => record.dirty)
      let acknowledged = records.map(record => [record, record.content.revision] as const)
      let draftsToDiscard: DraftDiscard[] = []
      if (modified.length) {
        const answer = await ask(
          modified.length > 1 ? 'Save all changes before quitting?' : 'Save changes?',
          modified.length > 1 ? 'More than one tab has unsaved edits.' : 'Your latest edits are still in this tab.',
          [{ id: 'cancel', label: 'Cancel' }, { id: 'discard', label: 'Discard all' }, { id: 'save', label: 'Save all', primary: true }],
        )
        if (answer === 'cancel') return
        if (answer === 'save') {
          for (const record of modified) {
            if (!await save(record) || record.dirty) return
          }
          if ([...sessions.current.values()].some(record => record.dirty)) return
          acknowledged = records.map(record => [record, record.content.revision] as const)
        } else {
          draftsToDiscard = acknowledged.flatMap(([record, revision]) => modified.includes(record)
            ? [{ draftId: record.file.draftId ?? record.file.documentId, revision }]
            : [])
        }
      }
      if (preferencesEdited.current) await platform.setPreferences(preferences.current).catch(() => {})
      if (sessions.current.size !== acknowledged.length || acknowledged.some(([record, revision]) =>
        sessions.current.get(record.file.documentId) !== record || record.content.revision !== revision ||
        record.saving || viewsOf(record).some(tab => panes.current.get(tab.id)?.isComposing()))) return
      // Only native exit discards drafts, once the last acknowledged revision is stable.
      frozen = appRoot.current
      if (frozen) frozen.inert = true
      await platform.confirmExit(draftsToDiscard)
      exiting = true
    } catch (error) {
      showError(error)
    } finally {
      if (frozen) frozen.inert = false
      quitting.current = false
      if (!exiting && preferences.current.autoSave === 'afterDelay') {
        for (const record of sessions.current.values()) {
          if (record.autoSaveTimer === undefined) scheduleAutoSave(record)
        }
      }
    }
  }

  async function reload(record: DocumentSession) {
    if (renameInFlight.current) await renameInFlight.current
    if (record.saving || closing.current.has(record.file.documentId)) return
    if (record.dirty) {
      const answer = await ask('Reload from disk?', 'Reloading discards the unsaved edits in this tab.', [
        { id: 'cancel', label: 'Cancel' }, { id: 'reload', label: 'Reload from disk', primary: true },
      ])
      if (answer !== 'reload') return
    }
    try {
      const originalFile = record.file
      const { documentId, draftId } = originalFile
      const revision = record.content.revision
      const reloaded = await platform.reload(documentId)
      const openedReplacement = sessions.current.get(reloaded.documentId)
      if (sessions.current.get(documentId) !== record || record.file !== originalFile ||
        record.content.revision !== revision || record.saving || closing.current.has(documentId) ||
        viewsOf(record).some(tab => panes.current.get(tab.id)?.isComposing()) || openedReplacement) {
        if (!openedReplacement) await platform.close(reloaded.documentId)
        setNotice(t('The document changed while reloading. Your edits are still open.'))
        return
      }
      window.clearTimeout(record.timer)
      window.clearTimeout(record.autoSaveTimer)
      const replacement = makeSession(reloaded)
      sessions.current.delete(documentId)
      sessions.current.set(reloaded.documentId, replacement)
      for (const tab of viewsOf(record)) tabs.current.set(tab.id, { ...tab, record: replacement })
      redraw()
      const focused = activeTab(currentLayout.current)
      if (focused && tabs.current.get(focused)?.record === replacement) focusPane(focused)
      await platform.discardDraft(draftId ?? documentId, revision).catch(showError)
      await platform.close(documentId)
      void refreshDrafts()
    } catch (error) {
      showError(error)
    }
  }

  async function chooseFolder() {
    try {
      const folder = await platform.openWorkspace()
      if (!folder) return
      currentWorkspace.current = folder
      setWorkspace(folder)
      setRevealPath(undefined)
      setSideTab('files')
      changePreference({ sidebar: true })
    } catch (error) { showError(error) }
  }

  function openEntry(relative: string, other = false) {
    const target = currentWorkspace.current
    if (!target) return
    let group = currentLayout.current.focused
    if (other) {
      if (!currentLayout.current.second) {
        dispatch({ type: 'split', direction: 'right', moveActive: false })
        group = 'second'
      } else group = group === 'first' ? 'second' : 'first'
    }
    void open(() => platform.openEntry(target.id, relative), false, group)
  }

  function beginEntry(operation: EntryOperation) {
    if (asking.current || currentWorkspace.current?.id !== operation.workspaceId) return
    asking.current = true
    setContext(null)
    setEntryError('')
    setEntryName(operation.action === 'rename'
      ? operation.entry.name : operation.directory ? t('Untitled folder') : `${t('Untitled')}.md`)
    setEntryOperation(operation)
  }

  function closeEntry() {
    if (entrySubmitting.current) return
    asking.current = false
    setEntryOperation(null)
  }

  async function renameWorkspaceEntry(workspaceId: string, relative: string, name: string): Promise<Entry> {
    const operation = (async () => {
      // Settle in-flight saves while future saves wait for the new paths.
      await Promise.all([...sessions.current.values()].map(record => record.saving))
      const result = await platform.renameEntry(workspaceId, relative, name)
      for (const document of result.documents) {
        const record = sessions.current.get(document.documentId)
        if (!record) {
          unopenedRenames.current.set(document.documentId, document)
          continue
        }
        record.file = { ...record.file, ...document }
        if (result.draftWarning && record.dirty) scheduleDraft(record)
      }
      if (result.draftWarning) setNotice(t('Renamed. A recovery draft may still show the previous name.'))
      redraw()
      void refreshDrafts()
      return result.entry
    })()
    const settled = operation.then(() => {}, () => {})
    renameInFlight.current = settled
    try {
      return await operation
    } finally {
      if (renameInFlight.current === settled) renameInFlight.current = null
    }
  }

  async function submitEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!entryOperation || entrySubmitting.current || quitting.current) return
    const name = entryName
    if (!name.trim()) {
      setEntryError(t('Enter a valid file or folder name.'))
      return
    }
    if (entryOperation.action === 'rename' && entryOperation.entry.name === name) {
      closeEntry()
      return
    }
    entrySubmitting.current = true
    setEntryBusy(true)
    setEntryError('')
    try {
      const result = entryOperation.action === 'rename'
        ? await renameWorkspaceEntry(entryOperation.workspaceId, entryOperation.entry.relative, name)
        : await platform.createEntry(entryOperation.workspaceId, entryOperation.parent, name, entryOperation.directory)
      entrySubmitting.current = false
      closeEntry()
      if (currentWorkspace.current?.id !== entryOperation.workspaceId) return
      changeDirectoryVersion()
      setRevealPath(result.relative)
      if (entryOperation.action === 'create' && !result.directory) openEntry(result.relative)
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      setEntryError(code === 'conflict' ? t('An item with that name already exists.')
          : code === 'invalid' ? t('Enter a valid file or folder name.') : errorText(error, locale))
    } finally {
      entrySubmitting.current = false
      setEntryBusy(false)
    }
  }

  async function insertImage(tab: DocumentTab, image?: File) {
    const { record } = tab
    if (!isMarkdown(record.file)) return
    if (!record.file.path) {
      const answer = await ask('Save the document first?', 'The image is stored next to its Markdown file.', [
        { id: 'cancel', label: 'Cancel' }, { id: 'save', label: 'Save', primary: true },
      ])
      if (answer !== 'save' || !await save(record)) return
    }
    if (image && !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.type)) {
      setNotice(t('Choose a PNG or JPEG image to insert.'))
      return
    }
    try {
      const { documentId } = record.file
      const bytes = image ? Array.from(new Uint8Array(await image.arrayBuffer())) : undefined
      const path = await platform.importImage(documentId, bytes)
      await finishInput(record)
      if (path && tabs.current.get(tab.id) === tab && sessions.current.get(documentId) === record) {
        panes.current.get(tab.id)?.insertImage(path)
      }
    } catch (error) { showError(error) }
  }

  function focusGroup(group: GroupId, id?: string, focus = false) {
    const next = dispatch({ type: 'focus', group, id })
    if (focus) focusPane(activeTab(next))
  }

  function changeView(tab: DocumentTab, patch: Partial<ViewSettings>) {
    const apply = () => {
      tab.view = { ...tab.view, ...patch }
      changePreference(patch)
      setMenu(null)
    }
    const pane = panes.current.get(tab.id)
    if (pane) pane.afterInput(apply)
    else apply()
  }

  function choosePreviewLayout(tab: DocumentTab, option: PreviewLayout) {
    const placement = 'editorSide' in option ? { editorSide: option.editorSide } : { editorRow: option.editorRow }
    changeView(tab, { mode: 'split', direction: option.direction, ...placement })
  }

  function splitFiles(direction: Direction, id?: string) {
    setMenu(null)
    setContext(null)
    const state = currentLayout.current
    if (!state.second) {
      const next = dispatch({ type: 'split', direction, id })
      focusPane(activeTab(next))
    } else {
      dispatch({ type: 'split', direction })
      if (id) moveToOther(id)
    }
  }

  function moveToOther(id: string) {
    const state = currentLayout.current
    const from = groupOf(state, id)
    if (!from) return
    if (!state.second) {
      dispatch({ type: 'split', direction: state.direction, moveActive: false })
    }
    setContext(null)
    moveToPane(id, from, from === 'first' ? 'second' : 'first')
  }

  function openInOtherPane(id: string) {
    const tab = tabs.current.get(id)
    const state = currentLayout.current
    const from = groupOf(state, id)
    if (!tab || !from) return
    setContext(null)
    if (!state.second) dispatch({ type: 'split', direction: state.direction, moveActive: false })
    showTab(tab.record, from === 'first' ? 'second' : 'first', { ...tab.view })
  }

  async function mergePanes() {
    setMenu(null)
    const state = currentLayout.current
    if (!state.second) return
    const active = activeTab(state)
    const focused = active ? tabs.current.get(active) : undefined
    const kept = new Map<DocumentSession, string>()
    if (focused) kept.set(focused.record, focused.id)
    const duplicates = new Set<string>()
    for (const id of [...state.first.tabs, ...state.second.tabs]) {
      const tab = tabs.current.get(id)
      if (!tab) continue
      const previous = kept.get(tab.record)
      if (previous && previous !== id) {
        duplicates.add(id)
      } else kept.set(tab.record, id)
    }
    const pendingInput = [...duplicates].map(finishPaneInput).filter(Boolean)
    if (pendingInput.length) {
      await Promise.all(pendingInput)
      return mergePanes()
    }
    for (const id of duplicates) tabs.current.delete(id)
    focusPane(activeTab(dispatch({ type: 'merge', duplicates })))
  }

  function moveToPane(id: string, from: GroupId, to: GroupId) {
    const move = () => {
      const state = currentLayout.current
      const tab = tabs.current.get(id)
      if (!tab || from === to || !state[to] || groupOf(state, id) !== from ||
        closing.current.has(tab.record.file.documentId)) return
      const alreadyOpen = tabInGroup(tab.record, to)
      if (alreadyOpen) {
        focusGroup(to, alreadyOpen, true)
        return
      }
      focusPane(activeTab(dispatch({ type: 'move', id, to })))
    }
    const focused = activeTab(currentLayout.current)
    const pane = focused ? panes.current.get(focused) : undefined
    if (pane) pane.afterInput(move)
    else move()
  }

  function startTabDrag(event: DragEvent<HTMLButtonElement>, id: string) {
    const state = currentLayout.current
    const from = groupOf(state, id)
    const tab = tabs.current.get(id)
    if (!tab || !state.second || !from || closing.current.has(tab.record.file.documentId)) {
      event.preventDefault()
      return
    }
    event.dataTransfer.setData(tabDragType, id)
    event.dataTransfer.effectAllowed = 'move'
    tabDrag.current = { id, from }
    setDraggedTab(id)
    setDropPane(undefined)
    setMenu(null)
    setContext(null)
  }

  function endTabDrag() {
    if (!tabDrag.current) return
    tabDrag.current = null
    setDraggedTab(undefined)
    setDropPane(undefined)
  }

  function internalTabDrag(event: DragEvent<HTMLDivElement>) {
    if (event.dataTransfer.types.includes(tabDragType)) return tabDrag.current
  }

  function tabDropTarget(drag: TabDrag, target: EventTarget | null) {
    const state = currentLayout.current
    const to = paneAt(target)
    const tab = tabs.current.get(drag.id)
    if (tab && to && to !== drag.from && state.second && groupOf(state, drag.id) === drag.from &&
      !closing.current.has(tab.record.file.documentId) && !tabInGroup(tab.record, to)) return to
  }

  function overTabDropTarget(event: DragEvent<HTMLDivElement>) {
    const drag = internalTabDrag(event)
    if (!drag) return
    const to = tabDropTarget(drag, event.target)
    // Handle internal drags before they reach CodeMirror's text and file drop handlers.
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = to ? 'move' : 'none'
    setDropPane(to)
  }

  function leaveTabDropTarget(event: DragEvent<HTMLDivElement>) {
    const drag = internalTabDrag(event)
    if (drag) setDropPane(tabDropTarget(drag, event.relatedTarget))
  }

  function dropTab(event: DragEvent<HTMLDivElement>) {
    const drag = internalTabDrag(event)
    if (!drag) return
    event.preventDefault()
    event.stopPropagation()
    const to = tabDropTarget(drag, event.target)
    endTabDrag()
    if (to && event.dataTransfer.getData(tabDragType) === drag.id) moveToPane(drag.id, drag.from, to)
  }

  function find() {
    const id = activeTab(currentLayout.current)
    if (id) panes.current.get(id)?.find()
  }

  operations.current = action => {
    if (appRoot.current?.inert) return
    if (action === 'window-blur') {
      const mode = preferences.current.autoSave
      if (mode === 'onFocusChange' || mode === 'onWindowChange') {
        for (const record of sessions.current.values()) void save(record, false, { mode })
      }
      return
    }
    const id = activeTab(currentLayout.current)
    const active = id ? tabs.current.get(id) : undefined
    if (action === 'new') void open(platform.newDocument, true)
    else if (action === 'open') void openFiles()
    else if (action === 'open-folder') void chooseFolder()
    else if (action === 'save' || action === 'save-as') void save(active?.record, action === 'save-as')
    else if (action === 'close-tab' && id) void closeTab(id)
    else if (action === 'find') find()
    else if (action === 'quit') void quit()
    else if (action === 'split-files-right' || action === 'split-files-down') splitFiles(action === 'split-files-right' ? 'right' : 'down')
    else if (action === 'merge-file-panes') void mergePanes()
    else if (action.startsWith('language-')) {
      changePreference({ language: action.slice(9) as Language })
    } else if (action.startsWith('theme-')) {
      changePreference({ theme: action.slice(6) as Theme })
    } else if (active && isMarkdown(active.record.file)) {
      if (action === 'edit' || action === 'preview' || action === 'split') changeView(active, { mode: action })
      else {
        const option = previewLayouts.find(item => item.id === action)
        if (option) choosePreviewLayout(active, option)
      }
    }
  }

  function layoutDimensions() {
    const bounds = groupSpace.current?.getBoundingClientRect()
    if (!bounds) return { origin: 0, size: 1 }
    return currentLayout.current.direction === 'right'
      ? { origin: bounds.left, size: bounds.width }
      : { origin: bounds.top, size: bounds.height }
  }

  function dragSplit(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    const { origin, size } = layoutDimensions()
    const coordinate = currentLayout.current.direction === 'right' ? event.clientX : event.clientY
    dispatch({ type: 'resize', ratio: boundedRatio((coordinate - origin) / size, size, 180) })
  }

  function resizeSplit(event: KeyboardEvent<HTMLDivElement>) {
    const back = layout.direction === 'right' ? 'ArrowLeft' : 'ArrowUp'
    const next = layout.direction === 'right' ? 'ArrowRight' : 'ArrowDown'
    if (![back, next, 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const { size } = layoutDimensions()
    const ratio = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : layout.ratio + (event.key === back ? -0.04 : 0.04)
    dispatch({ type: 'resize', ratio: boundedRatio(ratio, size, 180) })
  }

  function titleBackground(target: EventTarget | null) {
    return target instanceof Element && !target.closest('button, [data-popover], input')
  }

  function titlePointerDown(event: PointerEvent<HTMLElement>) {
    if (event.button === 0 && titleBackground(event.target)) dragStart.current = { x: event.clientX, y: event.clientY }
  }

  function titlePointerMove(event: PointerEvent<HTMLElement>) {
    const from = dragStart.current
    if (!from || !event.buttons) return
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < 4) return
    dragStart.current = null
    void getCurrentWindow().startDragging().catch(showError)
  }

  function startMenu(name: Menu) {
    setMenu(previous => previous === name ? null : name)
    setContext(null)
  }

  function contextAt(value: Context) {
    setMenu(null)
    setContext(value)
  }

  function copyContextPath(target: CopyPathTarget, relative: boolean) {
    setContext(null)
    void platform.copyPath(target, relative).catch(showError)
  }

  function tabKeys(event: KeyboardEvent<HTMLButtonElement>, groupID: GroupId, id: string) {
    const group = layout[groupID]
    if (!group) return
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      void closeTab(id)
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const at = group.tabs.indexOf(id)
    const count = group.tabs.length
    const position = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : (at + count + (event.key === 'ArrowRight' ? 1 : -1)) % count
    const alternate = group.tabs[position]
    focusGroup(groupID, alternate)
    requestAnimationFrame(() => document.getElementById('tab-' + alternate)?.focus())
  }

  const sidebarOverlay = windowWidth < (layout.second && layout.direction === 'right' ? 930 : 690)

  return <main ref={appRoot} className="app" aria-label="typo" onKeyDown={event => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === 'f') { event.preventDefault(); find() }
    if (key === 's' && !event.repeat) { event.preventDefault(); void save(session, event.shiftKey) }
    if (key === 'w' && selected && !event.repeat) { event.preventDefault(); void closeTab(selected) }
  }}>
    <header className="topbar" onPointerDown={titlePointerDown} onPointerMove={titlePointerMove}
      onPointerLeave={() => { dragStart.current = null }} onPointerUp={() => { dragStart.current = null }}
      onDoubleClick={event => { if (titleBackground(event.target)) void platform.titlebarDoubleClick().catch(showError) }}>
      <div className="title-group">
        <button className="icon-button sidebar-toggle" aria-label={t('Toggle sidebar')} title={t('Toggle sidebar')}
          aria-pressed={prefs.sidebar} onClick={() => changePreference({ sidebar: !prefs.sidebar })}><PanelLeft /></button>
        <span className="document-title" title={session?.file.path ?? undefined}>
          {session?.file.name ?? 'typo'}
        </span>
        <span className="title-rail" title={t('Show or resize window')} aria-hidden="true" />
      </div>
      <div className="view-controls">
        <div className="modes" role="group" aria-label={t('Document view')}>
          {modes.map(({ id, label, icon: Icon }) => <button key={id}
            aria-pressed={selectedTab ? (markdown ? selectedTab.view.mode : 'edit') === id : false}
            disabled={!session || !markdown && id !== 'edit'}
            onClick={() => selectedTab && changeView(selectedTab, { mode: id })}><Icon /><span>{t(label)}</span></button>)}
        </div>
        <div className="popover-wrap" data-popover>
          <button className="icon-button layout-trigger" aria-label={t('Preview layout')} title={t('Preview layout')}
            aria-expanded={menu === 'preview'} disabled={!markdown} onClick={() => startMenu('preview')}><ChevronDown /></button>
          {menu === 'preview' && selectedTab && <div className="popover" role="group" aria-label={t('Preview layout')}>
            <span className="setting-label">{t('Source & preview')}</span>
            {previewLayouts.map(option => {
              const { id, label, icon: Icon, direction } = option
              const matchesPlacement = 'editorSide' in option
                ? selectedTab.view.editorSide === option.editorSide
                : selectedTab.view.editorRow === option.editorRow
              return <button key={id} aria-pressed={selectedTab.view.mode === 'split' && selectedTab.view.direction === direction && matchesPlacement}
                onClick={() => choosePreviewLayout(selectedTab, option)}><Icon />{t(label)}</button>
            })}
            <button aria-pressed={selectedTab.view.sync}
              onClick={() => changeView(selectedTab, { sync: !selectedTab.view.sync })}>{selectedTab.view.sync ? <Link2 /> : <Link2Off />}{t('Sync scrolling')}</button>
          </div>}
        </div>
      </div>
      <div className="tools">
        <button className="icon-button find-tool" aria-label={t('Find')} title={t('Find')} disabled={!session} onClick={find}><Search /></button>
        <button className="icon-button image-tool" aria-label={t('Insert local image')} title={t('Insert local image')}
          disabled={!selectedTab || !markdown || selectedTab.view.mode === 'preview'}
          onClick={() => selectedTab && void insertImage(selectedTab)}><ImagePlus /></button>
        <button className="icon-button" aria-label={t('Save document')} title={t('Save document')}
          disabled={!session || !!session.saving} onClick={() => void save(session)}><Save /></button>
        <div className="popover-wrap" data-popover>
          <button className="icon-button file-split-trigger" aria-label={t('Split files')} title={t('Split files')}
            aria-expanded={menu === 'groups'} onClick={() => startMenu('groups')}><Columns2 /><span>{t('Split files')}</span></button>
          {menu === 'groups' && <div className="popover align-right" role="group" aria-label={t('File panes')}>
            <button aria-pressed={!!layout.second && layout.direction === 'right'} onClick={() => splitFiles('right')}><Columns2 />{t('Split Right')}</button>
            <button aria-pressed={!!layout.second && layout.direction === 'down'} onClick={() => splitFiles('down')}><Rows2 />{t('Split Down')}</button>
            {layout.second && <button onClick={() => void mergePanes()}>{t('Merge panes')}</button>}
          </div>}
        </div>
        <div className="popover-wrap" data-popover>
          <button className="icon-button settings-trigger" aria-label={t('Settings')} title={t('Settings')}
            aria-expanded={menu === 'settings'} onClick={() => startMenu('settings')}><Settings2 /></button>
          {menu === 'settings' && <div className="popover align-right settings-menu" role="group" aria-label={t('Settings menu')}>
            <span className="setting-label">{t('Appearance')}</span>
            <div className="setting-options">{(['system', 'light', 'dark'] as const).map((theme: Theme) => <button key={theme}
              aria-pressed={prefs.theme === theme} onClick={() => changePreference({ theme })}>
              {t(theme === 'system' ? 'Follow system' : theme === 'light' ? 'Light' : 'Dark')}
            </button>)}</div>
            <span className="setting-label">{t('Language')}</span>
            <div className="setting-options">{(['system', 'zh', 'en'] as const).map((language: Language) => <button key={language}
              aria-pressed={prefs.language === language} onClick={() => changePreference({ language })}>
              {language === 'system' ? t('Follow system') : language === 'zh' ? '简体中文' : 'English'}
            </button>)}</div>
            <span className="setting-label">{t('Auto Save')}</span>
            <div className="setting-options" role="group" aria-label={t('Auto Save')}>
              {autoSaveModes.map(([mode, label]) => <button key={mode} aria-pressed={prefs.autoSave === mode}
                onClick={() => changeAutoSave(mode)}>{t(label)}</button>)}
            </div>
          </div>}
        </div>
      </div>
    </header>

    {session?.external && <div className="notice" role="status">
      <span>{t('This file changed on disk.')}</span>
      <button onClick={() => void reload(session)}>{t('Reload from disk')}</button>
      {session.dirty && <button onClick={() => void save(session, true)}>{t('Save a copy')}</button>}
      <button className="icon-button" aria-label={t('Dismiss file change')} onClick={() => { session.external = false; redraw() }}><X /></button>
    </div>}
    {notice && <div className="notice error" role="alert">
      <span>{notice}</span><button className="icon-button" aria-label={t('Dismiss message')} onClick={() => setNotice('')}><X /></button>
    </div>}

    <div className="work-area">
      {prefs.sidebar && <aside className={`sidebar ${sidebarOverlay ? 'sidebar-overlay' : ''}`} aria-label={t('Document navigation')}>
        <div className="sidebar-tabs" role="group" aria-label={t('Navigation views')}>
          <button aria-pressed={sideTab === 'files'} onClick={() => setSideTab('files')}><FolderOpen />{t('Files')}</button>
          <button aria-pressed={sideTab === 'outline'} onClick={() => setSideTab('outline')}><ListTree />{t('Outline')}</button>
        </div>
        <div className="sidebar-content" onContextMenu={event => {
          if (sideTab !== 'files' || !workspace || (event.target instanceof Element && event.target.closest('button'))) return
          event.preventDefault()
          contextAt({ kind: 'entry', workspaceId: workspace.id, x: event.clientX, y: event.clientY })
        }}>
          {sideTab === 'outline' ? (session?.outline.length
            ? <ul className="outline-list">{session.outline.map(item => <li key={item.offset}>
              <button className="tree-item" style={{ paddingInlineStart: 10 + (item.depth - 1) * 11 }} title={item.text}
                onClick={() => selected && panes.current.get(selected)?.navigate(item.offset)}><span>{item.text}</span></button>
            </li>)}</ul>
            : <p className="side-empty">{t(markdown ? 'Headings appear here as you write.' : 'There are no headings in this file.')}</p>)
            : workspace ? <>
              <div className="workspace-name" title={workspace.name}>{workspace.name}
                <div className="workspace-actions">
                  <button className="icon-button" aria-label={t('Folder actions')} title={t('Folder actions')} onClick={event => {
                    const box = event.currentTarget.getBoundingClientRect()
                    contextAt({ kind: 'entry', workspaceId: workspace.id, x: box.left, y: box.bottom })
                  }}><Ellipsis /></button>
                  <button className="icon-button" aria-label={t('Open another folder')} onClick={() => void chooseFolder()}><FolderOpen /></button>
                </div>
              </div>
              <Directory key={workspace.id} workspace={workspace} selectedPath={session?.file.path ?? null} version={directoryVersion}
                revealPath={revealPath} language={locale} onOpen={openEntry}
                onMenu={(entry, x, y) => contextAt({ kind: 'entry', workspaceId: workspace.id, entry, x, y })} />
            </> : <div className="side-empty"><button className="secondary" onClick={() => void chooseFolder()}>{t('Open folder')}</button></div>}
        </div>
      </aside>}

      <div className="workspace-main" onDragOverCapture={overTabDropTarget} onDragLeaveCapture={leaveTabDropTarget}
        onDropCapture={dropTab} onDragEnd={endTabDrag}>
        {(layout.first.tabs.length > 0 || layout.second) && <nav className={`tabbar ${layout.second && layout.direction === 'right' ? 'tabs-right' : ''}`}
          style={{ '--group-percent': `${layout.ratio * 100}%` } as CSSProperties} aria-label={t('Open tabs')}>
          <div className="tab-list">
            {(['first', 'second'] as const).map(groupId => {
              const group = layout[groupId]
              if (!group) return null
              return <div key={groupId} data-pane={groupId}
                className={`tab-group ${layout.focused === groupId ? 'is-focused' : ''} ${dropPane === groupId ? 'is-drop-target' : ''}`}
                onClick={event => {
                  if (event.target === event.currentTarget) focusGroup(groupId, undefined, true)
                }}>
                <div className="group-tab-list" role="tablist" aria-label={t(layout.second ? groupId === 'first' ? 'First pane' : 'Second pane' : 'Open tabs')}>
                  {group.tabs.map(id => {
                    const record = tabs.current.get(id)?.record
                    if (!record) return null
                    const active = group.active === id
                    return <div key={id} className={`file-tab ${active ? 'is-active' : ''}`} onContextMenu={event => {
                      event.preventDefault(); contextAt({ kind: 'tab', id, x: event.clientX, y: event.clientY })
                    }}>
                      <button id={'tab-' + id} className="tab-content" role="tab" aria-selected={active}
                        aria-controls={'file-' + id} title={record.file.path ?? record.file.name} tabIndex={active ? 0 : -1}
                        draggable={!!layout.second} data-dragging={draggedTab === id || undefined}
                        onDragStart={event => startTabDrag(event, id)}
                        onClick={() => focusGroup(groupId, id, true)} onKeyDown={event => tabKeys(event, groupId, id)}>
                        <FileText /><span className="tab-name">{record.file.name}</span>
                        {record.dirty && <span className="dirty-mark" aria-label={t('Unsaved changes')} />}
                      </button>
                      <button className="file-tab-close" aria-label={`${t('Close tab')}: ${record.file.name}`}
                        title={t('Close tab')} onClick={() => void closeTab(id)}><X /></button>
                    </div>
                  })}
                </div>
                <button className="icon-button tab-add" aria-label={t('New tab')} title={t('New tab')}
                  onClick={() => void open(platform.newDocument, true, groupId)}><Plus /></button>
              </div>
            })}
          </div>
        </nav>}

        <div ref={groupSpace} className={`group-space ${layout.second ? 'group-' + layout.direction : ''}`}
          style={{ '--group-percent': `${layout.ratio * 100}%` } as CSSProperties}>
          {layout.second && <div className="group-separator" role="separator" tabIndex={0}
            aria-label={t('Resize file panes')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(layout.ratio * 100)}
            aria-orientation={layout.direction === 'right' ? 'vertical' : 'horizontal'} onKeyDown={resizeSplit}
            onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault() }}
            onPointerMove={dragSplit} />}
          {(['first', 'second'] as const).map(groupId => {
            const group = layout[groupId]
            if (!group || group.active) return null
            const pos = groupId === 'first' ? 1 : 3
            return <div key={groupId} data-pane={groupId}
              className={`file-surface empty-surface ${layout.focused === groupId ? 'is-focused' : ''} ${dropPane === groupId ? 'is-drop-target' : ''}`}
              style={{ gridColumn: layout.direction === 'down' ? 1 : pos, gridRow: layout.direction === 'down' ? pos : 1 }}
              onPointerDown={() => focusGroup(groupId)}>
              <section className="welcome"><div className="welcome-content">
                <div className="welcome-mark" aria-hidden="true">{layout.second ? <Columns2 /> : <BookOpen />}</div>
                <h1>{layout.second ? t('No file in this pane') : 'typo'}</h1>
                {!layout.second && <p>{t('Your local Markdown editor.')}</p>}
                <div className="welcome-actions">
                  <button className="primary" onClick={() => void openFiles(groupId)}>
                    <FolderOpen />{t(layout.second ? 'Open a file here' : 'Open file')}<kbd>⌘O</kbd>
                  </button>
                  <button className="secondary" onClick={() => void open(platform.newDocument, true, groupId)}>
                    <FilePlus2 />{t('New document')}<kbd>⌘N</kbd>
                  </button>
                </div>
                {!layout.second && <button className="text-button" onClick={() => void chooseFolder()}>{t('Open folder')}</button>}
              </div></section>
            </div>
          })}
          {[...tabs.current.values()].map(tab => {
            const { id, record, view } = tab
            const owner = groupOf(layout, id)
            if (!owner) return null
            const visible = layout[owner]?.active === id
            const pos = owner === 'first' ? 1 : 3
            const active = visible && layout.focused === owner
            return <section id={'file-' + id} key={id} role="tabpanel" aria-labelledby={'tab-' + id} hidden={!visible} data-pane={owner}
              style={{ gridColumn: layout.direction === 'down' ? 1 : pos, gridRow: layout.direction === 'down' ? pos : 1 }}
              className={`file-surface ${active ? 'is-focused' : ''} ${visible && dropPane === owner ? 'is-drop-target' : ''}`}>
              {layout.second && layout.direction === 'down' && <button className="file-surface-header" title={t('Switch to this pane')}
                draggable data-dragging={draggedTab === id || undefined} onDragStart={event => startTabDrag(event, id)}
                onClick={() => focusGroup(owner, id, true)}><FileText /><span>{record.file.name}</span></button>}
              <DocumentPane
                key={record.file.documentId}
                ref={handle => { if (handle) panes.current.set(id, handle); else panes.current.delete(id) }}
                file={record.file} viewId={id} initialContent={record.content} initialChange={record.lastChange}
                previewDocument={record.previewDocument}
                active={visible} focused={active} outlineActive={active && prefs.sidebar && sideTab === 'outline'} language={locale}
                mode={view.mode} direction={view.direction} editorSide={view.editorSide}
                editorRow={view.editorRow}
                ratio={view[view.direction]} sync={view.sync}
                onFocus={() => focusGroup(owner, id)}
                onEditorBlur={() => void save(record, false, { mode: 'onFocusChange' })}
                onChange={update => change(tab, update)}
                onOutline={items => {
                  record.outline = items
                  const focusedId = activeTab(currentLayout.current)
                  if (focusedId && tabs.current.get(focusedId)?.record === record) redraw()
                }}
                onOpenDocumentLink={(reference, fragment) => { void openDocumentLink(id, reference, fragment) }}
                onRatio={ratio => changeView(tab, { [view.direction]: ratio })}
                onError={showError} onImportImage={image => { void insertImage(tab, image) }} />
            </section>
          })}
        </div>
      </div>
    </div>

    <footer className="statusbar">
      <div className="status-left">
        {session ? <><span className={session.dirty ? 'status-dot pending' : 'status-dot'} />
          <span>{t(session.saving ? 'Saving…' : session.dirty ? 'Unsaved changes' : session.file.path ? 'Saved locally' : 'Untitled')}</span>
        </> : <span>{t('Local files')}</span>}
        {drafts.length > 0 && <div className="popover-wrap" data-popover>
          <button className="status-button" aria-expanded={menu === 'drafts'} onClick={() => startMenu('drafts')}>{t('Recover drafts')}</button>
          {menu === 'drafts' && <div className="popover upward" role="group" aria-label={t('Recover drafts')}>
            {drafts.map(draft => <button key={draft.id} title={draft.name} onClick={() => {
              setMenu(null); void open(() => platform.restore(draft.id))
            }}><FileText /><span>{draft.name}</span></button>)}
          </div>}
        </div>}
      </div>
      {selectedTab && <div className="status-right">
        {markdown && selectedTab.view.mode === 'split' && <button className="status-button" aria-pressed={selectedTab.view.sync}
          onClick={() => changeView(selectedTab, { sync: !selectedTab.view.sync })}>
          {selectedTab.view.sync ? <Link2 /> : <Link2Off />}<span>{t(selectedTab.view.sync ? 'Scroll linked' : 'Scroll independent')}</span>
        </button>}
        {!markdown && <span>{t('Plain text')}</span>}
        <span>UTF-8</span>
      </div>}
    </footer>

    {context && <div ref={contextMenu} className="popover tab-context" role="group" data-popover
      style={{ left: context.x, top: context.y }}>
      {context.kind === 'tab' ? <>
        <button onClick={() => openInOtherPane(context.id)}><Columns2 />{t('Open in other pane')}</button>
        {layout.second ? <button onClick={() => moveToOther(context.id)}><Columns2 />{t('Move to other pane')}</button> : <>
          <button onClick={() => splitFiles('right', context.id)}><Columns2 />{t('Split Right')}</button>
          <button onClick={() => splitFiles('down', context.id)}><Rows2 />{t('Split Down')}</button>
        </>}
      </> : <>
        {context.entry && !context.entry.directory && <>
          <button onClick={() => { setContext(null); openEntry(context.entry!.relative) }}><FileText />{t('Open file')}</button>
          <button onClick={() => { setContext(null); openEntry(context.entry!.relative, true) }}><Columns2 />{t('Open in other pane')}</button>
        </>}
        <button onClick={() => beginEntry({
          action: 'create', workspaceId: context.workspaceId, parent: context.entry?.directory
            ? context.entry.relative : context.entry?.relative.split('/').slice(0, -1).join('/') ?? '', directory: false,
        })}><FilePlus2 />{t('New File…')}</button>
        <button onClick={() => beginEntry({
          action: 'create', workspaceId: context.workspaceId, parent: context.entry?.directory
            ? context.entry.relative : context.entry?.relative.split('/').slice(0, -1).join('/') ?? '', directory: true,
        })}><FolderPlus />{t('New Folder…')}</button>
        {context.entry && <button onClick={() => beginEntry({ action: 'rename', workspaceId: context.workspaceId, entry: context.entry! })}>
          <Pencil />{t('Rename…')}
        </button>}
      </>}
      {copyTarget && <>
        <button onClick={() => copyContextPath(copyTarget, false)}><Copy />{t('Copy Path')}</button>
        <button onClick={() => copyContextPath(copyTarget, true)}><Copy />{t('Copy Relative Path')}</button>
      </>}
      {context.kind === 'tab' && <button onClick={() => { setContext(null); void closeTab(context.id) }}><X />{t('Close tab')}</button>}
    </div>}

    <dialog className="confirm-dialog" ref={modal} onCancel={event => {
      event.preventDefault()
      if (entryOperation) closeEntry()
      else question?.finish('cancel')
    }}>
      {entryOperation && <form onSubmit={event => void submitEntry(event)}>
        <h2>{t(entryOperation.action === 'rename' ? 'Rename' : entryOperation.directory ? 'New Folder' : 'New File')}</h2>
        <label className="entry-field">{t('Name')}
          <input ref={entryInput} type="text" value={entryName} disabled={entryBusy} autoComplete="off"
            spellCheck={false} onChange={event => { setEntryName(event.target.value); setEntryError('') }} />
        </label>
        {entryError && <p className="entry-error" role="alert">{entryError}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={closeEntry} disabled={entryBusy}>{t('Cancel')}</button>
          <button type="submit" className="primary" disabled={entryBusy}>{t(entryOperation.action === 'rename' ? 'Rename' : 'Create')}</button>
        </div>
      </form>}
      {question && <><h2>{t(question.title)}</h2><p>{t(question.description)}</p><div className="dialog-actions">
        {question.choices.map(choice => <button key={choice.id} className={choice.primary ? 'primary' : 'secondary'}
          onClick={() => question.finish(choice.id)}>{t(choice.label)}</button>)}
      </div></>}
    </dialog>
  </main>
}
