import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const app = resolve(process.argv[2] ?? 'src-tauri/target/debug/bundle/macos/typo.app')
const bundleId = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleIdentifier', join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim()
assert.match(bundleId, /\.integration$/, 'Use the isolated integration app bundle')
const work = await mkdtemp(join(tmpdir(), 'typo-native-'))
const doc = join(work, 'Markdown 验收.md')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64')
await mkdir(join(work, 'assets'))
await writeFile(join(work, 'assets', '本地 图.png'), png)
const initial = Buffer.from('\uFEFF# 验收 Markdown 😀\r\n\r\n' +
  'Before **bold phrase** and `inline code`.\n\n' +
  '![Local diagram](assets/%E6%9C%AC%E5%9C%B0%20%E5%9B%BE.png)\n\n' +
  '![Remote diagram](https://example.invalid/diagram.png)\n\n' +
  '- [x] Finished\n  - Nested\n\n' +
  '| Name | Value |\n| --- | --- |\n| One | Two |\n\n' +
  '<script>unsafe</script>\n\n' +
  Array.from({ length: 100 }, (_, index) => `## Section ${index}\n\nWriting 中文 and a paragraph long enough to wrap on narrower windows.\n\n`).join('') +
  '## Last section\n\nLast line')
await writeFile(doc, initial)
await writeFile(join(work, 'Second.md'), '# Second document')
const images = join(work, 'second picture.png')
const selectInput = join(work, 'select-input')
execFileSync('/usr/bin/swiftc', [new URL('./select-input.swift', import.meta.url).pathname, '-o', selectInput])
const originalInput = execFileSync(selectInput, { encoding: 'utf8' }).trim()
const inputSources = execFileSync(selectInput, ['--list'], { encoding: 'utf8' }).trim().split('\n')
const pinyin = inputSources.find(source => /com\.apple\.inputmethod\.SCIM\./.test(source))
  ?? inputSources.find(source => source === 'com.tencent.inputmethod.wetype.pinyin')
function select(id) { execFileSync(selectInput, [id]) }
select('com.apple.keylayout.ABC')
await writeFile(images, png)

function freePort() {
  return new Promise((resolvePort, reject) => {
    const socket = createServer()
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', () => {
      const port = socket.address().port
      socket.close(error => error ? reject(error) : resolvePort(port))
    })
  })
}

const port = await freePort()
const origin = `http://127.0.0.1:${port}`
let session
let ownedPid
let started = false

async function request(path, value, method = value === undefined ? 'GET' : 'POST') {
  const response = await fetch(origin + path, {
    method,
    ...(value === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }),
    signal: AbortSignal.timeout(5000),
  })
  const body = await response.json()
  if (!response.ok || body.value?.error) throw Error(JSON.stringify(body.value))
  return body.value
}

async function eventually(check, message, timeout = 12000) {
  const end = Date.now() + timeout
  let detail
  while (Date.now() < end) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { detail = error.message }
    await delay(90)
  }
  throw new Error(message + (detail ? ` (${detail})` : ''))
}

function js(script, ...args) {
  return request(`/session/${session}/execute/sync`, { script, args })
}

function launch(file) {
  execFileSync('/usr/bin/open', ['-n', '-a', app, '--env', `TAURI_WEBDRIVER_PORT=${port}`, '--env', `TYPO_TEST_STATE=${join(work, 'state')}`, '--stderr', join(work, 'app-stderr.log'), ...(file ? [file] : [])])
  started = true
}

async function connect() {
  await eventually(() => request('/status'), 'Native WebDriver did not start', 22000)
  ownedPid = Number(execFileSync('/usr/sbin/lsof', ['-ti', `TCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim())
  assert.ok(Number.isInteger(ownedPid) && ownedPid > 0)
  const created = await request('/session', { capabilities: { alwaysMatch: {} } })
  session = created.sessionId
  assert.ok(session)
}

async function button(name, root = 'document') {
  await eventually(() => js(`const e = [...${root}.querySelectorAll('button')].find(b => b.getClientRects().length && !b.disabled &&
    (b.getAttribute('aria-label') === arguments[0] || b.textContent.trim() === arguments[0]));
    if (!e) return false; e.click(); return true;`, name), `Missing button ${name}`)
}
async function mode(name) {
  await button(name)
  await eventually(() => js('return document.querySelector(".panes")?.classList.contains(arguments[0])', `mode-${name.toLowerCase()}`), `Mode ${name} did not switch`)
}
async function layout(name) {
  await button('Preview layout')
  await button(name)
  await expectLayout(name)
}
async function expectLayout(name) {
  await eventually(() => js(`
    const panes = document.querySelector('.panes.mode-split');
    const edit = panes?.querySelector('.source-pane')?.getBoundingClientRect();
    const preview = panes?.querySelector('.render-pane')?.getBoundingClientRect();
    if (!edit?.width || !edit.height || !preview?.width || !preview.height) return false;
    if (arguments[0] === 'Edit on top' || arguments[0] === 'Edit on bottom') {
      if (Math.abs(edit.left - preview.left) >= 3) return false;
      return arguments[0] === 'Edit on top' ? edit.bottom <= preview.top : preview.bottom <= edit.top;
    }
    if (Math.abs(edit.top - preview.top) >= 3) return false;
    return arguments[0] === 'Edit on left' ? edit.right <= preview.left : preview.right <= edit.left;
  `, name), `Layout ${name} did not arrange the editor and preview correctly`)
  assert.equal(await js(`
    const splitter = document.querySelector('.panes.mode-split .splitter');
    const rect = splitter.getBoundingClientRect();
    const vertical = splitter.getAttribute('aria-orientation') === 'vertical';
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return Math.abs((vertical ? rect.width : rect.height) - 1) < 0.1 &&
      [-2.5, 2.5].every(offset =>
        document.elementFromPoint(x + (vertical ? offset : 0), y + (vertical ? 0 : offset)) === splitter);
  `), true, `Layout ${name} did not keep a thin divider with a wider drag target`)
}

function editorExtent(axis) {
  return js('return document.querySelector(".panes.mode-split .source-pane").getBoundingClientRect()[arguments[0]]', axis)
}

function dividerValue() {
  return js('return document.querySelector(".panes.mode-split .splitter").getAttribute("aria-valuenow")')
}

function moveSplitDivider(key) {
  return js(`
    const divider = document.querySelector('.panes.mode-split [role=separator]');
    divider.focus();
    divider.dispatchEvent(new KeyboardEvent('keydown', { key: arguments[0], bubbles: true, cancelable: true }));
  `, key)
}

function insert(text) {
  return js(`const node = document.querySelector('.cm-content'); node.focus();
    return document.execCommand('insertText', false, arguments[0]);`, text)
}

async function checkNativeCaret() {
  const positions = await js(`
    const editor = document.querySelector('.cm-content')
    editor.focus()
    const selection = getSelection()
    const position = () => {
      const prefix = document.createRange()
      prefix.setStart(editor, 0)
      prefix.setEnd(selection.focusNode, selection.focusOffset)
      return prefix.toString().length
    }
    const press = (key, modifiers = {}) => {
      editor.dispatchEvent(new KeyboardEvent('keydown', {key, ...modifiers, bubbles: true, cancelable: true}))
    }
    // Start at the document beginning so the first character is ASCII.
    press('ArrowUp', {metaKey: true})
    const start = position()
    press('ArrowRight')
    const right = position()
    press('ArrowLeft')
    const left = position()
    press('ArrowRight', {shiftKey: true})
    const selected = selection.toString()
    press('ArrowLeft')
    press('ArrowDown')
    const movedDown = position() > start
    press('ArrowUp')
    const up = position()
    const color = getComputedStyle(editor).caretColor
    return {
      start, right, left, selected, movedDown, up,
      visible: color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)',
      overlay: !!editor.closest('.cm-editor').querySelector('.cm-cursorLayer'),
    }
  `)
  assert.deepEqual(positions, {
    start: 0, right: 1, left: 0, selected: '#', movedDown: true, up: 0, visible: true, overlay: false,
  })
}

function cocoa(keys) {
  execFileSync('/usr/bin/osascript', ['-e', `tell application "System Events"
    set frontmost of (first process whose unix id is ${ownedPid}) to true
    ${keys}
  end tell`])
}

async function position(file) {
  const go = 'key code 5 using {command down, shift down}'
  cocoa(`${go}
    delay 0.35
    keystroke ${JSON.stringify(file)}
    delay 0.35
    key code 36
    delay 0.55
    key code 36
    delay 0.55
    if (count of sheets of window 1 of (first process whose unix id is ${ownedPid})) > 0 then key code 36`)
}

async function capture(filename) {
  const screenshot = await request(`/session/${session}/screenshot`)
  await writeFile(join(work, filename), Buffer.from(screenshot, 'base64'))
}

try {
  select('com.apple.keylayout.ABC')
  const startedAt = performance.now()
  launch(doc)
  await connect()
  await eventually(() => js('return document.querySelector(".cm-content")?.textContent.includes("验收 Markdown")'), 'Finder cold-start open failed')
  console.log(`Finder cold-start ready upper bound: ${Math.round(performance.now() - startedAt)} ms (debug, includes driver polling)`)
  await eventually(() => js('return document.querySelector(".markdown-body h1")?.textContent.includes("验收 Markdown")'), 'Preview did not render GFM fixture')
  const controls = await js(`
    const body = document.querySelector('.markdown-body')
    return [!!body.querySelector('table'), body.querySelector('input[type=checkbox]')?.disabled,
      body.textContent.includes('<script>unsafe</script>'), !body.querySelector('script'),
      !performance.getEntriesByType('resource').some(entry => entry.name.includes('example.invalid'))]
  `)
  assert.deepEqual(controls, [true, true, true, true, true])
  await eventually(() => js('return document.querySelector(\'img[alt="Local diagram"]\')?.naturalWidth === 1'), 'Local image failed')
  await button('Save document')
  assert.deepEqual(await readFile(doc), initial)

  await layout('Edit on top')
  await mode('Edit')
  await checkNativeCaret()
  await insert('Typed 中文 😀 ')
  await mode('Split')
  await expectLayout('Edit on top')
  const originalHeight = await editorExtent('height')
  await moveSplitDivider('ArrowDown')
  const tallerEditor = await eventually(async () => {
    const height = await editorExtent('height')
    return height > originalHeight + 3 ? height : false
  }, 'Moving the divider down did not grow the editor on top')
  const verticalEditorShare = await dividerValue()
  await js('window.splitEditor = document.querySelector(".cm-content")')
  await layout('Edit on bottom')
  assert.ok(Math.abs(await editorExtent('height') - tallerEditor) < 3, 'Swapping rows resized the editor')
  assert.equal(await dividerValue(), verticalEditorShare, 'Swapping rows changed the announced editor share')
  assert.equal(await js(`
    const editor = document.querySelector('.cm-content');
    return editor === window.splitEditor && editor.textContent.includes('Typed 中文 😀');
  `), true, 'Swapping rows lost the editor instance or unsaved content')
  await capture('split-edit-bottom.png')
  await moveSplitDivider('ArrowDown')
  await eventually(async () => await editorExtent('height') < tallerEditor - 3, 'Moving the divider down did not shrink the editor on the bottom')
  await mode('Preview')
  await eventually(() => js('return document.querySelector(".markdown-body")?.textContent.includes("Typed 中文 😀")'), 'Latest edit not in preview')
  await button('Find')
  await js(`const q=document.querySelector('[aria-label="Find in preview"]');
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    setter.call(q,'bold phrase');q.dispatchEvent(new Event('input',{bubbles:true}));
    q.dispatchEvent(new Event('change',{bubbles:true}));`)
  await button('Next')
  await eventually(() => js('return /1 of 1/.test(document.querySelector(".preview-find").textContent)'), 'Preview find did not match')
  await button('Close find')
  await layout('Edit on left')
  const originalWidth = await editorExtent('width')
  await moveSplitDivider('ArrowRight')
  const widerEditor = await eventually(async () => {
    const width = await editorExtent('width')
    return width > originalWidth + 3 ? width : false
  }, 'Moving the divider right did not grow the editor on the left')
  const editorShare = await dividerValue()
  await js('window.splitEditor = document.querySelector(".cm-content")')
  await layout('Edit on right')
  assert.ok(Math.abs(await editorExtent('width') - widerEditor) < 3, 'Swapping sides resized the editor')
  assert.equal(await dividerValue(), editorShare, 'Swapping sides changed the announced editor share')
  await capture('split-edit-right.png')
  await moveSplitDivider('ArrowRight')
  await eventually(async () => await editorExtent('width') < widerEditor - 3, 'Moving the divider right did not shrink the editor on the right')
  await mode('Edit')
  await mode('Split')
  assert.equal(await js(`
    const editor = document.querySelector('.cm-content');
    const edit = document.querySelector('.source-pane').getBoundingClientRect();
    const preview = document.querySelector('.render-pane').getBoundingClientRect();
    return editor === window.splitEditor && editor.textContent.includes('Typed 中文 😀') &&
      preview.width > 0 && preview.right <= edit.left;
  `), true, 'Switching views lost the right-side preference, editor instance, or unsaved content')
  assert.deepEqual(await readFile(doc), initial)
  await layout('Edit on left')
  await button('Save document')
  await eventually(async () => (await readFile(doc)).includes(Buffer.from('Typed 中文 😀')), 'Save after view switch failed')
  const changed = await readFile(doc)
  assert.equal(changed.subarray(0, 3).toString('hex'), 'efbbbf')
  assert.equal(changed.toString().includes('\r\n\r\n'), true)
  console.log('Editor, preview, horizontal and vertical swaps, resize, local assets and mixed-EOL save passed')

  if (pinyin && !process.env.TYPO_SKIP_IME_STEPS) {
    await js(`window.typoComposition = [];
      const element = document.querySelector('.cm-content');
      for (const type of ['compositionstart', 'compositionend']) {
        element.addEventListener(type, event => window.typoComposition.push([event.type, event.data]));
      }
      element.focus();`)
    try {
      select(pinyin)
      cocoa(`key code 45
        key code 34
        key code 4
        key code 0
        key code 31
        delay 0.35
        key code 49`)
      await eventually(() => js('return window.typoComposition?.some(event => event[0] === "compositionend" && event[1]?.includes("你好"))'),
        'System Pinyin did not commit the expected two characters', 5000)
      assert.ok(await js('return window.typoComposition.some(event => event[0] === "compositionstart")'))
    } finally {
      select('com.apple.keylayout.ABC')
    }
    cocoa('keystroke "z" using command down')
    await eventually(() => js('return !document.querySelector(".cm-content").textContent.includes("你好")'), 'Undo did not remove the committed Pinyin text')
    console.log(`Real macOS Pinyin composition, candidate commit and one Undo passed (${pinyin})`)
  } else {
    console.log('Pinyin test skipped by configuration or no supported source is enabled.')
  }

  await js(`const s=document.querySelector('.cm-scroller');
    s.dispatchEvent(new WheelEvent('wheel',{bubbles:true}));s.scrollTop=s.scrollHeight*0.58;`)
  await eventually(() => js('return document.querySelector(".preview-scroll")?.scrollTop > 500'), 'Source-to-preview scrolling failed')
  await js(`const target=document.querySelector('.preview-scroll'); target.dispatchEvent(new WheelEvent('wheel',{bubbles:true})); target.scrollTop=target.scrollHeight*0.18;`)
  await eventually(() => js('const s=document.querySelector(".cm-scroller"); return s.scrollTop > 0 && s.scrollTop < s.scrollHeight*0.42'), 'Preview-to-source scrolling failed')
  await button('Scroll linked')
  const before = await js('return document.querySelector(".preview-scroll").scrollTop')
  await js(`const source = document.querySelector('.cm-scroller')
    source.dispatchEvent(new WheelEvent('wheel',{bubbles:true})); source.scrollTop=0;`)
  await delay(300)
  assert.ok(Math.abs((await js('return document.querySelector(".preview-scroll").scrollTop')) - before) < 5)
  await button('Scroll independent')
  await eventually(() => js('return document.querySelector(".preview-scroll").scrollTop < 10'), 'Re-linking must realign both views to the active source')
  console.log('Bidirectional semantic scrolling and independent scrolling passed')

  await button('Settings')
  await button('Dark')
  assert.equal(await js('return document.documentElement.dataset.theme'), 'dark')
  await capture('split-dark.png')
  if (!await js('return !!document.querySelector(".settings-menu")')) await button('Settings')
  await button('Light')
  await capture('split-light.png')
  await request(`/session/${session}/window/rect`, { width: 640, height: 700 })
  await layout('Edit on bottom')
  await eventually(() => js(`
    const root=document.querySelector('.panes'), preview=document.querySelector('.preview-scroll')
    return innerWidth<=655 && root.scrollWidth<=root.clientWidth && preview.clientHeight>=150
  `), 'The stacked viewport did not fit a narrow window')
  await capture('stacked-narrow.png')
  await request(`/session/${session}/window/rect`, { width: 1216, height: 800 })
  await layout('Edit on left')

  const exerciseChoosers = !process.env.TYPO_SKIP_CHOOSER_STEPS
  if (exerciseChoosers) {
    await button('Toggle sidebar')
    await button('Open folder')
    await delay(600)
    await position(work)
    await eventually(() => js('return document.querySelector(".directory")?.textContent.includes("Second.md")'), 'Workspace or file tree did not open')
    await writeFile(join(work, 'New from Finder.md'), '# Added outside')
    await eventually(() => js('return document.querySelector(".directory")?.textContent.includes("New from Finder.md")'), 'Workspace changes did not refresh the tree')
    await button('Outline')
    await eventually(() => js('return document.querySelector(".outline-list")?.textContent.includes("Last section")'), 'Outline was not generated')
    await button('Last section')
    await eventually(() => js('return document.querySelector(".preview-scroll")?.scrollTop > 800'), 'Outline selection did not navigate')
    console.log('Native workspace chooser, live file tree and outline navigation passed')
  }

  await insert('local draft ')
  const moved = join(work, 'replaced.md')
  await writeFile(moved, '# Outside edit\n')
  await rename(moved, doc)
  await eventually(() => js('return document.querySelector(".notice")?.textContent.includes("changed on disk")'), 'Atomic external change was not detected')
  await button('Save document')
  await delay(350)
  assert.equal(await readFile(doc, 'utf8'), '# Outside edit\n')
  assert.equal(await js('return document.querySelector(".cm-content")?.textContent.includes("local draft")'), true)
  await button('Reload from disk')
  await button('Reload from disk', 'document.querySelector("dialog")')
  await eventually(() => js('return document.querySelector(".cm-content")?.textContent.includes("Outside edit")'), 'Confirmed reload failed')
  console.log('Real external replacement, conflict protection and confirmed reload passed')

  if (exerciseChoosers) {
    await button('Insert local image')
    await position(images)
  } else {
    await js(`const buffer=Uint8Array.from(arguments[0]);const data=new DataTransfer();
      data.items.add(new File([buffer],'test.png',{type:'image/png'}));
      document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));`, [...png])
  }
  await eventually(() => js('return document.querySelector(".cm-content")?.textContent.includes("assets/")'), 'Native image import failed')
  await button('Save document')
  await eventually(async () => (await readFile(doc, 'utf8')).includes('assets/'), 'Native image import was not saved')
  await eventually(() => js('const image=document.querySelector(\'img[alt="Image"]\');return image?.naturalWidth===1'), 'Imported image did not render')
  console.log(`Native image ${exerciseChoosers ? 'chooser' : 'paste'}, local copy and relative preview passed`)

  await layout('Edit on right')
  await insert('restorable text ')
  await delay(2400)
  process.kill(ownedPid, 'SIGKILL')
  ownedPid = null
  await eventually(async () => { try { await request('/status'); return false } catch { return true } }, 'Old process did not exit')
  launch()
  await connect()
  await button('Recover drafts')
  await button('Markdown 验收.md')
  await eventually(() => js('return document.querySelector(".cm-content")?.textContent.includes("restorable text")'), 'Crash draft did not restore')
  await expectLayout('Edit on right')
  const preferences = JSON.parse(await readFile(join(work, 'state', 'config', 'preferences.json'), 'utf8'))
  assert.deepEqual([preferences.editorSide, preferences.editorRow], ['right', 'bottom'],
    'Switching layouts lost a horizontal or vertical placement preference')
  assert.equal((await readFile(doc, 'utf8')).includes('restorable text'), false)
  console.log('Crash draft restore passed and did not modify source')
  console.log(`Native smoke passed. Evidence and fixtures: ${work}`)
} catch (error) {
  if (session) {
    const state = await js('return { href: location.href, state: document.readyState, text: document.body.innerText.slice(0,700), script: [...document.scripts].map(x => x.src) }').catch(reason => ({ diagnostic: reason.message }))
    console.error('Native failure state:', state)
    await capture('failure.png').catch(() => {})
  }
  throw error
} finally {
  if (session) await request(`/session/${session}`, undefined, 'DELETE').catch(() => {})
  if (ownedPid && started) {
    try { process.kill(ownedPid, 'SIGTERM') } catch {}
  }
  try { select(originalInput) } catch (error) { console.error('Input source restore:', error.message) }
  console.log(`Native test workspace: ${work}`)
}
