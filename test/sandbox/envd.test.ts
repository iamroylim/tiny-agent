import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startToolProcess } from '../../src/sandbox/tool-process.ts'

const source = 'function sum(a, b) { return a - b }'
const fixed = source.replace('a - b', 'a + b')
const files = { 'sum.js': source }
const fixedFiles = { 'sum.js': fixed }
const edit = { name: 'edit_file', args: { path: 'sum.js', before: 'a - b', after: 'a + b' } }
const read = { name: 'read_file', args: { path: 'sum.js' } }
const list = { name: 'list_files', args: { path: '.' } }
const check = (expression: string) => ({ name: 'check_js', args: { path: 'sum.js', expression } })

function input() {
  return { runId: randomUUID(), leaseVersion: 1, callId: '1', files, call: read, approved: false }
}

test('fork reuses tool validation and approvals across rounds and cleans each workspace', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'tiny-envd-test-'))
  const savedTmp = process.env.TMPDIR
  const savedOptions = process.env.NODE_OPTIONS
  process.env.TMPDIR = tmp
  process.env.NODE_OPTIONS = '--tiny-agent-test-invalid-option'
  let toolProcess: ReturnType<typeof startToolProcess>
  try {
    toolProcess = startToolProcess()
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    if (savedOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = savedOptions
  }
  t.after(async () => {
    await toolProcess.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const request = input()
  const denied = await toolProcess.execute({ ...request, call: edit })
  assert.equal(denied.result.status, 'denied')
  assert.deepEqual(denied.files, files)
  const edited = await toolProcess.execute({ ...request, callId: '2', call: edit, approved: true })
  assert.equal(edited.result.status, 'ok')
  assert.deepEqual(edited.files, fixedFiles)

  const [fresh, entries, verified, isolated] = await Promise.all([
    toolProcess.execute({ ...request, callId: '3' }),
    toolProcess.execute({ ...request, callId: '4', call: list }),
    toolProcess.execute({ ...request, callId: '5', files: edited.files, call: check('sum(2, 3)') }),
    toolProcess.execute({ ...request, callId: '6', call: check(
      'typeof process === "undefined" && typeof require === "undefined" && typeof fetch === "undefined"',
    ) }),
  ])
  assert.equal(fresh.result.status, 'ok')
  assert.match(fresh.result.text, new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.deepEqual(fresh.files, files)
  assert.equal(entries.result.text, 'sum.js')
  assert.deepEqual(verified, { result: { status: 'ok', text: '5' }, files: fixedFiles })
  assert.deepEqual(isolated.result, { status: 'ok', text: 'true' })

  const [root] = readdirSync(tmp)
  assert.deepEqual(readdirSync(join(tmp, root)), [])
  await Promise.all([toolProcess.close(), toolProcess.close()])
  assert.deepEqual(readdirSync(tmp), [])
  await assert.rejects(toolProcess.execute(request), /closed/i)
})

test('rejects invalid IDs, stale lease versions and conflicting retries in the same generation', async t => {
  const toolProcess = startToolProcess()
  t.after(() => toolProcess.close())
  const request = { ...input(), call: edit, approved: true }
  await assert.rejects(toolProcess.execute({ ...request, runId: 'not-a-uuid' }), /runId/)
  for (const leaseVersion of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(toolProcess.execute({ ...request, leaseVersion }), /leaseVersion|lease/i)
  }
  await assert.rejects(toolProcess.execute({ ...request, callId: ' ' }), /callId/)

  const [first, retry] = await Promise.all([toolProcess.execute(request), toolProcess.execute(request)])
  assert.deepEqual(retry, first)
  first.files['sum.js'] = 'caller modification'
  assert.deepEqual((await toolProcess.execute(request)).files, fixedFiles)
  assert.deepEqual((await toolProcess.execute({ ...request, runId: request.runId.toUpperCase(), call: {
    name: 'edit_file', args: { after: 'a + b', before: 'a - b', path: 'sum.js' },
  } })).files, fixedFiles)
  await assert.rejects(toolProcess.execute({ ...request, approved: false }), /different input/i)
  await assert.rejects(toolProcess.execute({ ...request, files: fixedFiles }), /different input/i)
  await assert.rejects(toolProcess.execute({ ...request, call: read }), /different input/i)

  const next = await toolProcess.execute({ ...request, leaseVersion: 2, call: read })
  assert.deepEqual(next.files, files)
  await assert.rejects(toolProcess.execute(request), /stale/i)
  assert.deepEqual((await toolProcess.execute({ ...request, runId: randomUUID() })).files, fixedFiles)
})

test('denies host paths, skill access and unlisted tools and keeps the original files', async t => {
  const toolProcess = startToolProcess()
  t.after(() => toolProcess.close())
  const request = { ...input(), approved: true }
  const deniedCalls = [
    { name: 'load_skill', args: { name: 'fix-js' } },
    { name: 'shell', args: {} },
    { name: 'fetch', args: {} },
  ]
  for (const [index, call] of deniedCalls.entries()) {
    const output = await toolProcess.execute({ ...request, callId: 'd-' + index, call })
    assert.equal(output.result.status, 'denied', call.name)
    assert.deepEqual(output.files, files)
  }
  const errorCalls = [
    { name: 'read_file', args: { path: '../sum.js' } },
    { name: 'edit_file', args: { ...edit.args, path: new URL(import.meta.url).pathname } },
    { name: 'list_files', args: { path: '..' } },
    { ...edit, args: { ...edit.args, force: true } },
  ]
  for (const [index, call] of errorCalls.entries()) {
    const output = await toolProcess.execute({ ...request, callId: 'e-' + index, call })
    assert.ok(['denied', 'error'].includes(output.result.status), call.name)
    assert.deepEqual(output.files, files)
  }
})

test('bounds the replay cache without permitting reuse of recorded IDs', async t => {
  const toolProcess = startToolProcess()
  t.after(() => toolProcess.close())
  const request = input()
  for (let i = 0; i < 256; i++) {
    await toolProcess.execute({ ...request, callId: String(i) })
  }
  await assert.rejects(toolProcess.execute({ ...request, callId: 'new' }), /cache is full/i)
  assert.match((await toolProcess.execute(request)).result.text, new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  await assert.rejects(toolProcess.execute({ ...request, call: list }), /different input/i)
  assert.equal((await toolProcess.execute({ ...request, leaseVersion: 2 })).result.status, 'ok')
})

test('closing the fork rejects a pending request and waits for exit', async () => {
  const toolProcess = startToolProcess()
  const pending = assert.rejects(toolProcess.execute({ ...input(), call: check('sum(1, 2)') }), /closed/i)
  await Promise.all([pending, toolProcess.close()])
})
