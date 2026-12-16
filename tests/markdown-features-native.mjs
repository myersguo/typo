// Run on macOS against the isolated native-test app bundle:
// node tests/markdown-features-native.mjs [path/to/typo.app]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const app = resolve(process.argv[2] ?? 'src-tauri/target/debug/bundle/macos/typo.app')
const textOutput = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
const bundleId = textOutput('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleIdentifier', join(app, 'Contents/Info.plist')])
assert.match(bundleId, /\.integration$/, 'Use the isolated native-test app bundle')

const workspace = await realpath(await mkdtemp(join(tmpdir(), 'typo-markdown-features-')))
const files = workspace
const state = join(workspace, 'state')
const config = join(state, 'config')
const markdown = join(files, 'Features.md')
const existing = join(files, 'Pending.txt')
const localGuide = join(files, 'Guide notes.md')
const siblingFolder = await realpath(await mkdtemp(join(tmpdir(), 'typo-link-scope-')))
const unrelated = join(siblingFolder, 'Outside scope.md')
const nested = join(files, 'Existing folder')
const childFolder = join(nested, 'Nested folder')
const rawExternal = 'https://example.invalid/typo-render-check'
await Promise.all([mkdir(config, { recursive: true }), mkdir(childFolder, { recursive: true })])
await Promise.all([
  writeFile(join(config, 'preferences.json'), JSON.stringify({ language: 'en', mode: 'edit', direction: 'right' })),
  writeFile(existing, 'Existing text and bytes.\r\n'),
  writeFile(localGuide, '# Local guide\n\n## Existing section\n\nA linked Markdown document.\n'),
  writeFile(unrelated, '# Out of scope\n'),
  writeFile(join(nested, 'Keep.txt'), 'Keep this file.\n'),
  writeFile(join(childFolder, 'Leaf.md'), '# A nested open document\n'),
  writeFile(markdown, [
    '# Rendering features', '',
    '[Read the local guide](Guide%20notes.md#existing-section)', '',
    `[Outside workspace](../${basename(siblingFolder)}/Outside%20scope.md)`, '',
    'Inline equation $E = mc^2$.', '',
    '$$', String.raw`\frac{a}{b} = c`, '$$', '',
    'Malformed equation $' + String.raw`\frac{missing-brace` + '$.', '',
    '```javascript', 'const answer = 42;', 'console.log(answer);', '```', '',
    '```rust', 'fn main() { println!("Rust says hello"); }', '```', '',
    '```typo-unknown-language', 'const plain = "<safe>";', '```', '',
    '```mermaid', 'flowchart LR', '  Start --> Rendered', '```', '',
    '```mermaid', 'sequenceDiagram', '  Alice->>Bob: UML exchange', '```', '',
    '```mermaid', 'not-a-diagram-invalid-mermaid-fixture', '```', '',
    `<img id="untrusted-raw-html" src="${rawExternal}">`, '',
  ].join('\n')),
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

async function eventually(check, message, timeout = 14000) {
  const end = performance.now() + timeout
  let detail
  while (performance.now() < end) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { detail = error.message }
    await delay(80)
  }
  throw new Error(message + (detail ? ` (${detail})` : ''))
}

function js(script, ...args) {
  return request(`/session/${session}/execute/sync`, { script, args })
}

async function launch() {
  execFileSync('/usr/bin/open', ['-n', '-a', app, '--env', `TAURI_WEBDRIVER_PORT=${port}`,
    '--env', `TYPO_TEST_STATE=${state}`, '--env', `TYPO_TEST_WORKSPACE=${files}`,
    '--stderr', join(workspace, 'stderr.log'), markdown])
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

async function rightClick(selector, title) {
  await eventually(() => js(`
    const target = [...document.querySelectorAll(arguments[0])].find(node =>
      node.getClientRects().length && (!arguments[1] || node.title === arguments[1]));
    if (!target) return false;
    const box = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: box.left + 14, clientY: box.top + 12,
    }));
    return true;
  `, selector, title), `Missing directory context target: ${title ?? selector}`)
}

async function menuAction(label) {
  await eventually(() => js(`
    const label = arguments[0].replace(/[…\\s]+$/, '').toLowerCase();
    const target = [...document.querySelectorAll('.tab-context button, [role=menu] button')].find(button =>
      button.getClientRects().length && !button.disabled && button.textContent.trim().replace(/[…\\s]+$/, '').toLowerCase() === label);
    if (!target) return false;
    target.click();
    return true;
  `, label), `Missing context menu action: ${label}`)
}

async function nameEntry(name, action) {
  await eventually(() => js(`
    const input = document.querySelector('dialog[open] input:not([type=hidden])');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, arguments[0]);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `, name), 'The new-entry form did not open')
  await click(action, 'dialog[open] button')
}

async function screenshot(name) {
  const bytes = await request(`/session/${session}/screenshot`)
  await writeFile(join(workspace, name), Buffer.from(bytes, 'base64'))
}

async function openFolder() {
  // The native-test build selects the isolated fixture in place of the system picker.
  await click('Toggle sidebar')
  await click('Open folder', '.sidebar button')
  await eventually(() => treeHas('Pending.txt'), 'Opening the fixture workspace did not populate the directory tree')
}

function treeHas(name) {
  return js('return [...document.querySelectorAll(".tree-item")].some(node => node.title === arguments[0])', name)
}

function tabPanel(name, path) {
  return js(`
    const tab = [...document.querySelectorAll('[role=tab]')].find(tab =>
      tab.textContent.trim() === arguments[0] && tab.title === arguments[1]);
    return tab?.getAttribute('aria-controls') ?? null;
  `, name, path)
}

async function draftFor(panelId) {
  const documentId = await js(`
    return document.getElementById(arguments[0])?.querySelector('[data-document-id]')?.dataset.documentId;
  `, panelId)
  assert.ok(documentId, 'The tab panel has no document session ID')
  return JSON.parse(await readFile(join(state, 'data', 'drafts', `${documentId}.json`), 'utf8'))
}

async function prependToEditor(panelId, text) {
  await eventually(() => js(`
    const panel = document.getElementById(arguments[0]);
    return panel?.classList.contains('is-focused') && !!panel.querySelector('.cm-content .cm-line');
  `, panelId), 'No active source editor for the expected tab')
  assert.equal(await js(`
    const editor = document.getElementById(arguments[0]).querySelector('.cm-content');
    editor.focus();
    const start = document.createRange();
    start.selectNodeContents(editor.querySelector('.cm-line'));
    start.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(start);
    return document.execCommand('insertText', false, arguments[1]);
  `, panelId, text), true, 'Could not enter unsaved text')
  await eventually(() => js(`
    return document.getElementById(arguments[0]).querySelector('.cm-content')?.textContent.includes(arguments[1]);
  `, panelId, text), 'Unsaved text did not appear in the source pane')
}

try {
  await launch()
  await eventually(() => js('return !!document.querySelector(".file-surface.is-focused .cm-content")'), 'Markdown document did not open')
  await openFolder()
  await rightClick('.workspace-name')
  await menuAction('New file')
  await nameEntry('Created.md', 'Create')
  await eventually(() => treeHas('Created.md'), 'Created Markdown is missing from the tree')
  await eventually(() => js(`
    return [...document.querySelectorAll('[role=tab][aria-selected=true]')].some(tab => tab.textContent.includes('Created.md'));
  `), 'Created Markdown did not open in the editor')
  const created = join(files, 'Created.md')
  assert.equal(await readFile(created, 'utf8'), '')
  await click('Edit', '.view-controls button')
  await eventually(() => js(`
    const editor = document.querySelector('.file-surface.is-focused .cm-content');
    if (!editor?.getClientRects().length) return false;
    editor.focus();
    return document.execCommand('insertText', false, arguments[0]);
  `, '# New file from directory'), 'Created Markdown could not be edited')
  await click('Save document')
  await eventually(async () => await readFile(created, 'utf8') === '# New file from directory', 'Created Markdown edit was not saved')

  const createdPanel = await tabPanel('Created.md', created)
  assert.ok(createdPanel, 'Created document does not have a tab')
  const openFileEdit = 'Unsaved prefix: '
  await prependToEditor(createdPanel, openFileEdit)
  await eventually(async () => (await draftFor(createdPanel)).snapshot.text.startsWith(openFileEdit), 'Open file draft was not persisted before rename')
  await js('window.renameEditor = document.getElementById(arguments[0]).querySelector(".cm-content")', createdPanel)

  const movedFile = join(files, 'Open-renamed.md')
  await rightClick('.tree-item', 'Created.md')
  await menuAction('Rename')
  await nameEntry('Open-renamed.md', 'Rename')
  await eventually(async () => await treeHas('Open-renamed.md') && await tabPanel('Open-renamed.md', movedFile) === createdPanel,
    'Renaming an open Markdown file did not update its existing tab')
  assert.equal(await js(`
    const editor = document.getElementById(arguments[0]).querySelector('.cm-content');
    return editor === window.renameEditor && editor.textContent.includes(arguments[1]);
  `, createdPanel, openFileEdit), true, 'Renaming remounted the editor or lost unsaved text')
  assert.equal(await readFile(movedFile, 'utf8'), '# New file from directory', 'Rename unexpectedly saved dirty edits')
  await assert.rejects(stat(created), { code: 'ENOENT' })
  await eventually(async () => {
    const draft = await draftFor(createdPanel)
    return draft.path.selected === movedFile && draft.snapshot.text.startsWith(openFileEdit)
  }, 'The previously persisted draft still points to the old file')
  await click('Save document')
  await eventually(async () => (await readFile(movedFile, 'utf8')) === `${openFileEdit}# New file from directory`, 'Save after open-file rename did not update the new file')
  await assert.rejects(stat(created), { code: 'ENOENT' })

  await rightClick('.tree-item', 'Existing folder')
  await menuAction('New folder')
  await nameEntry('Added', 'Create')
  await eventually(async () => (await stat(join(nested, 'Added'))).isDirectory(), 'New nested folder does not exist on disk')
  const expanded = await js("return [...document.querySelectorAll('.tree-item')].find(node => node.title === 'Existing folder')?.getAttribute('aria-expanded') === 'true'")
  if (!expanded) await click('Existing folder', '.tree-item')
  await eventually(() => treeHas('Added'), 'New nested folder is missing from the tree')

  await rightClick('.tree-item', 'Pending.txt')
  await menuAction('Rename')
  await nameEntry('Renamed.txt', 'Rename')
  await eventually(() => treeHas('Renamed.txt'), 'Renamed file is missing from the tree')
  assert.equal(await readFile(join(files, 'Renamed.txt'), 'utf8'), 'Existing text and bytes.\r\n')
  await assert.rejects(stat(existing), { code: 'ENOENT' })
  await click('Renamed.txt', '.tree-item')
  await eventually(() => js('return document.querySelector(".file-surface.is-focused .cm-content")?.textContent.includes("Existing text and bytes.")'), 'Renamed text did not open')

  await click('Keep.txt', '.tree-item')
  const textPanel = await eventually(() => tabPanel('Keep.txt', join(nested, 'Keep.txt')), 'Direct child did not open')
  const folderEdit = 'Unsaved folder edit: '
  await prependToEditor(textPanel, folderEdit)
  await eventually(async () => (await draftFor(textPanel)).snapshot.text.startsWith(folderEdit), 'Descendant draft was not persisted before rename')
  await click('Nested folder', '.tree-item')
  await click('Leaf.md', '.tree-item')
  const leafPanel = await eventually(() => tabPanel('Leaf.md', join(childFolder, 'Leaf.md')), 'Nested descendant did not open')

  const movedFolder = join(files, 'Moved folder')
  const movedText = join(movedFolder, 'Keep.txt')
  await rightClick('.tree-item', 'Existing folder')
  await menuAction('Rename')
  await nameEntry('Moved folder', 'Rename')
  await eventually(async () => await treeHas('Moved folder') &&
    await tabPanel('Keep.txt', movedText) === textPanel &&
    await tabPanel('Leaf.md', join(movedFolder, 'Nested folder', 'Leaf.md')) === leafPanel,
  'Renaming the parent folder did not relocate both open descendant tabs')
  await assert.rejects(stat(nested), { code: 'ENOENT' })
  assert.equal(await readFile(movedText, 'utf8'), 'Keep this file.\n')
  await eventually(async () => {
    const draft = await draftFor(textPanel)
    return draft.path.selected === movedText && draft.snapshot.text.startsWith(folderEdit)
  }, 'The descendant draft was not relocated with its parent folder')
  await click('Keep.txt', '[role=tab]')
  await eventually(() => js(`
    return document.querySelector('.file-surface.is-focused .cm-content')?.textContent.includes(arguments[0]);
  `, folderEdit), 'Dirty text was not retained after switching back to the relocated descendant')
  await click('Save document')
  await eventually(async () => (await readFile(movedText, 'utf8')) === `${folderEdit}Keep this file.\n`, 'Save after parent rename did not reach the relocated descendant')
  assert.equal(await readFile(join(movedFolder, 'Nested folder', 'Leaf.md'), 'utf8'), '# A nested open document\n')
  await assert.rejects(stat(nested), { code: 'ENOENT' })

  await screenshot('directory-actions.png')
  console.log('Directory creation, closed-file rename, dirty-file rename, and parent-folder rename preserved tabs, drafts, and save destinations')
  await click('Features.md', '[role=tab]')
  await click('Preview', '.view-controls button')
  await eventually(() => js('return document.querySelector(".markdown-body h1")?.textContent === "Rendering features"'), 'Markdown preview did not open')

  await eventually(() => js(`
    const code = [...document.querySelectorAll('.markdown-body pre code')];
    const js = code.find(node => node.textContent.includes('const answer'));
    const rust = code.find(node => node.textContent.includes('Rust says hello'));
    const unknown = code.find(node => node.textContent.includes('const plain'));
    const styledKeyword = js?.querySelector('.hljs-keyword');
    return !!styledKeyword && getComputedStyle(styledKeyword).color !== getComputedStyle(js).color &&
      !!rust?.querySelector('[class*="hljs-"]') &&
      unknown?.textContent.trim() === 'const plain = "<safe>";' && !unknown.querySelector('[class*="hljs-"]');
  `), 'JavaScript/Rust highlighting or unknown-language fallback is missing')
  await eventually(() => js(`
    const article = document.querySelector('.markdown-body');
    const inline = article.querySelector('.markdown-math-inline .katex');
    return !!inline && getComputedStyle(inline).fontFamily.includes('KaTeX') &&
      [...document.fonts].some(font => font.family.includes('KaTeX') && font.status === 'loaded') &&
      !!article.querySelector('.markdown-math-display .katex') &&
      article.querySelector('.katex-error')?.textContent.includes('missing-brace');
  `), 'Inline/display KaTeX or malformed math fallback is missing')
  assert.equal(await js(`
    const article = document.querySelector('.markdown-body');
    return article.textContent.includes('id="untrusted-raw-html"') &&
      !article.querySelector('#untrusted-raw-html') &&
      !performance.getEntriesByType('resource').some(resource => resource.name.startsWith(arguments[0]));
  `, rawExternal), true, 'Raw HTML must remain text and must not fetch its remote resource')

  for (const diagram of [0, 1, 2]) {
    await eventually(() => js(`
      const block = document.querySelectorAll('.markdown-body .markdown-mermaid')[arguments[0]];
      if (!block) return false;
      block.scrollIntoView({ block: 'center' });
      return true;
    `, diagram), `Mermaid block ${diagram + 1} was not present`)
    await eventually(() => js(`
      const block = document.querySelectorAll('.markdown-body .markdown-mermaid')[arguments[0]];
      if (!block) return false;
      if (arguments[0] === 2) {
        return (!!block.querySelector('.markdown-mermaid-error') || block.classList.contains('markdown-mermaid-error')) &&
          block.textContent.includes('not-a-diagram-invalid-mermaid-fixture');
      }
      const image = block.querySelector('img');
      return !!image?.src.startsWith('blob:') && image.complete && image.naturalWidth > 0;
    `, diagram), `Mermaid block ${diagram + 1} did not render or fall back as expected`, 22000)
    if (diagram === 1) await screenshot('markdown-mermaid.png')
  }
  await js("document.querySelector('.markdown-body h1')?.scrollIntoView()")
  await screenshot('markdown-features.png')
  console.log('Fenced JavaScript/Rust, plain unknown code, Mermaid flowchart/sequence, KaTeX inline/display, and inert HTML passed')

  await click('Outside workspace', '.markdown-body a')
  await eventually(() => js('return !!document.querySelector("[role=alert]")'), 'An out-of-workspace link did not produce an access error')
  assert.equal(await tabPanel('Outside scope.md', unrelated), null)
  await click('Read the local guide', '.markdown-body a')
  const guidePanel = await eventually(() => tabPanel('Guide notes.md', localGuide), 'The relative link did not open a local tab')
  await click('Edit', '.view-controls button')
  await prependToEditor(guidePanel, 'Pending quit fixture: ')
  await eventually(async () => (await draftFor(guidePanel)).snapshot.text.startsWith('Pending quit fixture:'), 'No recovery draft before quit test')
  // Ensure both the settings directory and the WebView remain usable while the preferences file cannot be replaced.
  const preferencesFile = join(config, 'preferences.json')
  await unlink(preferencesFile)
  await mkdir(preferencesFile)
  execFileSync('/usr/bin/osascript', ['-e', `tell application "System Events"
    set frontmost of (first process whose unix id is ${pid}) to true
    keystroke "q" using command down
  end tell`])
  await click('Discard all', 'dialog button')
  await eventually(async () => {
    try { return !await fetch(origin + '/status', { signal: AbortSignal.timeout(750) }).then(response => response.ok) }
    catch { return true }
  }, 'The app did not exit when preference persistence failed')
  assert.equal((await readFile(localGuide, 'utf8')).includes('Pending quit fixture'), false, 'Discard unexpectedly saved the dirty text')
  console.log('Authorized relative link, denied outside-workspace link and quit with preference I/O failure passed')


} catch (error) {
  if (session) {
    console.error('Markdown features test failure state:', await js('return document.body.innerText.slice(0, 1300)').catch(reason => reason.message))
    await screenshot('failure.png').catch(() => {})
  }
  throw error
} finally {
  await stop()
  console.log(`Markdown features verification artifacts: ${workspace}`)
}
