// Run on macOS against the isolated native-test app bundle:
// node tests/workspace-native.mjs [path/to/typo.app]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const app = resolve(process.argv[2] ?? 'src-tauri/target/debug/bundle/macos/typo.app')
const textOutput = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
const bundleId = textOutput('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleIdentifier', join(app, 'Contents/Info.plist')])
assert.match(bundleId, /\.integration$/, 'Use the isolated native-test app bundle')

const workspace = await mkdtemp(join(tmpdir(), 'typo-workspace-native-'))
const copyPathOnly = process.env.TYPO_COPY_PATH_ONLY === '1'
const files = workspace
const state = join(workspace, 'state')
const config = join(state, 'config')
const preferencesPath = join(config, 'preferences.json')
const markdown = join(files, 'Overview.md')
const plainText = join(files, 'Notes.txt')
const json = join(files, 'Options.json')
const initialMarkdown = '# Workspace overview\n\n**Markdown preview**\n'
const initialNotes = 'UTF-8 notes 中文\n'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64')
await mkdir(files, { recursive: true })
await mkdir(config, { recursive: true })
await Promise.all([
  writeFile(preferencesPath, JSON.stringify({ language: 'en', mode: 'split', direction: 'right' })),
  writeFile(markdown, initialMarkdown),
  writeFile(plainText, initialNotes),
  writeFile(json, '{ "preview": false }\n'),
  writeFile(join(files, '.workspace-env'), 'WORKSPACE_FIXTURE=enabled\n'),
  writeFile(join(files, 'Picture.png'), png),
  writeFile(join(files, 'Reference.pdf'), '%PDF-1.4\n%%EOF\n'),
])

const port = await new Promise((resolvePort, reject) => {
  const socket = createServer()
  socket.once('error', reject)
  socket.listen(0, '127.0.0.1', () => {
    const { port } = socket.address()
    socket.close(error => error ? reject(error) : resolvePort(port))
  })
})
const origin = `http://127.0.0.1:${port}`
let session
let pid

async function request(path, value, method = value === undefined ? 'GET' : 'POST') {
  const response = await fetch(origin + path, {
    method,
    ...(value === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }),
    signal: AbortSignal.timeout(6500),
  })
  const { value: result } = await response.json()
  if (!response.ok || result?.error) throw new Error(JSON.stringify(result))
  return result
}

async function eventually(check, message, timeout = 13000) {
  const end = performance.now() + timeout
  let detail
  while (performance.now() < end) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { detail = error.message }
    await delay(70)
  }
  throw new Error(message + (detail ? ` (${detail})` : ''))
}

function js(script, ...args) {
  return request(`/session/${session}/execute/sync`, { script, args })
}

async function launch(documents) {
  const copyFixtures = copyPathOnly ? [
    '--env', 'TYPO_TEST_CAPTURE_CLIPBOARD=1',
    '--env', `TYPO_TEST_WORKSPACE=${files}`,
  ] : []
  execFileSync('/usr/bin/open', ['-n', '-a', app, '--env', `TAURI_WEBDRIVER_PORT=${port}`,
    '--env', `TYPO_TEST_STATE=${state}`, ...copyFixtures, '--stderr', join(workspace, 'stderr.log'), ...documents])
  await eventually(() => request('/status'), 'WebDriver did not start', 22000)
  pid = Number(textOutput('/usr/sbin/lsof', ['-ti', `TCP:${port}`, '-sTCP:LISTEN']))
  assert.ok(Number.isInteger(pid) && pid > 0)
  session = (await request('/session', { capabilities: { alwaysMatch: {} } })).sessionId
  assert.ok(session)
}

async function stop() {
  if (session) await request(`/session/${session}`, undefined, 'DELETE').catch(() => {})
  session = undefined
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
  pid = undefined
  await eventually(async () => {
    try { await request('/status'); return false } catch { return true }
  }, 'Old test instance did not stop')
}

const source = '.file-surface.is-focused:not([hidden]) .cm-content'

function sourceContains(text) {
  return js('return document.querySelector(arguments[0])?.textContent.includes(arguments[1])', source, text)
}

function tabs() {
  return js('return Array.from(document.querySelectorAll("[role=tab] .tab-name")).map(node => node.textContent)')
}

async function click(label, selector = 'button') {
  await eventually(() => js(`
    const target = [...document.querySelectorAll(arguments[0])].find(button =>
      button.getClientRects().length && !button.disabled && [button.getAttribute('aria-label'), button.textContent.trim()].includes(arguments[1]));
    if (!target) return false;
    target.click();
    return true;
  `, selector, label), `Missing button: ${label}`)
}

async function selectTab(name, pane) {
  await click(name, pane ? `.tab-group[data-pane="${pane}"] [role=tab]` : '[role=tab]')
  await eventually(() => js(`
    const group = document.querySelector('.tab-group.is-focused');
    if (arguments[1] && group?.dataset.pane !== arguments[1]) return false;
    return [...(group?.querySelectorAll('[role=tab][aria-selected=true]') ?? [])]
      .some(node => node.querySelector('.tab-name')?.textContent === arguments[0]);
  `, name, pane ?? null), `Tab not selected: ${name}`)
}

async function openTabMenu(name, pane) {
  await eventually(() => js(`
    const scope = arguments[1] ? document.querySelector('.tab-group[data-pane="' + arguments[1] + '"]') : document;
    const tab = [...(scope?.querySelectorAll('[role=tab]') ?? [])].find(node =>
      node.querySelector('.tab-name')?.textContent === arguments[0]);
    if (!tab) return false;
    const { left, top } = tab.getBoundingClientRect();
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left + 8, clientY: top + 8 }));
    return true;
  `, name, pane ?? null), `Could not open the tab menu for ${name}`)
}

async function openTreeMenu(name) {
  await eventually(() => js(`
    const item = [...document.querySelectorAll('.directory .tree-item')].find(node => node.title === arguments[0]);
    if (!item) return false;
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return true;
  `, name), `Could not open the file tree menu for ${name}`)
}

async function checkCopiedPath(label, expected, openMenu) {
  const clipboard = join(state, 'clipboard.txt')
  await rm(clipboard, { force: true })
  await openMenu()
  await click(label, '.tab-context button')
  await eventually(async () => await readFile(clipboard, 'utf8') === expected,
    `${label} did not write the expected path: ${expected}`)
}

async function checkCopyPathMenus() {
  const folder = 'Nested folder'
  const name = '%!PS-Adobe-路径 测试.md'
  const nestedFile = join(files, folder, name)
  await mkdir(join(files, folder))
  await writeFile(nestedFile, '# Copy path fixture\n')
  await launch([nestedFile])
  await eventually(async () => (await tabs()).includes(name), 'The path fixture did not open')
  const tabPath = await js('return document.querySelector("[role=tab][aria-selected=true]").title')
  assert.equal(await realpath(tabPath), await realpath(nestedFile))
  const tabMenu = () => openTabMenu(name)
  await checkCopiedPath('Copy Path', tabPath, tabMenu)
  await checkCopiedPath('Copy Relative Path', name, tabMenu)

  await click('Toggle sidebar')
  await click('Open folder', '.sidebar button')
  await click(folder, '.directory .tree-item')
  await checkCopiedPath('Copy Relative Path', `${folder}/${name}`, tabMenu)
  const canonicalRoot = await realpath(files)
  const treeMenu = () => openTreeMenu(name)
  await checkCopiedPath('Copy Path', join(canonicalRoot, folder, name), treeMenu)
  await checkCopiedPath('Copy Relative Path', `${folder}/${name}`, treeMenu)
  await checkCopiedPath('Copy Path', join(canonicalRoot, folder), () => openTreeMenu(folder))
  await checkCopiedPath('Copy Relative Path', folder, () => openTreeMenu(folder))
  await checkCopiedPath('Copy Path', canonicalRoot, () => click('Folder actions'))
  await checkCopiedPath('Copy Relative Path', '.', () => click('Folder actions'))

  await click('New tab')
  const untitled = await eventually(() => js(`
    const tab = document.querySelector('.tab-group.is-focused [role=tab][aria-selected=true]');
    return tab && tab.title.startsWith('Untitled') && tab.querySelector('.tab-name')?.textContent;
  `), 'An untitled tab did not open')
  await openTabMenu(untitled)
  assert.equal(await js(`
    return [...document.querySelectorAll('.tab-context button')].some(button =>
      ['Copy Path', 'Copy Relative Path'].includes(button.textContent.trim()));
  `), false, 'An untitled tab should not offer path actions')
  console.log('Tab, file tree, and folder action menus copied the expected paths without disturbing the system clipboard')
}

function fileViews(name) {
  return js(`
    return [...document.querySelectorAll('.tab-group [role=tab]')]
      .filter(tab => tab.querySelector('.tab-name')?.textContent === arguments[0])
      .map(tab => {
        const panel = document.getElementById(tab.getAttribute('aria-controls'));
        return {
          pane: tab.closest('.tab-group').dataset.pane,
          panel: panel?.id,
          visible: Boolean(panel && !panel.hidden),
          dirty: Boolean(tab.querySelector('.dirty-mark')),
          source: panel?.querySelector('.cm-content')?.textContent,
        };
      });
  `, name)
}

async function openOverviewInOtherPane() {
  await openTabMenu('Overview.md', 'first')
  await click('Open in other pane', '.tab-context button')
  await eventually(async () => {
    const views = await fileViews('Overview.md')
    return views.length === 2 && views.every(view => view.visible && view.panel) &&
      views[0].panel !== views[1].panel
  }, 'The same file did not appear in two independent editor views')
}

async function expectSharedEdits(markers, dirty = true) {
  await eventually(async () => {
    const views = await fileViews('Overview.md')
    return views.length === 2 && views.every(view =>
      view.dirty === dirty && markers.every(marker => view.source?.includes(marker)))
  }, 'The two views did not share edits and dirty state')
}

async function dragBetweenPanes(from, to) {
  assert.equal(await js(`
    const source = document.querySelector(arguments[0]);
    const target = document.querySelector(arguments[1]);
    if (!source?.draggable || !target?.getClientRects().length) return false;
    const dataTransfer = new DataTransfer();
    const dispatch = (node, type) => node.dispatchEvent(new DragEvent(type, {
      dataTransfer, bubbles: true, cancelable: true,
    }));
    if (!dispatch(source, 'dragstart')) return false;
    dispatch(target, 'dragenter');
    const accepted = !dispatch(target, 'dragover');
    if (accepted) dispatch(target, 'drop');
    dispatch(source, 'dragend');
    return accepted;
  `, from, to), true, `Could not drag from ${from} to ${to}`)
}

function selectedTabInPane(name, pane) {
  return js(`
    const tab = document.querySelector('.tab-group[data-pane="' + arguments[0] + '"] [role=tab][aria-selected="true"]');
    return tab?.querySelector('.tab-name')?.textContent === arguments[1];
  `, pane, name)
}

async function insert(text) {
  await eventually(() => js(`
    const node = document.querySelector(arguments[0]);
    if (!node) return false;
    node.focus();
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return document.execCommand('insertText', false, arguments[1]);
  `, source, text), 'Could not enter text in the focused editor')
  await eventually(() => sourceContains(text), 'CodeMirror did not retain the edit')
}

function surfaceRects() {
  return js(`
    return [...document.querySelectorAll('.file-surface[role=tabpanel]:not([hidden])')].map(surface => {
      const bounds = surface.getBoundingClientRect();
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    });
  `)
}

async function split(direction) {
  await click('Split files')
  await click(direction === 'right' ? 'Split Right' : 'Split Down', '.popover button')
  await eventually(async () => {
    const [first, second] = await surfaceRects()
    if (!first || !second || first.width === 0 || second.width === 0) return false
    return direction === 'right'
      ? Math.abs(first.y - second.y) < 3 && Math.abs(first.x - second.x) > 150
      : Math.abs(first.x - second.x) < 3 && Math.abs(first.y - second.y) > 150
  }, `File split ${direction} did not make two visible, separate surfaces`)
  assert.equal(await js(`
    const splitter = document.querySelector('.group-separator');
    const rect = splitter.getBoundingClientRect();
    const vertical = arguments[0] === 'right';
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (Math.abs((vertical ? rect.width : rect.height) - 1) >= 0.1) return false;
    if (![-2.5, 2.5].every(offset =>
      document.elementFromPoint(x + (vertical ? offset : 0), y + (vertical ? 0 : offset)) === splitter)) return false;
    if (!vertical) return true;
    const [leftTabs, rightTabs] = document.querySelectorAll('.tabs-right .tab-group');
    return Math.abs(leftTabs.getBoundingClientRect().right - rect.left) < 0.5 &&
      Math.abs(rightTabs.getBoundingClientRect().left - rect.right) < 0.5;
  `, direction), true, `File split ${direction} did not keep its thin divider and drag target aligned`)
}

async function screenshot(name) {
  const pngBytes = await request(`/session/${session}/screenshot`)
  await writeFile(join(workspace, name), Buffer.from(pngBytes, 'base64'))
}

function cocoa(keys) {
  return textOutput('/usr/bin/osascript', ['-e', `tell application "System Events"
    set targetProcess to first process whose unix id is ${pid}
    ${keys}
  end tell`])
}

const selectInput = join(workspace, 'select-input')
let originalInput
if (!copyPathOnly) {
  execFileSync('/usr/bin/swiftc', [new URL('./select-input.swift', import.meta.url).pathname, '-o', selectInput])
  originalInput = textOutput(selectInput, [])
}

function chooseFolder() {
  cocoa(`set frontmost of targetProcess to true
    key code 5 using {command down, shift down}
    delay 0.45
    keystroke ${JSON.stringify(files)}
    delay 0.45
    key code 36
    delay 0.55
    key code 36
    delay 0.55
    if (count of sheets of window 1 of targetProcess) > 0 then key code 36`)
}

function windowRect() {
  return request(`/session/${session}/window/rect`)
}

function sameRect(a, b) {
  return ['x', 'y', 'width', 'height'].every(key => Math.abs(a[key] - b[key]) < 4)
}

let pointerHelper

async function doubleClick() {
  if (!process.env.TYPO_PHYSICAL_POINTER) {
    return js(`
      document.querySelector('.title-rail').dispatchEvent(new MouseEvent('dblclick', {
        bubbles: true, button: 0, detail: 2
      }));
    `)
  }
  if (!pointerHelper) {
    pointerHelper = join(workspace, 'double-click')
    const sourceFile = join(workspace, 'double-click.swift')
    await writeFile(sourceFile, `import CoreGraphics
import Foundation
let x = Double(CommandLine.arguments[1])!
let y = Double(CommandLine.arguments[2])!
let point = CGPoint(x: x, y: y)
for count in 1...2 {
  for kind: CGEventType in [.leftMouseDown, .leftMouseUp] {
    let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left)!
    event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
    event.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.04)
  }
}
`)
    execFileSync('/usr/bin/swiftc', [sourceFile, '-o', pointerHelper])
  }
  cocoa('return frontmost of targetProcess')
  const midpoint = await js(`
    const box = document.querySelector('.title-rail').getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  `)
  const frame = await windowRect()
  execFileSync(pointerHelper, [String(frame.x + midpoint.x), String(frame.y + midpoint.y)])
}

async function titlebar() {
  let preference
  try {
    preference = textOutput('/usr/bin/defaults', ['read', '-g', 'AppleActionOnDoubleClick']).toLowerCase()
  } catch { preference = 'zoom' }
  await request(`/session/${session}/window/rect`, { x: 80, y: 110, width: 1120, height: 760 })
  await delay(235)
  const before = await windowRect()
  await doubleClick()
  if (['minimize', 'minimise'].includes(preference)) {
    await eventually(
      () => cocoa('return value of attribute "AXMinimized" of window 1 of targetProcess') === 'true',
      'Double-click did not minimize the real native window',
    )
  } else if (['none', 'no action', 'noaction', 'off'].includes(preference)) {
    await delay(450)
    assert.ok(sameRect(before, await windowRect()), 'Window must keep its frame when double-click is disabled')
  } else {
    await eventually(async () => !sameRect(before, await windowRect()), 'Double-click did not zoom the real native window')
    await doubleClick()
    await eventually(async () => sameRect(before, await windowRect()), 'Second double-click did not restore the previous frame')
  }
  console.log(`Native titlebar honored macOS double-click action: ${preference}`)
}

try {
  if (!copyPathOnly) {
    execFileSync(selectInput, ['com.apple.keylayout.ABC'])
    await launch([markdown, plainText, json])
    await eventually(async () => (await tabs()).length === 3, 'Finder did not open all three files into tabs')
    assert.deepEqual((await tabs()).sort(), ['Notes.txt', 'Options.json', 'Overview.md'])
  }
  if (copyPathOnly) {
    await checkCopyPathMenus()
  } else if (process.env.TYPO_TITLEBAR_ONLY) {
    await titlebar()
  } else {
    await selectTab('Overview.md')
    await eventually(() => js(`
      return document.querySelectorAll('.file-surface[role=tabpanel]:not([hidden])').length === 1 &&
        document.querySelector('.file-surface.is-focused .panes')?.classList.contains('mode-split') &&
        document.querySelector('.file-surface.is-focused .markdown-body h1')?.textContent === 'Workspace overview';
    `), 'Markdown source/preview split was not available separately from file split')
    await insert(' unsaved-workspace-draft')

    await selectTab('Notes.txt')
    assert.ok(await sourceContains('UTF-8 notes 中文'))
    assert.equal(await js(`
      const surface = document.querySelector('.file-surface.is-focused');
      return surface.querySelector('.panes').classList.contains('mode-edit') &&
        !surface.querySelector('.markdown-body');
    `), true)
    await insert(' edited-in-a-separate-tab')
    await click('Save document')
    await eventually(async () => (await readFile(plainText, 'utf8')).includes('edited-in-a-separate-tab'), 'Plain text save did not update the local file')
    assert.equal(await readFile(markdown, 'utf8'), initialMarkdown)
    await selectTab('Overview.md')
    assert.ok(await sourceContains('unsaved-workspace-draft'))
    assert.ok(await js('return !!document.querySelector(arguments[0])', '[role=tab][title$="Overview.md"] .dirty-mark'))
    console.log('Finder tabs, independent saved/unsaved state, UTF-8 text editing, and separate Markdown preview split passed')

    await selectTab('Options.json')
    await split('right')
    const fileTabLists = await js(`
      return [...document.querySelectorAll('.tab-group')].map(group => {
        const label = group.querySelector('[role=tablist]')?.getAttribute('aria-label');
        return [label, group.innerText.includes(label)];
      });
    `)
    assert.deepEqual(fileTabLists, [['First pane', false], ['Second pane', false]])
    const sideBySideHasTabsWithoutHeaders = await js(`
      const surfaces = [...document.querySelectorAll('.group-right .file-surface[role=tabpanel]:not([hidden])')];
      return surfaces.length === 2 && surfaces.every(surface => {
        const tab = document.getElementById(surface.getAttribute('aria-labelledby'));
        return tab?.matches('[role=tab][aria-selected=true]') && tab.getClientRects().length > 0 &&
          !surface.querySelector('.file-surface-header');
      });
    `)
    assert.equal(sideBySideHasTabsWithoutHeaders, true, 'Side-by-side panes should show their selected tabs without duplicate file headers')
    await screenshot('file-split-right.png')
    await dragBetweenPanes(
      '.tab-group[data-pane="first"] [role=tab][title$="Overview.md"]',
      '.file-surface[data-pane="second"]:not([hidden]) .cm-content',
    )
    await eventually(() => selectedTabInPane('Overview.md', 'second'), 'Dragging the tab did not activate it in the right pane')
    await eventually(() => sourceContains('unsaved-workspace-draft'), 'Dragging the tab lost its unsaved edit')

    await split('down')
    await screenshot('file-split-down.png')
    await dragBetweenPanes(
      '.file-surface[data-pane="second"]:not([hidden]) .file-surface-header',
      '.tab-group[data-pane="first"] [role=tablist]',
    )
    await eventually(() => selectedTabInPane('Overview.md', 'first'), 'Dragging the header did not activate its tab in the top pane')
    await eventually(() => sourceContains('unsaved-workspace-draft'), 'Dragging the header lost its unsaved edit')

    await openTabMenu('Options.json')
    await click('Move to other pane', '.tab-context button')
    await eventually(() => selectedTabInPane('Options.json', 'first'), 'The context menu did not move its tab to the top pane')
    await dragBetweenPanes(
      '.tab-group[data-pane="first"] [role=tab][title$="Overview.md"]',
      '.empty-surface[data-pane="second"] .welcome-content',
    )
    await eventually(() => selectedTabInPane('Overview.md', 'second'), 'Dropping into the empty bottom pane did not move the tab')
    await eventually(() => sourceContains('unsaved-workspace-draft'), 'Dropping into the empty pane lost the unsaved edit')
    assert.ok(await js('return !!document.querySelector(arguments[0])', '.tab-group[data-pane="second"] [role=tab][title$="Overview.md"] .dirty-mark'))
    assert.equal(await readFile(markdown, 'utf8'), initialMarkdown)
    console.log('Dragging a dirty tab and its pane header across both split layouts and into an empty pane passed')

    await click('Split files')
    await click('Merge panes', '.popover button')
    await eventually(() => js('return !document.querySelector(".group-separator")'), 'Merge did not restore a single file pane')
    assert.deepEqual((await tabs()).sort(), ['Notes.txt', 'Options.json', 'Overview.md'])
    await click('Close tab: Overview.md')
    await click('Cancel', 'dialog button')
    assert.ok((await tabs()).includes('Overview.md'))
    await click('Save document')
    await eventually(async () => (await readFile(markdown, 'utf8')).includes('unsaved-workspace-draft'), 'Moved Markdown tab did not save correctly')

    await selectTab('Options.json')
    await split('right')
    await selectTab('Overview.md', 'first')
    await openOverviewInOtherPane()
    await openOverviewInOtherPane()
    await expectSharedEdits(['unsaved-workspace-draft'], false)
    await selectTab('Overview.md', 'first')
    await insert(' shared-left-edit')
    await expectSharedEdits(['shared-left-edit'])
    await delay(550)
    await selectTab('Overview.md', 'second')
    await insert(' shared-right-edit')
    await expectSharedEdits(['shared-left-edit', 'shared-right-edit'])
    await selectTab('Overview.md', 'first')
    const historyKey = shiftKey => js(`
      const editor = document.querySelector(arguments[0]);
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent('keydown', {
        key: arguments[1] ? 'Z' : 'z', code: 'KeyZ', keyCode: 90, which: 90,
        metaKey: true, shiftKey: arguments[1], bubbles: true, cancelable: true,
      }));
    `, source, shiftKey)
    await historyKey(false)
    await eventually(async () => {
      const views = await fileViews('Overview.md')
      return views.length === 2 && views.every(view =>
        view.source?.includes('shared-left-edit') && !view.source.includes('shared-right-edit'))
    }, 'Undo in one pane did not undo the other pane’s edit in both views')
    await historyKey(true)
    await expectSharedEdits(['shared-left-edit', 'shared-right-edit'])
    await click('Save document')
    await eventually(async () => {
      const saved = await readFile(markdown, 'utf8')
      return saved.includes('shared-left-edit') && saved.includes('shared-right-edit')
    }, 'Saving one view did not write the shared buffer')
    await expectSharedEdits(['shared-left-edit', 'shared-right-edit'], false)

    await insert(' shared-unsaved-edit')
    await expectSharedEdits(['shared-unsaved-edit'])
    await click('Close tab: Overview.md', '.tab-group[data-pane="second"] button')
    await eventually(async () => {
      const views = await fileViews('Overview.md')
      return views.length === 1 && views[0].pane === 'first' && views[0].dirty &&
        views[0].source?.includes('shared-unsaved-edit')
    }, 'Closing one view discarded the unsaved shared session or did not close it')
    assert.equal(await js('return Boolean(document.querySelector("dialog[open]"))'), false)
    assert.ok(!(await readFile(markdown, 'utf8')).includes('shared-unsaved-edit'))

    await openOverviewInOtherPane()
    await expectSharedEdits(['shared-unsaved-edit'])
    await click('Split files')
    await click('Merge panes', '.popover button')
    await eventually(async () => (await fileViews('Overview.md')).length === 1 &&
      await sourceContains('shared-unsaved-edit'), 'Merging duplicated tabs lost the active editor or unsaved text')
    await click('Save document')
    await eventually(async () => (await readFile(markdown, 'utf8')).includes('shared-unsaved-edit'), 'Saving after closing and merging views lost the shared edit')
    await openOverviewInOtherPane()
    await writeFile(markdown, '# Shared reload from disk\n')
    await click('Reload from disk')
    await expectSharedEdits(['Shared reload from disk'], false)
    await click('Split files')
    await click('Merge panes', '.popover button')
    await eventually(async () => (await fileViews('Overview.md')).length === 1, 'Reloaded views did not merge back to one tab')
    console.log('Same file in both panes, shared undo, save, reload, close one view, and deduplicated merge passed')

    await selectTab('Notes.txt')
    cocoa('set frontmost of targetProcess to true\nkeystroke "w" using command down')
    await eventually(async () => !(await tabs()).includes('Notes.txt'), 'Native Command-W did not close the active tab')
    assert.deepEqual((await tabs()).sort(), ['Options.json', 'Overview.md'])
    console.log('Context menu move, merging, canceling close, and Command-W passed')

    await click('Toggle sidebar')
    await click('Open folder', '.sidebar button')
    await delay(625)
    chooseFolder()
    await eventually(() => js(`
      const names = [...document.querySelectorAll('.directory .tree-item')].map(node => node.getAttribute('title'));
      return ['Overview.md', 'Notes.txt', 'Options.json', '.workspace-env', 'Picture.png', 'Reference.pdf']
        .every(name => names.includes(name));
    `), 'Folder tree did not list text, non-text, and hidden files together')
    await click('.workspace-env', '.tree-item')
    await eventually(() => sourceContains('WORKSPACE_FIXTURE=enabled'), 'The extensionless text file did not open in the editor')
    console.log('Native folder picker, all-file listing, and opening a hidden extensionless UTF-8 file passed')

    await click('Settings')
    await click('Dark', '.settings-menu button')
    await eventually(() => js('return document.documentElement.dataset.theme === "dark"'), 'Dark appearance did not apply')
    await click('简体中文', '.settings-menu button')
    await eventually(() => js(`
      return document.documentElement.lang === 'zh-CN' &&
        [...document.querySelectorAll('button')].some(node => node.getAttribute('aria-label') === '多文件分屏');
    `), 'Chinese language did not change document controls')
    await eventually(async () => JSON.parse(await readFile(preferencesPath, 'utf8')).language === 'zh', 'Language was not persisted to local settings')
    await eventually(() => /文件/.test(cocoa('return name of every menu bar item of menu bar 1 of targetProcess')),
      'Native File menu did not switch to Chinese')
    await screenshot('settings-zh-dark.png')
    await click('设置')
    await titlebar()
    await stop()

    await launch([markdown])
    await eventually(() => js('return document.documentElement.lang === "zh-CN"'), 'Chinese was not restored after relaunch')
    assert.equal(await js('return document.documentElement.dataset.theme'), 'dark')
    await click('设置')
    await click('English', '.settings-menu button')
    await eventually(() => js('return document.documentElement.lang === "en"'), 'English could not be restored')
    await eventually(() => /File/.test(cocoa('return name of every menu bar item of menu bar 1 of targetProcess')),
      'Native File menu did not switch back to English')
    await eventually(async () => JSON.parse(await readFile(preferencesPath, 'utf8')).language === 'en', 'English choice was not persisted')
    console.log('Chinese and English web UI/native menus, appearance, and restart persistence passed')
  }
} catch (error) {
  if (session) {
    const state = await js('return document.body.innerText.slice(0, 750)').catch(reason => reason.message)
    console.error('Workspace test failure state:', state)
    await screenshot('failure.png').catch(() => {})
  }
  throw error
} finally {
  await stop()
  if (originalInput) execFileSync(selectInput, [originalInput])
  console.log(`Workspace verification artifacts: ${workspace}`)
}
