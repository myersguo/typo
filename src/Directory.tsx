import { ChevronDown, ChevronRight, File, FileImage, FileText, Folder, FolderOpen } from 'lucide-react'
import { useEffect, useState } from 'react'
import { translate, type Locale } from './i18n'
import { errorText, platform, type Entry, type Workspace } from './platform'

interface Props {
  workspace: Workspace
  relative?: string
  version: number
  revealPath?: string
  selectedPath: string | null
  language: Locale
  onOpen(relative: string, other?: boolean): void
  onMenu?(entry: Entry, x: number, y: number): void
}

export function Directory({ workspace, relative = '', version, revealPath, selectedPath, language, onOpen, onMenu }: Props) {
  const [rows, setRows] = useState<Entry[] | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [error, setError] = useState<unknown>(null)
  const t = (key: Parameters<typeof translate>[1]) => translate(language, key)

  useEffect(() => {
    let current = true
    platform.list(workspace.id, relative).then(entries => {
      if (!current) return
      setRows(entries)
      setError(null)
    }).catch(reason => { if (current) setError(reason) })
    return () => { current = false }
  }, [workspace.id, relative, version])

  useEffect(() => {
    const prefix = relative ? relative + '/' : ''
    if (!revealPath?.startsWith(prefix)) return
    const [child, next] = revealPath.slice(prefix.length).split('/')
    if (!child || !next) return
    const folder = prefix + child
    setOpen(previous => previous.has(folder) ? previous : new Set([...previous, folder]))
  }, [relative, revealPath])

  if (error) return <p className="side-empty" role="status">{errorText(error, language)}</p>
  if (!rows) return <p className="side-empty">{t('Reading folder…')}</p>
  if (!rows.length && !relative) return <p className="side-empty">{t('This folder is empty.')}</p>

  return <ul className="directory">
    {rows.map(entry => {
      const expanded = open.has(entry.relative)
      const selected = !entry.directory && selectedPath?.endsWith('/' + entry.relative)
      const EntryIcon = entry.kind === 'image' ? FileImage : entry.kind === 'binary' ? File : FileText
      return <li key={entry.relative}>
        <button
          className="tree-item"
          title={entry.name}
          aria-current={selected ? 'page' : undefined}
          aria-expanded={entry.directory ? expanded : undefined}
          onContextMenu={event => {
            if (!onMenu) return
            event.preventDefault()
            event.stopPropagation()
            const box = event.currentTarget.getBoundingClientRect()
            onMenu(entry, event.clientX || box.left + 14, event.clientY || box.bottom)
          }}
          onClick={event => {
            if (!entry.directory) return onOpen(entry.relative, event.altKey)
            setOpen(previous => {
              const next = new Set(previous)
              if (expanded) next.delete(entry.relative)
              else next.add(entry.relative)
              return next
            })
          }}>
          {entry.directory
            ? <>{expanded ? <ChevronDown /> : <ChevronRight />}{expanded ? <FolderOpen /> : <Folder />}</>
            : <><span className="tree-indent" /><EntryIcon /></>}
          <span>{entry.name}</span>
        </button>
        {entry.directory && expanded &&
          <Directory workspace={workspace} relative={entry.relative} version={version} revealPath={revealPath} selectedPath={selectedPath}
            language={language} onOpen={onOpen} onMenu={onMenu} />}
      </li>
    })}
  </ul>
}
