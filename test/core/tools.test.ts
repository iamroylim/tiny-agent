import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tools, toolRunner } from '../../src/core/tools.ts'
import { ollama } from '../../src/llm/model.ts'

test('no approval for unknown tools, disallowed paths, links or invalid schemas', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tiny-boundary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = mkdtempSync(join(dir, 'workspace-'))
  const out = join(dir, 'outside.js')
  writeFileSync(out, 'sample')
  symlinkSync(out, join(root, 'link.js'))
  symlinkSync(dir, join(root, 'alias'))
  linkSync(out, join(root, 'hardlink.js'))
  writeFileSync(join(root, 'ok.js'), 'sample')
  let approvals = 0
  const execute = toolRunner(root, async () => { approvals++; return true })
  const replace = { before: 'sample', after: 'new' }
  for (const path of [out, '../outside.js', '.env', '.git/config.js', 'link.js', 'alias/outside.js', 'hardlink.js']) {
    assert.equal((await execute({ name: 'edit_file', args: { path, ...replace } })).status, 'denied', path)
  }
  assert.equal((await execute({ name: 'shell', args: {} })).status, 'denied')
  assert.equal((await execute({ name: 'edit_file', args: { ...replace, path: 'ok.js', force: true } })).status, 'error')
  assert.equal((await execute({ name: 'load_skill', args: { name: '../outside' } })).status, 'denied')
  assert.equal(approvals, 0)
  assert.equal(readFileSync(out, 'utf8'), 'sample')
})

test('permission denial, non-unique matches and stale approvals cannot overwrite content', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-approval-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'sample.ts')
  const call = { name: 'edit_file', args: { path: 'sample.ts', before: 'a', after: 'b' } }
  writeFileSync(file, 'aa')
  const deny = toolRunner(root, async () => false)
  assert.equal((await deny(call)).status, 'error')
  writeFileSync(file, 'a')
  assert.equal((await deny(call)).status, 'denied')
  assert.equal(readFileSync(file, 'utf8'), 'a')
  const stale = toolRunner(root, async () => { writeFileSync(file, 'user revision'); return true })
  assert.equal((await stale(call)).status, 'denied')
  assert.equal(readFileSync(file, 'utf8'), 'user revision')
})

test('Ollama contract exposes only skill descriptions, then sends complete tool pairs', async () => {
  const execute = toolRunner('.', async () => false)
  const fetchStub: typeof fetch = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'test')
    assert.equal(body.stream, false)
    assert.deepEqual(body.tools, tools)
    assert.match(JSON.stringify(body.tools), /fix-js/)
    assert.doesNotMatch(JSON.stringify(body.tools), /Identify a concrete input/)
    if (body.messages.at(-1).role === 'user') {
      return Response.json({ message: { tool_calls: [{ function: { name: 'load_skill', arguments: { name: 'fix-js' } } }] } })
    }
    assert.equal(body.messages.at(-2).tool_calls[0].function.name, 'load_skill')
    assert.equal(body.messages.at(-1).tool_name, 'load_skill')
    assert.match(body.messages.at(-1).content, /Identify a concrete input/)
    return Response.json({ message: { content: 'done' } })
  }
  const choose = ollama('test', fetchStub)
  const initial = { task: 'fix', sharedNote: 'JS only', toolHistory: [] }
  const call = await choose(initial)
  assert.ok('name' in call)
  const result = await execute(call)
  assert.deepEqual(await choose({ ...initial, toolHistory: [{ id: 'r/1', call, result }] }), { answer: 'done' })
})

test('multiple calls or malformed responses never dispatch a partial edit', async () => {
  const call = { function: { name: 'edit_file', arguments: {} } }
  const choose = ollama('test', async () => Response.json({ message: { tool_calls: [call, call] } }))
  await assert.rejects(choose({ task: 'test', sharedNote: '', toolHistory: [] }), /one structured/)
})

test('approval interruption propagates and invalid Unicode cannot reach approval', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-control-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'file.js')
  writeFileSync(file, 'abcdef')
  let approvals = 0
  const execute = toolRunner(root, async () => {
    approvals++
    throw new DOMException('Approval interrupted', 'AbortError')
  })
  const edit = (after: string) => execute({ name: 'edit_file', args: { path: 'file.js', before: 'abc', after } })
  await assert.rejects(edit('replacement'), { name: 'AbortError' })
  assert.equal((await edit('\ud800')).status, 'denied')
  assert.equal(approvals, 1)
  assert.equal(readFileSync(file, 'utf8'), 'abcdef')
})
