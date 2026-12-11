import { describe, expect, it } from 'vitest'
import { activeTab, groupOf, initialLayout, workspaceLayout } from './workspace'

describe('workspace tabs and file panes', () => {
  it('moves the current tab into the new pane without copying either session', () => {
    let state = workspaceLayout(initialLayout, { type: 'open', id: 'notes' })
    state = workspaceLayout(state, { type: 'open', id: 'config' })
    state = workspaceLayout(state, { type: 'split', direction: 'right' })
    expect(state.first).toEqual({ tabs: ['notes'], active: 'notes' })
    expect(state.second).toEqual({ tabs: ['config'], active: 'config' })
    expect(activeTab(state)).toBe('config')
    state = workspaceLayout(state, { type: 'split', direction: 'down' })
    expect(groupOf(state, 'notes')).toBe('first')
    expect(groupOf(state, 'config')).toBe('second')
  })

  it('leaves a sole document in place and focuses an empty pane for the next open', () => {
    let state = workspaceLayout(initialLayout, { type: 'open', id: 'notes' })
    state = workspaceLayout(state, { type: 'split', direction: 'down' })
    expect(activeTab(state)).toBeNull()
    expect(state.first.active).toBe('notes')
    state = workspaceLayout(state, { type: 'open', id: 'config' })
    expect(state.second?.active).toBe('config')
    state = workspaceLayout(state, { type: 'open', id: 'notes' })
    expect(state.focused).toBe('first')
    expect(state.second?.tabs).toEqual(['config'])
    state = workspaceLayout(state, { type: 'open', id: 'notes', group: 'second' })
    expect(state.first.tabs).toEqual([])
    expect(state.second?.tabs).toEqual(['config', 'notes'])
  })

  it('places an in-flight open in the remaining pane when groups are merged before it returns', () => {
    let state = workspaceLayout(initialLayout, { type: 'split', direction: 'right' })
    state = workspaceLayout(state, { type: 'merge' })
    state = workspaceLayout(state, { type: 'open', id: 'late', group: 'second' })
    expect(state.first).toEqual({ tabs: ['late'], active: 'late' })
  })

  it('preserves the other pane on close and keeps the active file when merging', () => {
    let state = workspaceLayout(initialLayout, { type: 'open', id: 'one' })
    state = workspaceLayout(state, { type: 'open', id: 'two' })
    state = workspaceLayout(state, { type: 'split', direction: 'right' })
    state = workspaceLayout(state, { type: 'open', id: 'three' })
    state = workspaceLayout(state, { type: 'close', id: 'three' })
    expect(activeTab(state)).toBe('two')
    state = workspaceLayout(state, { type: 'replace', from: 'two', to: 'two-reloaded' })
    state = workspaceLayout(state, { type: 'merge' })
    expect(state.first).toEqual({ tabs: ['one', 'two-reloaded'], active: 'two-reloaded' })
  })
})
