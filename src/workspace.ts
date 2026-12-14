export type GroupId = 'first' | 'second'
export type SplitDirection = 'right' | 'down'

interface TabGroup {
  tabs: string[]
  active: string | null
}

export interface WorkspaceLayout {
  first: TabGroup
  second: TabGroup | null
  focused: GroupId
  direction: SplitDirection
  ratio: number
}

export const initialLayout: WorkspaceLayout = {
  first: { tabs: [], active: null }, second: null, focused: 'first', direction: 'right', ratio: 0.5,
}

export type WorkspaceAction =
  | { type: 'open'; id: string; group?: GroupId }
  | { type: 'focus'; group: GroupId; id?: string }
  | { type: 'close'; id: string }
  | { type: 'replace'; from: string; to: string }
  | { type: 'split'; direction: SplitDirection; id?: string; moveActive?: boolean }
  | { type: 'move'; id: string; to: GroupId }
  | { type: 'merge'; duplicates?: ReadonlySet<string> }
  | { type: 'resize'; ratio: number }

export function groupOf(state: WorkspaceLayout, id: string): GroupId | undefined {
  if (state.first.tabs.includes(id)) return 'first'
  if (state.second?.tabs.includes(id)) return 'second'
}

export function activeTab(state: WorkspaceLayout) {
  return state[state.focused]?.active ?? null
}

function remove(group: TabGroup, id: string): TabGroup {
  const index = group.tabs.indexOf(id)
  const tabs = group.tabs.filter(tab => tab !== id)
  return { tabs, active: group.active === id ? tabs[Math.min(index, tabs.length - 1)] ?? null : group.active }
}

export function workspaceLayout(state: WorkspaceLayout, action: WorkspaceAction): WorkspaceLayout {
  switch (action.type) {
    case 'open': {
      const current = groupOf(state, action.id)
      if (current) {
        if (action.group && action.group !== current && state[action.group]) {
          return workspaceLayout(state, { type: 'move', id: action.id, to: action.group })
        }
        return workspaceLayout(state, { type: 'focus', group: current, id: action.id })
      }
      const to = action.group && state[action.group] ? action.group : state.focused
      const group = state[to]!
      return { ...state, focused: to, [to]: { tabs: [...group.tabs, action.id], active: action.id } }
    }
    case 'focus': {
      const group = state[action.group]
      if (!group || (action.id && !group.tabs.includes(action.id))) return state
      if (state.focused === action.group && (!action.id || group.active === action.id)) return state
      return { ...state, focused: action.group, [action.group]: { ...group, active: action.id ?? group.active } }
    }
    case 'close': {
      const from = groupOf(state, action.id)
      return from ? { ...state, [from]: remove(state[from]!, action.id) } : state
    }
    case 'replace': {
      const from = groupOf(state, action.from)
      if (!from) return state
      const group = state[from]!
      return { ...state, [from]: {
        tabs: group.tabs.map(id => id === action.from ? action.to : id),
        active: group.active === action.from ? action.to : group.active,
      } }
    }
    case 'split': {
      if (state.second) return { ...state, direction: action.direction }
      const next: WorkspaceLayout = {
        ...state, second: { tabs: [], active: null }, direction: action.direction, focused: 'second',
      }
      const id = action.id ?? state.first.active
      if (id && action.moveActive !== false && state.first.tabs.includes(id) && state.first.tabs.length > 1) {
        return workspaceLayout(next, { type: 'move', id, to: 'second' })
      }
      return next
    }
    case 'move': {
      const from = groupOf(state, action.id)
      const target = state[action.to]
      if (!from || !target) return state
      if (from === action.to) return workspaceLayout(state, { type: 'focus', group: from, id: action.id })
      return {
        ...state,
        focused: action.to,
        [from]: remove(state[from]!, action.id),
        [action.to]: { tabs: [...target.tabs, action.id], active: action.id },
      }
    }
    case 'merge': {
      if (!state.second) return state
      const tabs = [...state.first.tabs, ...state.second.tabs].filter(id => !action.duplicates?.has(id))
      const active = [activeTab(state), state.first.active, state.second.active]
        .find(id => id !== null && tabs.includes(id)) ?? tabs[0] ?? null
      return {
        ...state, first: { tabs, active }, second: null, focused: 'first',
      }
    }
    case 'resize':
      return { ...state, ratio: action.ratio }
  }
}
