import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkJS } from '../../src/sandbox/js-check-client.ts'

test('checks a function and a boolean over real MCP stdio', async () => {
  const source = 'function sum(a, b) { return a + b }'
  assert.equal(await checkJS(source, 'sum(2, 3)'), '5')
  assert.equal(await checkJS(source, 'sum(2, 3) === 5'), 'true')
})

test('example logging stays in the guest and cannot corrupt MCP replies',async()=>{
  const source='function twice(x){return x*2} console.log(twice(2)); console.warn("example")'
  assert.equal(await checkJS(source,'twice(3) === 6'),'true')
  assert.equal(await checkJS(source,'twice(3) === 7'),'false')
})

test('uses a fresh guest with no Node, file or network bridge', async () => {
  const globals = ['process', 'require', 'Buffer', 'fetch', 'WebSocket', 'std', 'os']
  const isolated = globals.map(name => `typeof ${name} === 'undefined'`).join(' && ')
  assert.equal(await checkJS('globalThis.guestState = 1', isolated), 'true')
  assert.equal(await checkJS('', 'typeof guestState'), 'undefined')
  await assert.rejects(checkJS('import "node:fs"', 'true'), /source failed/i)
})

test('starts Node without inherited NODE_OPTIONS', async () => {
  const previous = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = '--tiny-agent-test-invalid-option'
  try {
    assert.equal(await checkJS('', 'true'), 'true')
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
  }
})

test('interrupts loops in both the source and expression', { timeout: 8_000 }, async () => {
  await assert.rejects(checkJS('while (true) {}', 'true'), /JS evaluation timed out/i)
  await assert.rejects(checkJS('', '(() => { while (true) {} })()'), /JS evaluation timed out/i)
})

test('reports guest failures without reading guest objects', async () => {
  await assert.rejects(checkJS('function (', '1'), /source failed/i)
  await assert.rejects(checkJS('', 'missing()'), /expression failed/i)
  await assert.rejects(checkJS('throw { get message() { while (true) {} } }', '1'), /source failed/i)
  await assert.rejects(checkJS('', '({ toJSON() { while (true) {} } })'), /result must be/i)
})

test('enforces guest stack and heap limits', async () => {
  await assert.rejects(checkJS('function recurse() { return recurse() }', 'recurse()'), /expression failed/i)
  await assert.rejects(checkJS('', 'new ArrayBuffer(16 * 1024 * 1024).byteLength'), /expression failed/i)
})

test('enforces UTF-8 input and output limits and preserves string values', async () => {
  const source = '//'.padEnd(16 * 1024, ' ')
  const expression = '1'.padEnd(1024, ' ')
  assert.equal(await checkJS(source, expression), '1')
  await assert.rejects(checkJS(source + ' ', '1'), /16 KiB/)
  await assert.rejects(checkJS('', expression + ' '), /1 KiB/)
  await assert.rejects(checkJS('', '"' + 'é'.repeat(512) + '"'), /1 KiB/)
  const text = 'é'.repeat(2048)
  assert.equal(await checkJS('', '"é".repeat(2048)'), text)
  await assert.rejects(checkJS('', '"é".repeat(2049)'), /output exceeds/i)
  assert.equal(await checkJS('JSON.stringify = () => "changed"', '"a\\0b\\ud800"'), 'a\0b\ud800')
})
