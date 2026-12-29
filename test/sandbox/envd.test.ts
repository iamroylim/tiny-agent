import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startEnvd } from '../../src/sandbox/envd.ts'

const source = 'function sum(a, b) { return a - b }'
const fixed = source.replace('a - b', 'a + b')
const edit = { name: 'edit_file', args: { path: 'sum.js', before: 'a - b', after: 'a + b' } }
const read = { name: 'read_file', args: { path: 'sum.js' } }
const list = { name: 'list_files', args: { path: '.' } }
const check = (expression: string) => ({ name: 'check_js', args: { path: 'sum.js', expression } })

function input() {
  return { runId: randomUUID(), epoch: 1, callId: '1', source, call: read, approved: false }
}

test('fork reuses tool validation and approvals across rounds and cleans each workspace', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'tiny-envd-test-'))
  const savedTmp = process.env.TMPDIR
  const savedOptions = process.env.NODE_OPTIONS
  process.env.TMPDIR = tmp
  process.env.NODE_OPTIONS = '--tiny-agent-test-invalid-option'
  let envd: ReturnType<typeof startEnvd>
  try {
    envd = startEnvd()
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    if (savedOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = savedOptions
  }
  t.after(async () => {
    await envd.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const request = input()
  const denied = await envd.execute({ ...request, call: edit })
  assert.equal(denied.result.status, 'denied')
  assert.equal(denied.source, source)
  const edited = await envd.execute({ ...request, callId: '2', call: edit, approved: true })
  assert.equal(edited.result.status, 'ok')
  assert.equal(edited.source, fixed)

  const [fresh, entries, verified, isolated] = await Promise.all([
    envd.execute({ ...request, callId: '3' }),
    envd.execute({ ...request, callId: '4', call: list }),
    envd.execute({ ...request, callId: '5', source: edited.source, call: check('sum(2, 3)') }),
    envd.execute({ ...request, callId: '6', call: check(
      'typeof process === "undefined" && typeof require === "undefined" && typeof fetch === "undefined"',
    ) }),
  ])
  assert.deepEqual(fresh, { result: { status: 'ok', text: source }, source })
  assert.equal(entries.result.text, 'sum.js')
  assert.deepEqual(verified, { result: { status: 'ok', text: '5' }, source: fixed })
  assert.deepEqual(isolated.result, { status: 'ok', text: 'true' })

  const [root] = readdirSync(tmp)
  assert.deepEqual(readdirSync(join(tmp, root)), [])
  await Promise.all([envd.close(), envd.close()])
  assert.deepEqual(readdirSync(tmp), [])
  await assert.rejects(envd.execute(request), /closed/i)
})

test('rejects invalid IDs, stale epochs and conflicting retries in the same generation', async t => {
  const envd = startEnvd()
  t.after(() => envd.close())
  const request = { ...input(), call: edit, approved: true }
  await assert.rejects(envd.execute({ ...request, runId: 'not-a-uuid' }), /runId/)
  for (const epoch of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(envd.execute({ ...request, epoch }), /epoch/)
  }
  await assert.rejects(envd.execute({ ...request, callId: ' ' }), /callId/)

  const [first, retry] = await Promise.all([envd.execute(request), envd.execute(request)])
  assert.deepEqual(retry, first)
  first.source = 'caller modification'
  assert.equal((await envd.execute(request)).source, fixed)
  assert.equal((await envd.execute({ ...request, runId: request.runId.toUpperCase(), call: {
    name: 'edit_file', args: { after: 'a + b', before: 'a - b', path: 'sum.js' },
  } })).source, fixed)
  await assert.rejects(envd.execute({ ...request, approved: false }), /different input/i)
  await assert.rejects(envd.execute({ ...request, source: fixed }), /different input/i)
  await assert.rejects(envd.execute({ ...request, call: read }), /different input/i)

  const next = await envd.execute({ ...request, epoch: 2, call: read })
  assert.equal(next.source, source)
  await assert.rejects(envd.execute(request), /stale epoch/i)
  assert.equal((await envd.execute({ ...request, runId: randomUUID() })).source, fixed)
})

test('denies host paths, skill access and unlisted tools and keeps the original source', async t => {
  const envd = startEnvd()
  t.after(() => envd.close())
  const request = { ...input(), approved: true }
  const calls = [
    { name: 'read_file', args: { path: '../sum.js' } },
    { name: 'edit_file', args: { ...edit.args, path: new URL(import.meta.url).pathname } },
    { name: 'list_files', args: { path: '..' } },
    { name: 'load_skill', args: { name: 'fix-js' } },
    { name: 'shell', args: {} },
    { name: 'fetch', args: {} },
  ]
  for (const [index, call] of calls.entries()) {
    const output = await envd.execute({ ...request, callId: String(index), call })
    assert.equal(output.result.status, 'denied', call.name)
    assert.equal(output.source, source)
  }
  const invalid = await envd.execute({ ...request, callId: 'invalid', call: {
    ...edit, args: { ...edit.args, force: true },
  } })
  assert.equal(invalid.result.status, 'error')
  assert.equal(invalid.source, source)
})

test('bounds the replay cache without permitting reuse of recorded IDs', async t => {
  const envd = startEnvd()
  t.after(() => envd.close())
  const request = input()
  for (let i = 0; i < 256; i++) {
    await envd.execute({ ...request, callId: String(i) })
  }
  await assert.rejects(envd.execute({ ...request, callId: 'new' }), /cache is full/i)
  assert.equal((await envd.execute(request)).result.text, source)
  await assert.rejects(envd.execute({ ...request, call: list }), /different input/i)
  assert.equal((await envd.execute({ ...request, epoch: 2 })).result.status, 'ok')
})

test('closing the fork rejects a pending request and waits for exit', async () => {
  const envd = startEnvd()
  const pending = assert.rejects(envd.execute({ ...input(), call: check('sum(1, 2)') }), /closed/i)
  await Promise.all([pending, envd.close()])
})
