// Run on macOS against an isolated integration app bundle.
// node tests/autosave-native.mjs [path/to/typo.app]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const app = resolve(process.argv[2] ?? 'src-tauri/target/debug/bundle/macos/typo.app')
const textOutput = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
const bundleId = textOutput('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleIdentifier', join(app, 'Contents/Info.plist')])
assert.match(bundleId, /\.integration$/, 'Use the isolated native-test app bundle')
const executable = await realpath(join(app, 'Contents/MacOS/typo'))

const fixture = await mkdtemp(join(tmpdir(), 'typo-autosave-'))
const state = join(fixture, 'state')
const preferences = join(state, 'config', 'preferences.json')
const drafts = join(state, 'data', 'drafts')
const notes = join(fixture, 'Notes.md')
const first = join(fixture, 'First.md')
const second = join(fixture, 'Second.md')
const initialNotes = '# Notes\n'
const initialFirst = '# First\n'
const initialSecond = '# Second\n'
await mkdir(join(state, 'config'), { recursive: true })
await Promise.all([
  writeFile(preferences, JSON.stringify({ language: 'en', mode: 'edit' })),
  writeFile(notes, initialNotes),
  writeFile(first, initialFirst),
  writeFile(second, initialSecond),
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
    signal: AbortSignal.timeout(5000),
  })
  const { value: result } = await response.json()
  if (!response.ok || result?.error) throw new Error(JSON.stringify(result))
  return result
}

async function eventually(check, message, timeout = 12000) {
  const end = performance.now() + timeout
  let detail
  while (performance.now() < end) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) { detail = error.message }
    await delay(60)
  }
  throw new Error(message + (detail ? ` (${detail})` : ''))
}

function js(script, ...args) {
  return request(`/session/${session}/execute/sync`, { script, args })
}

async function launch(...documents) {
  execFileSync('/usr/bin/open', ['-n', '-a', app, '--env', `TAURI_WEBDRIVER_PORT=${port}`,
    '--env', `TYPO_TEST_STATE=${state}`, '--stderr', join(fixture, 'stderr.log'), ...documents])
  await eventually(() => request('/status'), 'Native WebDriver did not start', 22000)
  const listenerPid = Number(textOutput('/usr/sbin/lsof', ['-ti', `TCP:${port}`, '-sTCP:LISTEN']))
  assert.ok(Number.isSafeInteger(listenerPid) && listenerPid > 0)
  assert.equal(await realpath(textOutput('/bin/ps', ['-p', String(listenerPid), '-o', 'comm='])), executable)
  pid = listenerPid
  session = (await request('/session', { capabilities: { alwaysMatch: {} } })).sessionId
  assert.ok(session)
}

async function stop(signal = 'SIGTERM') {
  if (session) await request(`/session/${session}`, undefined, 'DELETE').catch(() => {})
  session = undefined
  if (!pid) return
  try { process.kill(pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
  pid = undefined
  await eventually(async () => {
    try { await request('/status'); return false } catch { return true }
  }, 'The isolated test instance did not stop')
}

const source = '.file-surface.is-focused:not([hidden]) .cm-content'

function sourceContains(text) {
  return js('return document.querySelector(arguments[0])?.textContent.includes(arguments[1])', source, text)
}

async function click(label, selector = 'button') {
  await eventually(() => js(`
    const target = [...document.querySelectorAll(arguments[0])].find(element =>
      element.getClientRects().length && !element.disabled &&
      [element.getAttribute('aria-label'), element.textContent.trim()].includes(arguments[1]));
    if (!target) return false;
    target.click();
    return true;
  `, selector, label), `Missing control: ${label}`)
}

function selectedMode(label) {
  return js(`
    return [...document.querySelectorAll('.settings-menu button')].some(button =>
      button.textContent.trim() === arguments[0] &&
      (button.getAttribute('aria-pressed') === 'true' || button.getAttribute('aria-checked') === 'true'));
  `, label)
}

async function chooseMode(label, value) {
  await click('Settings')
  await click(label, '.settings-menu button')
  if (await js('return Boolean(document.querySelector(".settings-menu"))')) {
    await eventually(() => selectedMode(label), `Settings did not select ${label}`)
    await click('Settings')
  }
  await eventually(async () => JSON.parse(await readFile(preferences, 'utf8')).autoSave === value,
    `Auto Save mode ${value} did not persist`)
}

async function insert(text) {
  assert.equal(await js(`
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
  `, source, text), true, 'Could not edit the focused document')
  await eventually(() => sourceContains(text), 'The editor did not retain the change')
}

async function hasDraft(name, marker) {
  for (const entry of await readdir(drafts)) {
    if (!entry.endsWith('.json')) continue
    const draft = JSON.parse(await readFile(join(drafts, entry), 'utf8'))
    if (draft.name === name && draft.snapshot.text.includes(marker)) return true
  }
  return false
}

function read(path) {
  return readFile(path, 'utf8')
}

function waitForWrite(path, marker, message) {
  return eventually(async () => (await read(path)).includes(marker), message)
}

async function leaveEditor() {
  assert.equal(await js(`
    const editor = document.querySelector(arguments[0]);
    if (editor !== document.activeElement) return false;
    const settings = document.querySelector('.settings-trigger');
    settings.focus();
    return document.activeElement === settings;
  `, source), true, 'Could not move focus from the editor to Settings')
}

try {
  await launch(notes)
  await eventually(() => sourceContains('# Notes'), 'Notes did not open')
  await click('Settings')
  await eventually(() => selectedMode('Off'), 'Existing settings should default to Auto Save Off')
  await click('Settings')
  await insert('recoverable draft')
  await eventually(() => hasDraft('Notes.md', 'recoverable draft'), 'An unsaved edit did not produce a recovery draft')
  assert.equal(await read(notes), initialNotes, 'Default Off unexpectedly wrote the original file')
  await stop('SIGKILL')

  await launch()
  await click('Recover drafts')
  await click('Notes.md', '.status-left .popover button')
  await eventually(() => sourceContains('recoverable draft'), 'The draft did not restore after a crash')
  assert.equal(await read(notes), initialNotes, 'Draft recovery unexpectedly wrote the original file')
  await click('Save document')
  await waitForWrite(notes, 'recoverable draft', 'The restored draft did not save explicitly')
  console.log('Default Off, separate draft persistence, crash recovery and explicit save passed')

  await chooseMode('After delay (1 second)', 'afterDelay')
  const beforeDelay = await read(notes)
  await insert(' first delayed edit')
  assert.equal(await read(notes), beforeDelay, 'Delay mode saved before the delay elapsed')
  await delay(650)
  await insert(' second delayed edit')
  await delay(550)
  assert.equal(await read(notes), beforeDelay, 'A second edit did not restart the Auto Save delay')
  await waitForWrite(notes, ' second delayed edit', 'Delay mode did not write the most recent edit')
  assert.match(await read(notes), /first delayed edit/)

  const beforeOff = await read(notes)
  await insert(' edit pending when disabled')
  await eventually(() => js('return !!document.querySelector(".status-dot.pending")'), 'The pending edit was not marked dirty')
  await chooseMode('Off', 'off')
  await eventually(() => hasDraft('Notes.md', ' edit pending when disabled'), 'Disabling Auto Save canceled draft recovery')
  assert.equal(await read(notes), beforeOff, 'A pending Auto Save wrote after switching Off')
  await click('Save document')
  await waitForWrite(notes, ' edit pending when disabled', 'Manual save after disabling Auto Save failed')

  await chooseMode('After delay (1 second)', 'afterDelay')
  const beforeCancel = await read(notes)
  await insert(' edit before canceled close')
  await click('Close tab: Notes.md')
  await eventually(() => js('return document.querySelector("dialog[open]")?.textContent.includes("Close this tab?")'),
    'The close prompt did not open before Auto Save')
  await delay(1200)
  assert.equal(await read(notes), beforeCancel, 'Auto Save wrote while the close prompt was open')
  await click('Cancel', 'dialog[open] button')
  await eventually(() => js('return !document.querySelector("dialog[open]")'), 'The close prompt did not dismiss')
  await waitForWrite(notes, ' edit before canceled close', 'Delayed Auto Save did not resume after canceling close')
  console.log('Delay, restarting the delay, disabling pending Auto Save, and resuming after canceled close passed')

  await chooseMode('On editor focus change', 'onFocusChange')
  const beforeEditorBlur = await read(notes)
  await insert(' editor focus edit')
  await delay(1100)
  assert.equal(await read(notes), beforeEditorBlur, 'Editor focus mode unexpectedly saved without leaving the editor')
  await leaveEditor()
  await waitForWrite(notes, ' editor focus edit', 'Leaving the editor did not save the document')
  console.log('Editor focus mode passed')

  await chooseMode('After delay (1 second)', 'afterDelay')
  await click('New tab')
  await eventually(() => js('return document.querySelector(".document-title")?.textContent === "Untitled.md"'), 'Untitled tab did not open')
  await insert('untitled recovery text')
  await eventually(() => hasDraft('Untitled.md', 'untitled recovery text'), 'Untitled edits did not remain in draft recovery')
  assert.match(await js('return document.querySelector(".status-left").textContent'), /Unsaved changes/)
  assert.deepEqual((await readdir(fixture)).filter(name => name.endsWith('.md')).sort(), ['First.md', 'Notes.md', 'Second.md'])

  await click('Notes.md', '[role=tab]')
  await eventually(() => sourceContains(' editor focus edit'), 'Notes did not regain focus')
  await insert(' conflicted edit')
  const outside = 'External update that must not be overwritten\n'
  await writeFile(notes, outside)
  await eventually(() => hasDraft('Notes.md', ' conflicted edit'), 'A conflicting edit did not retain its draft')
  assert.equal(await read(notes), outside, 'Auto Save overwrote an external edit')
  assert.equal(await sourceContains(' conflicted edit'), true)
  console.log('Untitled drafts and external-change conflict protection passed')

  await chooseMode('On window focus change', 'onWindowChange')
  await stop()
  await launch(first, second)
  await eventually(() => js('return [...document.querySelectorAll("[role=tab]")].length === 2'), 'Both window-focus test documents did not open')
  await click('Settings')
  await eventually(() => selectedMode('On window focus change'), 'Window focus mode did not restore after restarting')
  await click('Settings')
  await click('First.md', '[role=tab]')
  await eventually(() => sourceContains('# First'), 'First did not gain editor focus')
  await insert(' first window focus edit')
  await click('Second.md', '[role=tab]')
  await eventually(() => sourceContains('# Second'), 'Second did not gain editor focus')
  await insert(' second window focus edit')
  await leaveEditor()
  await delay(1100)
  assert.equal(await read(first), initialFirst, 'Window focus mode saved when only changing the active editor')
  assert.equal(await read(second), initialSecond, 'Window focus mode saved when only leaving the editor')
  if (process.env.TYPO_SYNTHETIC_WINDOW_BLUR === '1') {
    await js(`
      return window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'tauri://blur', payload: null });
    `)
  } else {
    await eventually(() => js('return document.hasFocus()'), 'The isolated Typo window did not gain native focus')
    await request(`/session/${session}/window/minimize`, {})
  }
  await waitForWrite(first, ' first window focus edit', 'Window blur did not save the background tab')
  await waitForWrite(second, ' second window focus edit', 'Window blur did not save the current tab')
  console.log(`Window focus mode and persistence passed (${process.env.TYPO_SYNTHETIC_WINDOW_BLUR === '1' ? 'injected Tauri event' : 'native minimize'})`)
} finally {
  await stop()
  console.log(`Auto Save verification fixtures: ${fixture}`)
}
