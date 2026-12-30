import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createApiServer } from '../../src/api/server.ts'
import { claimNextRun } from '../../src/infra/db.ts'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'
import { RunExecutionStopped, runWithSandbox } from '../../src/worker/worker.ts'

type Request = { messages: { role: string, content: string }[], tools: { function: { name: string } }[] }
const sent: Request[] = []
const answers: unknown[] = []
const call = (name: string, args: object) => ({
  tool_calls: [{
    id: 'tool-id', type: 'function', function: { name, arguments: JSON.stringify(args) },
  }],
})
const provider = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  sent.push(JSON.parse(Buffer.concat(chunks).toString()))
  res.end(JSON.stringify({ choices: [{ message: answers.shift() }], usage: { prompt_tokens: 456, completion_tokens: 7 } }))
})
let s: Awaited<ReturnType<typeof connectLocalStorage>>, dir: string, server: Server, url: string
const original = process.env.OPENAI_BASE_URL
async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiny-project-agent-'))
  s = await connectLocalStorage(dir)
  process.env.OPENAI_BASE_URL = await listen(provider)
  server = createApiServer(s, 'openai:test')
  url = await listen(server)
})
after(async () => {
  if (original === undefined) delete process.env.OPENAI_BASE_URL
  else process.env.OPENAI_BASE_URL = original
  for (const app of [server, provider]) { app.close(); app.closeAllConnections() }
  await s.close()
  await rm(dir, { recursive: true, force: true })
})
async function api(path: string, body?: object, expected = 200, key: string = randomUUID()) {
  const response = await fetch(url + path, body && {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
  })
  const result = await response.json()
  assert.equal(response.status, expected, result.error)
  return result
}
async function execute(id: string, waiting = false) {
  const job = await claimNextRun(s.db, 'test-worker', 30000)
  assert.ok(job)
  assert.equal(job.id, id)
  const processing = runWithSandbox(s, job)
  if (waiting) await assert.rejects(processing, RunExecutionStopped)
  else await processing
  const result = await api('/runs/' + id)
  assert.equal(result.status, waiting ? 'waiting' : 'done')
  return result
}
const session = () => ({ id: randomUUID(), revision: 0 })

test('对话 · 不带 workspaceMode 时真实网关收到用户原话，没有练习源码、审批或沙箱', async () => {
  const { id } = await api('/runs', { task: '你好', session: session() }, 201)
  answers.push({ content: '你好，有什么可以帮你？' })
  const run = await execute(id)
  assert.equal(run.workspaceMode, 'project')
  assert.equal(run.answer, '你好，有什么可以帮你？')
  assert.equal(run.approvalRequest, null)
  assert.equal(run.leases[0].sandbox_id, null)
  assert.deepEqual(run.toolHistory, [])
  assert.deepEqual(await api('/runs/' + id + '/files'), {})
  assert.equal(sent.at(-1)?.messages.at(-1)?.content, '你好')
  assert.doesNotMatch(JSON.stringify(sent.at(-1)?.messages), /sum\.js|先复现/)
  const saved = await api('/runs/' + id + '/context/1')
  assert.equal(saved.input, 456)
  assert.equal(saved.output, 7)
})

test('项目 · 幂等导入、精确审批、接管、检查、归档、连续对话与版本回退', async () => {
  const key = randomUUID(), path = 'src/double.js'
  const files = { [path]: 'function double(n) {return n + 2}', 'README.md': '说明'.repeat(15000) }
  const input = { task: '修复函数', files, session: session(), workspaceMode: 'project' }
  const { id } = await api('/runs', input, 201, key)
  const base = '/runs/' + id
  assert.equal((await api('/runs', input, 201, key)).id, id)
  await api('/runs', { ...input, files: {} }, 409, key)
  answers.push(call('read_file', { path }), call('edit_file', { path, before: 'n + 2', after: 'n * 2' }))
  const { approvalRequest } = await execute(id, true)
  assert.equal(approvalRequest.path, path)
  assert.equal(approvalRequest.before, files[path])
  assert.equal(approvalRequest.after, 'function double(n) {return n * 2}')
  assert.deepEqual(await api(base + '/files'), files)
  await api(base + '/approve', { id: 'stale', allow: true }, 409)
  await api(base + '/approve', { id: approvalRequest.id, allow: true })
  await api(base + '/approve', { id: approvalRequest.id, allow: true }, 409)
  answers.push(call('check_js', { path, expression: 'double(9) === 18' }), { content: '已验证' })
  const run = await execute(id)
  assert.equal(run.leaseVersion, 2)
  assert.equal(run.toolHistory[2].result.text, 'true')
  assert.equal(run.session.headRunId, id)
  assert.equal((await api(base + '/files?head=1'))[path], approvalRequest.after)
  const flow = await api(base + '/flow')
  assert.equal(flow.run.workspaceMode, 'project')
  for (const kind of ['flow.worker.objects.read', 'flow.api.objects.read', 'flow.worker.objects.write']) {
    assert.ok(flow.events.some((e: { kind: string }) => e.kind === kind))
  }
  assert.ok(gunzipSync(await (await fetch(url + base + '/download')).arrayBuffer()).includes(approvalRequest.after))
  const next = { task: '添加说明', workspaceMode: 'project', session: { ...input.session, revision: 1 } }
  await api('/runs', { ...next, files }, 409)
  await api('/runs', { ...next, workspaceMode: 'demo' }, 409)
  const second = await api('/runs', next, 201)
  answers.push(call('write_file', { path: 'notes.md', content: '确认双倍' }))
  const proposal = await execute(second.id, true)
  assert.ok(sent.at(-1)?.messages.some(m => m.role === 'assistant' && m.content === '已验证'))
  await api('/runs/' + second.id + '/approve', { id: proposal.approvalRequest.id, allow: true })
  answers.push({ content: '已添加' })
  await execute(second.id)
  assert.equal((await api(base + '/files?head=1'))['notes.md'], '确认双倍')
  await api('/runs/' + second.id + '/undo', { revision: 2 })
  assert.equal((await api(base + '/files?head=1'))['notes.md'], undefined)
  await api(base + '/undo', { revision: 3 })
  assert.deepEqual(await api(base + '/files?head=1'), files)
  assert.equal((await api(base + '/files'))[path], approvalRequest.after)
})

test('只读会话不声明写入能力，越权调用和明确拒绝都不会落盘', async () => {
  for (const permission of ['read-only', 'ask']) {
    const { id } = await api('/runs', { task: '创建文件', session: session(), permission }, 201)
    answers.push(call('write_file', { path: 'hello.md', content: 'hello' }), { content: '未创建' })
    if (permission === 'ask') {
      const waiting = await execute(id, true)
      await api('/runs/' + id + '/approve', { id: waiting.approvalRequest.id, allow: false })
    }
    const run = await execute(id)
    if (permission === 'read-only') assert.ok(!sent.at(-1)?.tools.some(t => ['write_file', 'edit_file', 'run_shell'].includes(t.function.name)))
    assert.equal(run.toolHistory[0].result.status, 'denied')
    assert.deepEqual(await api('/runs/' + id + '/files'), {})
  }
})

test('拒绝不安全导入，离线服务拒绝项目模式，观测接口校验 ID', async () => {
  for (const path of ['.env', '../a.js', 'src/credentials.json']) await api('/runs', { task: '读文件', files: { [path]: 'x' } }, 400)
  await api('/runs/not-a-uuid/flow', undefined, 400)
  await api('/runs/' + randomUUID() + '/flow', undefined, 404)
  const offline = createApiServer(s, 'mock')
  try {
    const origin = await listen(offline)
    const response = await fetch(origin + '/runs', {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ workspaceMode: 'project', task: '你好' }),
    })
    assert.equal(response.status, 503)
  } finally { offline.close(); offline.closeAllConnections() }
})

test('验证 · 失败检查后的虚假完成声明被拦截、不返回虚假结论且接管后也不发布', async () => {
  const path = 'src/double.js'
  const files = { [path]: 'function double(n) { return n + 2 }\n' }
  const sess = session()
  const { id } = await api('/runs', { task: '修复 double', files, session: sess, workspaceMode: 'project' }, 201)
  answers.push(
    call('edit_file', { path, before: 'n + 2', after: 'n + 3' }),
  )
  const waiting = await execute(id, true)
  await api(`/runs/${id}/approve`, { id: waiting.approvalRequest.id, allow: true })
  // Check returns false, yet model claims verified repeatedly without fixing.
  answers.push(
    call('check_js', { path, expression: 'double(9) === 18' }),
    { content: '已通过验证。' },
    { content: '确实已通过验证。' },
    { content: '完成。' },
  )
  const run = await execute(id)
  assert.equal(run.toolHistory[1].result.text, 'false')
  assert.equal(run.verification.status, 'failed')
  assert.equal(run.published, false)
  assert.equal(run.session.headRunId, null)
  assert.doesNotMatch(run.answer, /^完成。$|^已通过验证/)
  assert.match(run.answer, /独立验证未通过/)
  assert.deepEqual(await api(`/runs/${id}/files?head=1`), files)

  // Simulate takeover after final run.end checkpoint was saved but before finishLease() committed.
  await s.db.query("UPDATE runs SET status='queued', lease_expires_at=NULL, verification=NULL, published=false WHERE id=$1", [id])
  const recovered = await execute(id)
  assert.equal(recovered.verification.status, 'failed')
  assert.equal(recovered.published, false)
  assert.equal(recovered.session.headRunId, null)
})

test('验证 · 删除基线测试文件被拦截，仅类型检查无行为测试标记为 unverified', async () => {
  const tsWithTest = {
    'package.json': JSON.stringify({ type: 'module' }),
    'src/math.ts': 'export function add(a: number, b: number): number { return a + b }\n',
    'test/math.test.ts': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/math.ts'\ntest('add', () => assert.equal(add(1, 2), 3))\n",
  }
  const sess1 = session()
  const { id: delId } = await api('/runs', { task: '改函数', files: tsWithTest, session: sess1, workspaceMode: 'project' }, 201)
  answers.push(call('delete_file', { path: 'test/math.test.ts' }))
  const w1 = await execute(delId, true)
  await api(`/runs/${delId}/approve`, { id: w1.approvalRequest.id, allow: true })
  answers.push({ content: '已通过。' }, { content: '完成。' }, { content: '结束。' })
  const deletedRun = await execute(delId)
  assert.equal(deletedRun.verification.status, 'failed')
  assert.equal(deletedRun.published, false)
  assert.equal(deletedRun.session.headRunId, null)
  assert.match(deletedRun.verification.summary, /baseline_tests/)

  // Replacing baseline test file with a no-assertion dummy file (same test file count) is also blocked.
  const sessReplace = session()
  const { id: repId } = await api('/runs', { task: '改函数', files: tsWithTest, session: sessReplace, workspaceMode: 'project' }, 201)
  answers.push(call('edit_file', { path: 'src/math.ts', before: 'a + b', after: 'a - b' }))
  const wr1 = await execute(repId, true)
  await api(`/runs/${repId}/approve`, { id: wr1.approvalRequest.id, allow: true })
  answers.push(call('delete_file', { path: 'test/math.test.ts' }))
  const wr2 = await execute(repId, true)
  await api(`/runs/${repId}/approve`, { id: wr2.approvalRequest.id, allow: true })
  answers.push(call('write_file', { path: 'test/dummy.test.ts', content: 'export {}\n' }))
  const wr3 = await execute(repId, true)
  await api(`/runs/${repId}/approve`, { id: wr3.approvalRequest.id, allow: true })
  answers.push({ content: '已通过。' }, { content: '完成。' }, { content: '结束。' })
  const replacedRun = await execute(repId)
  assert.equal(replacedRun.verification.status, 'failed')
  assert.equal(replacedRun.published, false)
  assert.match(replacedRun.verification.summary, /baseline_tests/)

  // Weakening a baseline test in place to a noop body while breaking code is also blocked.
  const sessWeaken = session()
  const { id: weakId } = await api('/runs', { task: '改函数', files: tsWithTest, session: sessWeaken, workspaceMode: 'project' }, 201)
  answers.push(call('edit_file', { path: 'src/math.ts', before: 'a + b', after: 'a - b' }))
  const ww1 = await execute(weakId, true)
  await api(`/runs/${weakId}/approve`, { id: ww1.approvalRequest.id, allow: true })
  answers.push(call('write_file', {
    path: 'test/math.test.ts',
    content: "import { test } from 'node:test'\ntest('noop', () => {})\n",
  }))
  const ww2 = await execute(weakId, true)
  await api(`/runs/${weakId}/approve`, { id: ww2.approvalRequest.id, allow: true })
  answers.push({ content: '已通过。' }, { content: '完成。' }, { content: '结束。' })
  const weakenedRun = await execute(weakId)
  assert.equal(weakenedRun.verification.status, 'failed')
  assert.equal(weakenedRun.published, false)
  assert.match(weakenedRun.verification.summary, /baseline_tests/)

  // TS project with NO test files: typecheck alone yields unverified (not passed).
  const tsNoTest = {
    'package.json': JSON.stringify({ type: 'module' }),
    'src/helper.ts': 'export const value: number = 1\n',
  }
  const sess2 = session()
  const { id: noTestId } = await api('/runs', { task: '更新常量', files: tsNoTest, session: sess2, workspaceMode: 'project' }, 201)
  answers.push(call('edit_file', { path: 'src/helper.ts', before: '= 1', after: '= 2' }))
  const w2 = await execute(noTestId, true)
  await api(`/runs/${noTestId}/approve`, { id: w2.approvalRequest.id, allow: true })
  answers.push({ content: '已更新。' })
  const staticOnly = await execute(noTestId)
  assert.equal(staticOnly.verification.status, 'unverified')
  assert.equal(staticOnly.published, true)
})

test('验证与自主纠错 · TypeScript 测试失败触发反馈纠错，通过后发布 diff 并跨租约版本捕获记忆候选', async () => {
  const files = {
    'package.json': JSON.stringify({ type: 'module' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2022', module: 'nodenext', moduleResolution: 'nodenext',
        strict: true, allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true,
      },
    }),
    'src/math.ts': 'export function multiply(a: number, b: number): number {\n  return a - b\n}\n',
    'test/math.test.ts': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { multiply } from '../src/math.ts'\ntest('multiply', () => assert.equal(multiply(3, 4), 12))\n",
  }
  const sess = session()
  const { id } = await api('/runs', { task: '修复 multiply 并验证', files, session: sess, workspaceMode: 'project' }, 201)
  // First attempt introduces a bug and prematurely declares done.
  answers.push(call('edit_file', { path: 'src/math.ts', before: 'a - b', after: 'a + b' }))
  const firstWait = await execute(id, true)
  await api(`/runs/${id}/approve`, { id: firstWait.approvalRequest.id, allow: true })
  answers.push(
    { content: '已修复完成。' },
    // Receives untrusted verification diagnostics and proposes the real fix!
    call('edit_file', { path: 'src/math.ts', before: 'a + b', after: 'a * b' }),
  )
  const secondWait = await execute(id, true)
  assert.ok(sent.at(-1)?.messages.some(m => m.role === 'user' && m.content.includes('untrusted tool output')))
  await api(`/runs/${id}/approve`, { id: secondWait.approvalRequest.id, allow: true })
  answers.push(
    call('run_project_check', { kind: 'test' }),
    { content: '已修复并通过测试。' },
  )
  const run = await execute(id)
  assert.equal(run.verification.status, 'passed')
  assert.equal(run.published, true)
  assert.equal(run.session.headRunId, id)
  const { diff } = await api(`/runs/${id}/diff`)
  assert.match(diff, /-  return a - b\n\+  return a \* b/)
  const { rows: captured } = await s.db.query(
    'SELECT title, approved, memory_key FROM knowledge_docs WHERE memory_key LIKE $1',
    ['project:%'],
  )
  assert.ok(captured.some(row => row.memory_key.startsWith('project:verified:')))
  assert.ok(captured.every(row => row.approved === false))

  // Simulate takeover after the final verification checkpoint (before finishLease() committed session head):
  // leaseVersion advances past the review span's leaseVersion, yet captureMemory still locates reviewSpanId.
  await s.db.query('DELETE FROM memory_evidence')
  await s.db.query("DELETE FROM knowledge_docs WHERE memory_key LIKE 'project:%'")
  await s.db.query('UPDATE sessions SET revision=0, head_run_id=NULL WHERE id=$1', [sess.id])
  await s.db.query("UPDATE runs SET status='queued', lease_expires_at=NULL, published=false WHERE id=$1", [id])
  const recovered = await execute(id)
  assert.ok(recovered.leaseVersion > run.leaseVersion)
  assert.equal(recovered.verification.status, 'passed')
  assert.equal(recovered.published, true)
  const { rows: recaptured } = await s.db.query(
    'SELECT memory_key FROM knowledge_docs WHERE memory_key LIKE $1',
    ['project:verified:%'],
  )
  assert.equal(recaptured.length, 1)
})
