import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

const assets = process.argv[2] ?? fileURLToPath(new URL('../dist/assets/', import.meta.url))
const bundles = (await readdir(assets)).filter(name => /^markdown\.worker-.*\.js$/.test(name))
assert.equal(bundles.length, 1, 'The production build must contain the Markdown worker')
const [filename] = bundles

let response
const self = { postMessage: message => { response = message } }
const bundle = await readFile(join(assets, filename), 'utf8')
try {
  new Script(bundle, { filename }).runInNewContext({ self }, { timeout: 5000 })
} catch (error) {
  assert.fail(`${filename} failed to start without a DOM: ${error}`)
}
assert.equal(typeof self.onmessage, 'function', 'The worker must start without a DOM')

self.onmessage({ data: {
  documentId: 'bundle-test',
  revision: 1,
  text: '# Write &amp; review &copy;\n\n- [x] Check\n\n$$\nx^2\n$$',
} })
assert.equal(response?.error, undefined)
assert.equal(response?.documentId, 'bundle-test')
assert.equal(response.revision, 1)
assert.equal(response.result.outline[0].text, 'Write & review ©')
assert.equal(response.result.tree.children[1].children[0].checked, true)
assert.equal(response.result.tree.children[2].type, 'math')
console.log('Production Markdown worker passed the DOM-free message roundtrip')
