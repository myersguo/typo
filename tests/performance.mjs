// Run against an isolated native-test bundle: node tests/performance.mjs /path/to/typo.app [edit|split|shared-split|large-edit]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const app = resolve(process.argv[2] ?? 'src-tauri/target/debug/bundle/macos/typo.app')
const workload = process.argv[3] ?? 'split'
assert.ok(['edit', 'split', 'shared-split', 'large-edit'].includes(workload), 'Expected edit, split, shared-split, or large-edit')
const mode = workload.endsWith('split') ? 'split' : 'edit'
const info = join(app, 'Contents/Info.plist')
const output = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
const plist = key => output('/usr/libexec/PlistBuddy', ['-c', `Print ${key}`, info])
const bundleId = plist('CFBundleIdentifier')
assert.match(bundleId, /\.integration$/, 'Use an isolated integration app bundle with the native-test driver')

const work = await mkdtemp(join(tmpdir(), 'typo-performance-'))
const filePath = join(work, 'Performance 中英样本.md')
const resultsPath = join(work, 'performance.json')
const fixtureLineCount = workload === 'large-edit' ? 50_000 : 5_000
const fixtureBytes = workload === 'large-edit' ? 2.5 * 1024 * 1024 : 200 * 1024
const linesPerSection = 20
const text = Array.from({ length: fixtureLineCount / linesPerSection }, (_, index) => {
  const id = String(index + 1).padStart(3, '0')
  return [
    `## Section ${id} 中文`,
    '',
    `Mixed prose ${id}. A local **Markdown** note with 中文, an emoji 😀, and \`inline code\`.`,
    '',
    '- [ ] Draft the section',
    '- [x] Verify the outline',
    '',
    '> A quoted line with 中文 and English.',
    '',
    '```text',
    'Every edit preserves the same document.',
    '```',
    '',
    '| Item | 状态 |',
    '| --- | --- |',
    '| Local file | Ready |',
    '',
    'The document stays on the local machine.',
    '',
    '',
  ].map((line, lineIndex) => ({ line, expand: lineIndex === 2 || lineIndex === 17 }))
}).flat()
let padding = fixtureBytes - Buffer.byteLength(text.map(({ line }) => line).join('\n'))
let slots = text.filter(row => row.expand).length
assert.ok(padding > 0)
const naturalWords = ' Writing carefully makes headings easier to navigate and paragraphs easier to compare.'
const fixture = text.map(({ line, expand }) => {
  if (!expand) return line
  const count = Math.floor(padding / slots)
  padding -= count
  slots--
  return line + naturalWords.repeat(Math.ceil(count / naturalWords.length)).slice(0, count)
}).join('\n')
assert.equal(Buffer.byteLength(fixture), fixtureBytes)
assert.equal(fixture.split('\n').length, fixtureLineCount)
await writeFile(filePath, fixture)
const preferences = join(work, 'state', 'config')
await mkdir(preferences, { recursive: true })
await writeFile(join(preferences, 'preferences.json'), JSON.stringify({
  mode, direction: 'right', language: 'en', sync: true, autoSave: 'off', sidebar: false,
}))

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
    signal: AbortSignal.timeout(25000),
  })
  const body = await response.json()
  if (!response.ok || body.value?.error) throw new Error(JSON.stringify(body.value))
  return body.value
}

async function eventually(check, message, timeout = 20000) {
  const end = performance.now() + timeout
  let detail
  while (performance.now() < end) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { detail = error.message }
    await delay(42)
  }
  throw new Error(message + (detail ? ` (${detail})` : ''))
}

const js = (script, ...args) => request(`/session/${session}/execute/sync`, { script, args })
const asyncJs = (script, ...args) => request(`/session/${session}/execute/async`, { script, args })

const measureBurst = String.raw`
  const { warmup, count } = arguments[0]
  const done = arguments[arguments.length - 1]
  const editor = document.querySelector('.file-surface.is-focused .cm-content') ?? document.querySelector('.cm-content')
  const view = editor?.cmTile?.root?.view
  if (!view) { done({ error: 'CodeMirror view unavailable' }); return }

  const counts = { workerRequests: 0, workerResponses: 0, previewUpdates: 0, fullTextReadsInUpdate: 0 }
  const previews = [...document.querySelectorAll('.file-surface:not([hidden]) .markdown-body')]
  const observerOptions = { childList: true, characterData: true, subtree: true }
  const previewObserver = new MutationObserver(() => counts.previewUpdates++)
  for (const preview of previews) previewObserver.observe(preview, observerOptions)

  const originalPost = Worker.prototype.postMessage
  const workers = new WeakSet()
  const requestsPerRevision = new Map()
  Worker.prototype.postMessage = function (payload, ...rest) {
    if (typeof payload?.text === 'string' && typeof payload.revision === 'number') {
      counts.workerRequests++
      const key = JSON.stringify([payload.documentId, payload.revision])
      requestsPerRevision.set(key, (requestsPerRevision.get(key) ?? 0) + 1)
      if (!workers.has(this)) {
        workers.add(this)
        this.addEventListener('message', event => {
          if (event.data?.result) counts.workerResponses++
        })
      }
    }
    return originalPost.call(this, payload, ...rest)
  }

  let sample
  const samples = []
  const stalls = []
  const originalUpdate = view.update
  const textPrototype = Object.getPrototypeOf(view.state.doc)
  const toStringDescriptor = Object.getOwnPropertyDescriptor(textPrototype, 'toString')
  const textToString = textPrototype.toString
  const initialLength = view.state.doc.length
  let insideEditUpdate = false
  textPrototype.toString = function () {
    if (insideEditUpdate && this.length >= initialLength) counts.fullTextReadsInUpdate++
    return textToString.call(this)
  }

  view.update = function (transactions) {
    const edit = sample && !sample.transactionAt && transactions.some(transaction => transaction.docChanged)
    const start = performance.now()
    insideEditUpdate = Boolean(edit)
    try {
      return originalUpdate.call(this, transactions)
    } finally {
      insideEditUpdate = false
      if (edit) {
        const current = sample
        current.transactionAt = performance.now()
        current.updateMs = current.transactionAt - start
        requestAnimationFrame(() => {
          if (document.visibilityState !== 'visible' || !current.visible) return
          current.firstFrameAt = performance.now()
        })
      }
    }
  }

  const cadence = [54, 71, 90, 105, 140, 169, 207]
  const timerInterval = 12
  let expectedTimerAt = performance.now() + timerInterval
  const timer = setInterval(() => {
    const now = performance.now()
    if (samples.length >= warmup && document.visibilityState === 'visible') {
      stalls.push(Math.max(0, now - expectedTimerAt))
    }
    expectedTimerAt = now + timerInterval
  }, timerInterval)

  const markInput = event => {
    if (sample && event.inputType === 'insertText') {
      sample.inputAt = performance.now()
      sample.trusted = event.isTrusted
      sample.inputType = event.inputType
    }
  }
  editor.addEventListener('input', markInput, true)

  function nextTimer(delay) {
    return new Promise(resolve => setTimeout(resolve, delay))
  }

  async function collect() {
    const marker = ' WKPerformanceEnd测'
    const visiblePreviews = previews.filter(preview => preview.getClientRects().length)
    const waitForPreview = () => new Promise(resolve => {
      if (!visiblePreviews.length) { resolve(null); return }
      const observer = new MutationObserver(() => {
        if (visiblePreviews.every(preview => preview.textContent.includes(marker))) complete(performance.now())
      })
      const timeout = setTimeout(() => complete(null), 4500)
      function complete(timestamp) {
        clearTimeout(timeout)
        observer.disconnect()
        resolve(timestamp)
      }
      for (const preview of visiblePreviews) observer.observe(preview, observerOptions)
    })
    let previewReady = Promise.resolve(null)
    editor.focus()
    for (let index = 0; index < warmup + count; index++) {
      if (index % 12 === 0) {
        const line = view.state.doc.line(43 + (index / 12) * 20)
        view.dispatch({ selection: { anchor: line.from + 15 }, scrollIntoView: true })
      }
      const interval = cadence[index % cadence.length]
      const deadline = performance.now() + interval
      await nextTimer(interval)
      if (document.activeElement !== editor) editor.focus()
      sample = {
        deadline, start: performance.now(), visible: document.visibilityState === 'visible',
        focused: document.hasFocus(),
      }
      const insertion = index === warmup + count - 1 ? marker : 'x'
      if (insertion === marker) previewReady = waitForPreview()
      if (!document.execCommand('insertText', false, insertion)) throw Error('WKWebView rejected insertText')
      samples.push(sample)
      for (let attempt = 0; !sample.transactionAt && attempt < 8; attempt++) await nextTimer(8)
      if (!sample.trusted || !sample.transactionAt) throw Error('Missing trusted input or CodeMirror transaction at ' + index)
    }

    const final = samples.at(-1)
    const previewAt = await previewReady
    await nextTimer(180)
    if (view.state.doc.length !== initialLength + warmup + count - 1 + marker.length) {
      throw Error('Document length changed unexpectedly during the burst')
    }
    if (visiblePreviews.length && previewAt === null) throw Error('Split preview did not commit the last edit')

    return {
      samples: samples.slice(warmup), counts, stalls,
      maxWorkerRequestsPerRevision: Math.max(0, ...requestsPerRevision.values()),
      previewCatchUpMs: previewAt === null ? null : previewAt - final.inputAt,
      visiblePreviews: visiblePreviews.length, viewport: [window.innerWidth, window.innerHeight],
      scale: devicePixelRatio, userAgent: navigator.userAgent,
    }
  }

  collect().then(result => done(result), error => done({ error: String(error) })).finally(() => {
    editor.removeEventListener('input', markInput, true)
    view.update = originalUpdate
    if (toStringDescriptor) Object.defineProperty(textPrototype, 'toString', toStringDescriptor)
    else delete textPrototype.toString
    Worker.prototype.postMessage = originalPost
    previewObserver.disconnect()
    clearInterval(timer)
  })
`

function distribution(values) {
  if (!values.length) return null
  const sorted = values.toSorted((a, b) => a - b)
  const percentile = p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2))
  return { count: sorted.length, p50: percentile(0.50), p95: percentile(0.95), max: percentile(1) }
}

console.log(`Performance workspace: ${work}`)
try {
  execFileSync('/usr/bin/open', ['-n', '-a', app,
    '--env', `TAURI_WEBDRIVER_PORT=${port}`, '--env', `TYPO_TEST_STATE=${join(work, 'state')}`, filePath])
  await eventually(() => request('/status'), 'Native WebDriver did not start')
  pid = Number(output('/usr/sbin/lsof', ['-ti', `TCP:${port}`, '-sTCP:LISTEN']))
  assert.ok(Number.isInteger(pid) && pid > 0)
  session = (await request('/session', { capabilities: { alwaysMatch: {} } })).sessionId
  assert.ok(session)
  await eventually(() => js(`
    return document.querySelector('.panes')?.classList.contains(arguments[0]) &&
      document.querySelector('.cm-content')?.textContent.includes('Mixed prose 001');
  `, 'mode-' + mode), 'Finder did not open the fixture in the requested mode')
  await request(`/session/${session}/window/rect`, { x: 80, y: 105, width: 1120, height: 760 })
  if (workload === 'shared-split') {
    await js(`
      const tab = document.querySelector('[role=tab][aria-selected=true]');
      const { left, top } = tab.getBoundingClientRect();
      tab.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: left + 8, clientY: top + 8,
      }));
    `)
    await eventually(() => js(`
      const command = [...document.querySelectorAll('.tab-context button')]
        .find(button => button.textContent.trim() === 'Open in other pane');
      if (!command) return false;
      command.click();
      return true;
    `), 'Open-in-other-pane command unavailable')
  }
  const expectedPreviews = workload === 'shared-split' ? 2 : mode === 'split' ? 1 : 0
  if (expectedPreviews) {
    await eventually(() => js(`
      const previews = [...document.querySelectorAll('.file-surface:not([hidden]) .markdown-body')];
      return previews.length === arguments[0] &&
        previews.every(preview => preview.textContent.includes('Mixed prose 250'));
    `, expectedPreviews), 'Initial full preview did not render in every pane')
  }
  await delay(240)
  const warmup = 6
  const count = 36
  const result = await asyncJs(measureBurst, { warmup, count })
  assert.ok(result && !result.error, JSON.stringify(result))
  assert.equal(result.samples.length, count)
  assert.equal(result.visiblePreviews, expectedPreviews)
  assert.equal(await readFile(filePath, 'utf8'), fixture, 'Benchmark edits must stay in the in-memory document')

  const { samples, stalls, counts } = result
  const visible = samples.filter(sample => sample.visible)
  const metrics = {
    scheduledInputLagMs: distribution(visible.map(sample => sample.start - sample.deadline)),
    inputToTransactionMs: distribution(visible.map(sample => sample.transactionAt - sample.inputAt)),
    inputToFirstFrameMs: distribution(visible.filter(sample => sample.firstFrameAt !== undefined)
      .map(sample => sample.firstFrameAt - sample.inputAt)),
    scheduledInputToFirstFrameMs: distribution(visible.filter(sample => sample.firstFrameAt !== undefined)
      .map(sample => sample.firstFrameAt - sample.deadline)),
    transactionUpdateMs: distribution(visible.map(sample => sample.updateMs)),
    timerLagMs: distribution(stalls),
    previewCatchUpMs: result.previewCatchUpMs,
  }
  const fixtureInfo = {
    bytes: fixtureBytes, lines: fixtureLineCount,
    sha256: createHash('sha256').update(fixture).digest('hex'),
  }
  const results = {
    app, bundleId, version: plist('CFBundleShortVersionString'), workload, mode,
    host: {
      model: output('/usr/sbin/sysctl', ['-n', 'hw.model']),
      architecture: output('/usr/bin/uname', ['-m']),
      macOS: output('/usr/bin/sw_vers', ['-productVersion']),
      memoryBytes: Number(output('/usr/sbin/sysctl', ['-n', 'hw.memsize'])),
    },
    fixture: fixtureInfo, method: 'Trusted WKWebView insertText on scheduled timers, measured through CodeMirror update and the next requested animation frame. Split uses scroll sync.',
    warmup, count, visible: visible.length, focused: visible.filter(sample => sample.focused).length,
    metrics, ...result,
  }
  await writeFile(resultsPath, JSON.stringify(results, null, 2) + '\n')
  console.log(JSON.stringify({ workload, fixture: fixtureInfo, warmup, count, visible: results.visible,
    focused: results.focused, viewport: result.viewport, counts, maxWorkerRequestsPerRevision: result.maxWorkerRequestsPerRevision, metrics }, null, 2))
  console.log(`Performance evidence: ${resultsPath}`)
} finally {
  if (session) await request(`/session/${session}`, undefined, 'DELETE').catch(() => {})
  if (pid) {
    try { process.kill(pid, 'SIGTERM') } catch {}
  }
}
