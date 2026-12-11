// Run against the isolated instrumented macOS app: node tests/performance.mjs /path/to/typo.app
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const app = resolve(process.argv[2] ?? 'src-tauri/target/debug/bundle/macos/typo.app')
const info = join(app, 'Contents/Info.plist')
const output = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
const plist = key => output('/usr/libexec/PlistBuddy', ['-c', `Print ${key}`, info])
const bundleId = plist('CFBundleIdentifier')
assert.match(bundleId, /\.integration$/, 'Use an isolated integration app bundle with the native-test driver')

const work = await mkdtemp(join(tmpdir(), 'typo-performance-'))
const filePath = join(work, 'Performance 中英样本.md')
const resultsPath = join(work, 'performance.json')
const fixtureLineCount = 5_000
const fixtureBytes = 200 * 1024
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
    signal: AbortSignal.timeout(11000),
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

async function scrollTo(fraction) {
  for (const offset of [0, 0.008, -0.008, 0.016, -0.016]) {
    await js(`
      const scroller = document.querySelector('.cm-scroller');
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * arguments[0];
    `, fraction + offset)
    await delay(140)
    const visible = await js(`
      const scroller = document.querySelector('.cm-scroller').getBoundingClientRect();
      return [...document.querySelectorAll('.cm-line')].some(line => {
        const rect = line.getBoundingClientRect();
        return /^Mixed prose [0-9]{3}/.test(line.textContent) && rect.top >= scroller.top && rect.bottom <= scroller.bottom;
      });
    `)
    if (visible) return
  }
  throw new Error(`No entire prose line became visible near scroll fraction ${fraction}`)
}

const measureScript = String.raw`
  const marker = arguments[0];
  const done = arguments[arguments.length - 1];
  const editable = document.querySelector('.cm-content');
  const preview = document.querySelector('.markdown-body');
  const viewport = document.querySelector('.cm-scroller').getBoundingClientRect();
  const line = [...editable.querySelectorAll('.cm-line')].find(candidate => {
    const rect = candidate.getBoundingClientRect();
    return /^Mixed prose [0-9]{3}/.test(candidate.textContent) && rect.top >= viewport.top && rect.bottom <= viewport.bottom;
  });
  if (!line || !preview) { done({error:'Benchmark could not find a visible Markdown paragraph'}); return; }
  const section = line.textContent.match(/^Mixed prose [0-9]{3}/)[0];
  if (preview.textContent.includes(marker)) { done({error:'Marker was already rendered'}); return; }

  editable.focus();
  const range = document.createRange();
  range.selectNodeContents(line);
  range.collapse(false);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);

  let input;
  let commandStartedAt;
  let beforeInputAt;
  let sourceCommit;
  let sourceFrame;
  let previewCommit;
  let previewFrame;
  let settled = false;
  const failTimer = setTimeout(() => finish('Missing input, editor, or preview update'), 7000);
  const sourceObserver = new MutationObserver(checkSource);
  const previewObserver = new MutationObserver(checkPreview);
  editable.addEventListener('beforeinput', beforeInput, { capture: true, once: true });
  editable.addEventListener('input', onInput, { capture: true, once: true });
  sourceObserver.observe(editable, { characterData: true, childList: true, subtree: true });
  previewObserver.observe(preview, { characterData: true, childList: true, subtree: true });

  function beforeInput() { beforeInputAt = performance.now(); }
  function onInput(event) {
    input = { at: beforeInputAt ?? commandStartedAt, trusted: event.isTrusted, inputType: event.inputType ?? null };
    checkSource();
  }
  function checkSource() {
    if (!input || sourceCommit !== undefined || !editable.textContent.includes(marker)) return;
    sourceCommit = performance.now();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      sourceFrame = performance.now();
      finish();
    }));
  }
  function checkPreview() {
    if (!input || previewCommit !== undefined || !preview.textContent.includes(marker)) return;
    previewCommit = performance.now();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      previewFrame = performance.now();
      finish();
    }));
  }
  function finish(error) {
    if (settled || (!error && (!input || sourceFrame === undefined || previewFrame === undefined))) return;
    settled = true;
    clearTimeout(failTimer);
    sourceObserver.disconnect();
    previewObserver.disconnect();
    editable.removeEventListener('beforeinput', beforeInput, true);
    editable.removeEventListener('input', onInput, true);
    done(error ? {error, input: !!input, source: sourceCommit !== undefined, preview: previewCommit !== undefined}
      : {
          section,
          inputTrusted: input.trusted,
          timingStart: beforeInputAt === undefined ? 'insertText dispatch' : 'beforeinput',
          inputType: input.inputType,
          inputToEditorCommitMs: sourceCommit - input.at,
          inputToEditorFrameMs: sourceFrame - input.at,
          inputToPreviewCommitMs: previewCommit - input.at,
          inputToPreviewFrameMs: previewFrame - input.at
        });
  }

  commandStartedAt = performance.now();
  if (!document.execCommand('insertText', false, marker)) finish('WKWebView rejected insertText');
`

function percentile(samples, field, p) {
  const values = samples.map(sample => sample[field]).sort((a, b) => a - b)
  return Number(values[Math.ceil(values.length * p) - 1].toFixed(2))
}

console.log(`Performance workspace: ${work}`)
try {
  const launchTime = performance.now()
  execFileSync('/usr/bin/open', ['-n', '-a', app,
    '--env', `TAURI_WEBDRIVER_PORT=${port}`, '--env', `TYPO_TEST_STATE=${join(work, 'state')}`, filePath])
  await eventually(() => request('/status'), 'Native WebDriver did not start')
  pid = Number(output('/usr/sbin/lsof', ['-ti', `TCP:${port}`, '-sTCP:LISTEN']))
  assert.ok(Number.isInteger(pid) && pid > 0)
  session = (await request('/session', { capabilities: { alwaysMatch: {} } })).sessionId
  assert.ok(session)
  await eventually(() => js(`
    return document.querySelector('.panes')?.classList.contains('mode-split') &&
      document.querySelector('.panes')?.classList.contains('direction-right') &&
      document.querySelector('.cm-content')?.contains(document.activeElement);
  `), 'Finder did not open the fixture in an editable side-by-side split')
  const coldReadyUpperBoundMs = Math.round(performance.now() - launchTime)
  await eventually(() => js('return document.querySelector(".markdown-body")?.textContent.includes("Mixed prose 250")'), 'Full preview did not render')
  const webview = await js('return { userAgent: navigator.userAgent, width: window.innerWidth, height: window.innerHeight, scale: devicePixelRatio };')

  const samples = []
  const warmup = 3
  const count = 24
  const sections = [0.02, 0.4, 0.78]
  for (let index = 0; index < warmup + count; index++) {
    await scrollTo(sections[index % sections.length])
    const marker = ` WKSample${String(index + 1).padStart(3, '0')}测`
    const sample = await asyncJs(measureScript, marker)
    assert.ok(!sample?.error && Number.isFinite(sample?.inputToPreviewFrameMs), JSON.stringify({ index, sample }))
    if (index >= warmup) samples.push(sample)
  }
  assert.equal((await readFile(filePath, 'utf8')), fixture, 'Benchmark edits must stay in the in-memory document')

  const targetsMs = { editorFrame: 50, previewFrame: 250 }
  const p95Ms = {
    editorCommit: percentile(samples, 'inputToEditorCommitMs', 0.95),
    editorFrame: percentile(samples, 'inputToEditorFrameMs', 0.95),
    previewCommit: percentile(samples, 'inputToPreviewCommitMs', 0.95),
    previewFrame: percentile(samples, 'inputToPreviewFrameMs', 0.95),
  }
  const results = {
    app, bundleId, version: plist('CFBundleShortVersionString'), build: 'instrumented integration bundle',
    host: {
      model: output('/usr/sbin/sysctl', ['-n', 'hw.model']),
      architecture: output('/usr/bin/uname', ['-m']),
      macOS: output('/usr/bin/sw_vers', ['-productVersion']),
      memoryBytes: Number(output('/usr/sbin/sysctl', ['-n', 'hw.memsize'])),
    },
    webview, fixture: { bytes: fixtureBytes, lines: fixtureLineCount, layout: 'side by side' },
    method: 'WKWebView insertText timed from beforeinput when available, otherwise dispatch; two animation frames after detecting the matching DOM text provide a conservative frame proxy. Finder startup includes session connection and polling.',
    warmup, samples, targetsMs, p95Ms, coldReadyUpperBoundMs,
    withinTargets: { editorFrame: p95Ms.editorFrame <= targetsMs.editorFrame, previewFrame: p95Ms.previewFrame <= targetsMs.previewFrame },
  }
  await writeFile(resultsPath, JSON.stringify(results, null, 2) + '\n')
  console.log(JSON.stringify({ host: results.host, fixture: results.fixture, samples: samples.length,
    build: results.build, coldReadyUpperBoundMs, p95Ms, withinTargets: results.withinTargets }, null, 2))
  console.log(`Performance evidence: ${resultsPath}`)
} finally {
  if (session) await request(`/session/${session}`, undefined, 'DELETE').catch(() => {})
  if (pid) {
    try { process.kill(pid, 'SIGTERM') } catch {}
  }
}
