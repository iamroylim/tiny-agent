import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { createLoopState } from '../../src/core/runtime.ts'
import { sampleFiles, sampleSumCode } from '../../src/llm/model.ts'
import {
  applyApproval, cancelRun, claimNextRun, finishLease, LeaseLostError, pauseRun, renewLease, resumeRun, submitRun,
} from '../../src/infra/db.ts'
import { commitCheckpoint, deleteOrphanObjects, readCheckpoint } from '../../src/infra/checkpoints.ts'
import { addDoc, addPrompt, approveDoc } from '../../src/domains/memory/knowledge.ts'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'
import { createApiServer } from '../../src/api/server.ts'
import { createLeaseSandbox } from '../../src/sandbox/lease-sandbox.ts'
import { traceDetail } from '../../src/observability/trace.ts'
import { readSettings, saveSettings } from '../../src/infra/settings.ts'
import { evaluate } from '../../src/observability/evals.ts'
import { RunExecutionStopped, runWithSandbox, startWorker } from '../../src/worker/worker.ts'

let s: Awaited<ReturnType<typeof connectLocalStorage>>
let dir: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiny-db-'))
  s = await connectLocalStorage(dir)
})
after(async () => {
  await s?.close()
  await rm(dir, { recursive: true, force: true })
})

test('zombie-worker · B 接管后，A 即使上传对象也无法切换指针', async () => {
  const { db, objectStore } = s
  const id = await submitRun(db, randomUUID(), 'fix', 'mock')
  const a = (await claimNextRun(db, 'A', 15000))!
  await renewLease(db, a, 15000)
  assert.equal(await claimNextRun(db, 'B', 15000), undefined)
  const loopState = { ...createLoopState(a.task, a.model), id, stepsUsed: 1 }
  await commitCheckpoint(db, objectStore, a, { loopState, files: { ...sampleFiles } })
  await db.query("UPDATE runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id])
  await assert.rejects(renewLease(db, a, 15000), LeaseLostError)
  const b = (await claimNextRun(db, 'B', 15000))!
  assert.equal(b.lease_version, 2)
  const checkpoint = await readCheckpoint(objectStore, b.checkpoint_path!)
  assert.equal(checkpoint.loopState.stepsUsed, 1)
  checkpoint.files = { 'sum.js': 'version B' }
  await commitCheckpoint(db, objectStore, b, checkpoint)
  await assert.rejects(commitCheckpoint(db, objectStore, a, { loopState, files: { 'sum.js': 'late A' } }), LeaseLostError)
  const row = (await db.query('SELECT checkpoint_path FROM runs WHERE id=$1', [id])).rows[0]
  assert.equal((await readCheckpoint(objectStore, row.checkpoint_path)).files['sum.js'], 'version B')
  console.log('A / lease v1 → B / lease v2 → A 提交被拒 → 当前内容 version B')
  await finishLease(db, b, 'done', 'ok')
  await db.query("UPDATE stored_objects SET created_at=now()-interval '2 hours' WHERE run_id=$1", [id])
  assert.equal(await deleteOrphanObjects(db, objectStore), 2)
  assert.equal((await readCheckpoint(objectStore, row.checkpoint_path)).files['sum.js'], 'version B')
})

test('object-failure · PUT 失败不前移指针，取消后当前 Worker 也无法提交', async () => {
  const { db, objectStore } = s
  const id = await submitRun(db, randomUUID(), 'fix', 'mock')
  const job = (await claimNextRun(db, 'only', 15000))!
  const value = { loopState: { ...createLoopState(job.task, job.model), id }, files: { ...sampleFiles } }
  await commitCheckpoint(db, objectStore, job, value)
  let attempts = 0
  const flaky = { ...objectStore, get: async (key: string) => {
    if (++attempts === 1) throw new Error('interrupted')
    return objectStore.get(key)
  } }
  assert.deepEqual(await readCheckpoint(flaky, job.checkpoint_path!), value)
  assert.equal(attempts, 2)
  const broken = { ...objectStore, put: async () => { throw new Error('unavailable') } }
  await assert.rejects(commitCheckpoint(db, broken, job, value), /unavailable/)
  assert.equal((await db.query('SELECT checkpoint_path FROM runs WHERE id=$1', [id])).rows[0].checkpoint_path, job.checkpoint_path)
  await cancelRun(db, id)
  await assert.rejects(finishLease(db, job, 'done', 'late'), LeaseLostError)
  console.log('对象上传失败 → 旧指针有效 → 用户取消 → 迟到的完成状态被拒')
})

test('handoff · 幂等提交、无 Redis、跨 Worker 审批、SSE 补读和便签版本控制', async t => {
  const server = createApiServer(s, 'mock').listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  let stop = startWorker(s, 'A')
  t.after(async () => { server.close(); server.closeAllConnections(); await stop() })
  const key = randomUUID()
  const url = 'http://127.0.0.1:' + addr.port
  const post = (path: string, body: object) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  })
  assert.equal((await post('/memory', { revision: 0, note: 'test note' })).status, 200)
  assert.equal((await post('/memory', { revision: 0, note: 'stale' })).status, 409)
  const requests = await Promise.all([1, 2].map(async () => (await post('/runs', { task: 'fix' })).json()))
  const { id } = requests[0]
  assert.ok(id && requests[1].id === id)
  assert.equal((await post('/runs', { task: 'other' })).status, 409)
  const path = '/runs/' + id
  async function until(status: string) {
    for (let i = 0; i < 100; i++) {
      const run = await (await fetch(url + path)).json()
      if (run.status === status) return run
      assert.notEqual(run.status, 'failed', JSON.stringify(run.events))
      await wait(100)
    }
    assert.fail('Timed out waiting for ' + status)
  }
  const first = await until('waiting')
  assert.equal(first.stepsUsed, 4)
  assert.equal(first.files['sum.js'], sampleSumCode)
  assert.equal(first.approvalRequest.before, sampleSumCode)
  assert.equal(first.approvalRequest.after, sampleSumCode.replace('a - b', 'a + b'))
  await stop()
  const checkpoint = (await s.db.query('SELECT checkpoint_path FROM runs WHERE id=$1', [id])).rows[0].checkpoint_path
  assert.equal((await readCheckpoint(s.objectStore, checkpoint)).loopState.sharedNote, 'test note')
  assert.equal((await post(path + '/approve', { id: 'old', allow: true })).status, 409)
  const decision = { id: first.approvalRequest.id, allow: true }
  assert.equal((await post(path + '/approve', decision)).status, 200)
  assert.equal((await post(path + '/approve', decision)).status, 409)
  stop = startWorker(s, 'B')
  const done = await until('done')
  assert.equal(done.stepsUsed, 6)
  assert.equal(done.leaseVersion, 2)
  assert.equal(done.usage.length, 6)
  assert.equal(done.files['sum.js'], sampleSumCode.replace('a - b', 'a + b'))
  assert.ok(done.events.some((e: { kind: string }) => e.kind === 'review'))
  await stop()
  const trace = await (await fetch(url + '/traces/' + id)).json()
  const kinds = trace.spans.map((v: { kind: string }) => v.kind)
  assert.equal(kinds.filter((k: string) => k === 'generation').length, 6)
  assert.equal(kinds.filter((k: string) => k === 'tool').length, 5)
  assert.equal(kinds.filter((k: string) => k === 'agent').length, 2)
  const ids = trace.spans.filter((s: { kind: string }) => s.kind === 'agent')
    .map(({ input }: { input: { sandboxId: string, closedAt: string } }) => {
      assert.ok(input.sandboxId && input.closedAt)
      return input.sandboxId
    })
  assert.notEqual(ids[0], ids[1])
  const tools = trace.spans.filter((s: { kind: string }) => s.kind === 'tool')
  assert.deepEqual(tools.map((s: { input: { sandboxId?: string } }) => s.input.sandboxId),
    [undefined, ids[0], ids[0], ids[1], ids[1]])
  assert.ok(kinds.includes('approval') && kinds.includes('review') && kinds.includes('retrieval'))
  assert.equal(trace.scores[0].value, 1)
  const last = done.events.at(-1).seq
  const sse = await fetch(url + path + '/events', { headers: { 'Last-Event-ID': String(last - 1) }, signal: AbortSignal.timeout(3000) })
  const reader = sse.body!.getReader()
  let stream = ''
  while (!stream.includes('data:')) stream += new TextDecoder().decode((await reader.read()).value)
  await reader.cancel()
  assert.match(stream, new RegExp('id: ' + last + '\\n'))
  assert.doesNotMatch(stream, /"kind":"queued"/)
  console.log('A 第 4 步等待 → 关闭 A → 单次批准 → B 第 6 步完成 → SSE 按序号补读')
})

test('promptfoo · 配置、每格 Trace、自动断言、人工评分和重读', async t => {
  const server = createApiServer(s, 'mock').listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port
  async function api(path: string, body?: object, expected = 200) {
    const res = await fetch(url + path, !body ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal(res.status, expected, path)
    return res.json()
  }
  const index = await (await fetch(url)).text()
  for (const asset of ['/runs.js', '/studio.js', '/studio.css', '/topology', '/execution.html']) {
    assert.ok(index.includes(asset))
    assert.equal((await fetch(url + asset)).status, 200)
  }
  assert.equal((await fetch(url + '/trace.js')).status, 200)
  assert.equal((await fetch(url + '/traces', { headers: { Origin: 'https://other.example' } })).status, 403)
  const { sample } = await api('/batches')
  await api('/batches', { config: 'bad' }, 400)
  await api('/batches', { config: sample.replace('mock:echo', 'local') }, 400)
  const { id } = await api('/batches', { config: sample })
  const { config, cells } = await api('/batches/' + id)
  assert.equal(config, sample)
  assert.deepEqual(cells.map((c: { grade: { score: number } }) => c.grade.score).sort(), [0, 0, 0.5, 1])
  assert.equal((await api('/batches')).batches[0].passed, 1)
  const cell = cells.find((c: { grade: { score: number } }) => c.grade.score === 0.5)
  const path = '/traces/' + cell.id
  const trace = await api(path)
  assert.equal(trace.batch, id)
  assert.equal(trace.status, 'failed')
  assert.deepEqual(trace.spans.map((v: { kind: string }) => v.kind).sort(), ['evaluator', 'generation'])
  assert.equal(trace.scores[0].value, 0.5)
  assert.equal(trace.spans.find((v: { kind: string }) => v.kind === 'generation').output, '{"TEXT":"HELLO"}')
  await api(path + '/score', { value: 1.1, comment: '' }, 400)
  await api(path + '/score', { value: 0.25, comment: '部分正确' })
  await api(path + '/score', { value: 0, comment: '键名错误' })
  assert.deepEqual((await api(path)).scores[1], { name: 'human', value: 0, comment: '键名错误' })
  const row = (await api('/traces')).find((t: { id: string }) => t.id === cell.id)
  assert.equal(row.tokens, null)
  assert.deepEqual(row.scores, { assertions: 0.5, human: 0 })
  console.log('2 个提示 × 2 个提供商 → 1 格全通过，另有 1 格只通过 JSON 格式检查')
})

test('retrieval · 只在提交时冻结已确认资料和提示版本', async () => {
  const { db } = s
  const docId = await addDoc(db, 'sum', '注意相消')
  const key = randomUUID()
  const id = await submitRun(db, key, 'sum', 'mock')
  const old = (await db.query('SELECT frozen_inputs FROM runs WHERE id=$1', [id])).rows[0].frozen_inputs
  assert.deepEqual(old.retrievedDocs, [])
  await approveDoc(db, docId)
  await addPrompt(db, '请复核')
  assert.equal(await submitRun(db, key, 'sum', 'mock'), id)
  const second = await submitRun(db, randomUUID(), 'sum', 'mock')
  const job = (await claimNextRun(db, 'lab', 15000))!
  assert.deepEqual(job.frozen_inputs, old)
  await cancelRun(db, id)
  const next = (await claimNextRun(db, 'lab', 15000))!
  assert.equal(next.id, second)
  assert.equal(next.frozen_inputs.retrievedDocs?.[0].id, docId)
  assert.equal(next.frozen_inputs.prompt?.version, old.prompt.version + 1)
  await cancelRun(db, second)
  console.log('旧任务沿用 v1 且无资料，新任务采用 v2 并命中 sum')
})

test('stream · 只转发即时文字，快照保留完整答案，Trace 记录模型用量', async t => {
  async function serve(server: Server) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.close(); server.closeAllConnections() })
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    return 'http://127.0.0.1:' + addr.port
  }
  const old = process.env.OLLAMA_BASE_URL
  t.after(() => {
    if (old === undefined) delete process.env.OLLAMA_BASE_URL
    else process.env.OLLAMA_BASE_URL = old
  })
  process.env.OLLAMA_BASE_URL = await serve(createServer((req, res) => {
    req.resume()
    res.write('{"message":{"content":"我看到了"},"done":false}\n')
    res.end('{"message":{"content":"加法"},"done":true,"prompt_eval_count":23,"eval_count":5}\n')
  }))
  const url = await serve(createApiServer(s, 'stub'))
  const id = await submitRun(s.db, randomUUID(), 'read', 'stub')
  const job = (await claimNextRun(s.db, 'lab', 15000))!
  const res = await fetch(url + '/runs/' + id + '/events', { signal: AbortSignal.timeout(5000) })
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  await runWithSandbox(s, job)
  let chunks = ''
  while (!chunks.includes('"chunk":"加法"')) {
    const part = await reader.read()
    assert.ok(!part.done)
    chunks += part.value
  }
  await reader.cancel()
  assert.equal(chunks.match(/event: delta/g)?.length, 2)
  const run = await (await fetch(url + '/runs/' + id)).json()
  assert.equal(run.answer, '我看到了加法')
  assert.ok(!run.events.some((e: { kind: string }) => e.kind === 'delta'))
  const trace = await (await fetch(url + '/traces/' + id)).json()
  assert.equal(trace.spans.find((v: { kind: string }) => v.kind === 'generation').tokens, 28)
  console.log('模拟 Ollama → 2 个 SSE 增量帧 → 1 个最终答案 → 28 个 Token')
})

test('sandbox-id · 同一认领只允许一个绑定，旧关闭回执不影响接管者', async t => {
  const { db, objectStore } = s
  const id = await submitRun(db, randomUUID(), 'read', 'mock')
  const a = (await claimNextRun(db, 'A', 15_000))!
  const call = { name: 'read_file', args: { path: 'sum.js' } }
  const callId = id + '/1'
  const loopState = { ...createLoopState(a.task, a.model), id, stepsUsed: 1, pendingToolCall: { id: callId, call } }
  await commitCheckpoint(db, objectStore, a, { loopState, files: { ...sampleFiles } })
  const input = { runId: id, leaseVersion: 1, callId, files: { ...sampleFiles }, call, approved: false }
  const first = createLeaseSandbox(db, a)
  const other = createLeaseSandbox(db, a)
  t.after(async () => { await Promise.all([first.close(), other.close()]) })
  await assert.rejects(first.execute({ ...input, runId: randomUUID() }), /mismatch/)
  await assert.rejects(first.execute({ ...input, callId: id + '/2' }), /mismatch/)
  const state = async () => (await db.query('SELECT sandbox_id,sandbox_closed_at FROM run_leases WHERE run_id=$1 ORDER BY lease_version', [id])).rows
  assert.equal((await state())[0].sandbox_id, null)
  assert.match((await first.execute(input)).result.text, /function sum\(a, b\) \{ return a - b \}/)
  await assert.rejects(other.execute(input), /binding mismatch/)
  await db.query("UPDATE runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id])
  const b = (await claimNextRun(db, 'B', 15_000))!
  const abort = new AbortController()
  const second = createLeaseSandbox(db, b, abort.signal)
  t.after(() => second.close())
  await assert.rejects(first.execute(input), LeaseLostError)
  await assert.rejects(second.execute(input), /mismatch/)
  const next = { ...input, leaseVersion: b.lease_version }
  assert.match((await second.execute(next)).result.text, /function sum\(a, b\) \{ return a - b \}/)
  await Promise.all([first.close(), first.close()])
  await assert.rejects(first.execute(input), /closed/)
  const rows = await state()
  assert.ok(rows[0].sandbox_closed_at)
  assert.equal(rows[1].sandbox_closed_at, null)
  assert.deepEqual(rows.map(r => r.sandbox_id), [first.id, second.id])
  assert.notEqual(first.id, second.id)
  abort.abort()
  await assert.rejects(second.execute(next), /abort/i)
  await second.close()
  assert.ok((await state())[1].sandbox_closed_at)
  await cancelRun(db, id)
  console.log('A 绑定 → 错误 ID 被拒 → B 接管并重建 → 迟到的 A 只能关闭自己的沙箱 → B 取消回收')
})

test('routing · 冻结候选，先登记再请求，两个 HTTP 请求只消耗一个决策步', async t => {
  const keys = ['TINY_ROUTES', 'OLLAMA_BASE_URL', 'OPENAI_BASE_URL']
  const previous = keys.map(k => process.env[k])
  t.after(() => keys.forEach((k, i) => {
    if (previous[i] === undefined) delete process.env[k]
    else process.env[k] = previous[i]
  }))
  const seen: string[] = []
  const states: string[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    seen.push(body.model)
    const { rows } = await s.db.query('SELECT route_tries FROM model_calls WHERE run_id=$1', [id])
    states.push(rows[0].route_tries.at(-1).outcome)
    if (req.url === '/api/chat') return res.writeHead(503).end()
    res.end(JSON.stringify({
      choices: [{ message: { content: '完成', reasoning_content: '思'.repeat(24_000) } }],
      usage: { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 6 } },
    }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  process.env.OPENAI_BASE_URL = process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:' + addr.port
  process.env.TINY_ROUTES = JSON.stringify({ code: [{ model: 'text', tools: false }, { model: 'primary', tools: true }, { model: 'openai:backup', tools: true }] })
  const key = randomUUID()
  const id = await submitRun(s.db, key, 'read', 'route:code')
  delete process.env.TINY_ROUTES
  assert.equal(await submitRun(s.db, key, 'read', 'route:code'), id)
  await assert.rejects(submitRun(s.db, randomUUID(), 'read', 'route:code'), /Invalid local model route/)
  process.env.TINY_ROUTES = JSON.stringify({ code: [{ model: 'unsuitable', tools: false }] })
  assert.equal(await submitRun(s.db, key, 'read', 'route:code'), id)
  const job = (await claimNextRun(s.db, 'B', 15_000))!
  await runWithSandbox(s, job)
  assert.deepEqual(seen, ['primary', 'backup'])
  assert.deepEqual(states, ['started', 'started'])
  const { rows } = await s.db.query('SELECT * FROM model_calls WHERE run_id=$1', [id])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].step, 1)
  assert.deepEqual(rows[0].route_tries.map((r: { http: number }) => r.http), [503, 200])
  assert.equal(rows[0].input_tokens, 12)
  assert.equal(rows[0].output_tokens, null)
  assert.equal(rows[0].cached_tokens, 8)
  assert.equal(rows[0].reasoning_tokens, 6)
  const { rows: [runRow] } = await s.db.query('SELECT answer FROM runs WHERE id=$1', [id])
  assert.equal(runRow.answer, '完成')
  const trace = await traceDetail(s.db, id)
  assert.equal(trace?.status, 'done')
  const span = trace?.spans.find((v: { kind: string }) => v.kind === 'generation')
  assert.equal(span?.name, 'openai:backup')
  assert.equal(span?.tokens, null)
  assert.equal(span?.output.truncated, undefined)
  assert.equal(span?.output.usage?.reasoning, 6)
  assert.equal(span?.output.routeTries?.length, 2)
  assert.equal('reasoning' in span?.output, false)
  assert.equal(trace?.spans.find((v: { kind: string }) => v.kind === 'agent')?.input.sandboxId, null)
  await assert.rejects(submitRun(s.db, randomUUID(), 'read', 'route:code'), /Invalid local model route/)
  assert.equal(await claimNextRun(s.db, 'C', 15_000), undefined)
  assert.equal(seen.length, 2)
  console.log('跳过纯文本模型 → Ollama 503 → 兼容端点 200 → 1 步、2 次尝试，缺失用量为未知')
})

test('routing · 评测矩阵按路由分行，实际模型与各次尝试进入 Trace', async t => {
  const keys = ['OPENAI_BASE_URL', 'TINY_ROUTES']
  const original = keys.map(k => process.env[k])
  t.after(() => keys.forEach((k, i) => {
    if (original[i] === undefined) delete process.env[k]
    else process.env[k] = original[i]
  }))
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const { model, messages } = JSON.parse(Buffer.concat(chunks).toString())
    if (messages[0].content === 'B' && model === 'first') return res.writeHead(429).end()
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:' + addr.port
  process.env.TINY_ROUTES = JSON.stringify({ test: ['openai:first', 'openai:second'].map(model => ({ model, tools: false })) })
  const batch = await evaluate(s.db, `prompts:
  - {label: A, text: A}
  - {label: B, text: B}
providers: [local]
tests:
  - description: local
    vars: {}
    assert: [{type: equals, value: ok}]`, 'route:test')
  const { rows } = await s.db.query(`SELECT c.provider,s.name,s.input FROM eval_results c
    JOIN trace_spans s ON c.id=s.trace_id WHERE c.batch_id=$1 AND s.kind='generation' ORDER BY c.label`, [batch])
  assert.deepEqual(rows.map(r => r.provider), ['route:test', 'route:test'])
  assert.deepEqual(rows.map(r => r.name), ['openai:first', 'openai:second'])
  assert.deepEqual(rows.map(r => r.input.routeTries.length), [1, 2])
})

test('routing · 取消和关闭 Worker 会中断模型，停机后可接管，取消后不能接管', { timeout: 10_000 }, async t => {
  const previous = process.env.OLLAMA_BASE_URL
  const server = createServer((req, res) => { req.resume(); res.writeHead(200).flushHeaders() })
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL
    else process.env.OLLAMA_BASE_URL = previous
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:' + addr.port
  for (const cancel of [false, true]) {
    const id = await submitRun(s.db, randomUUID(), 'read', 'stall')
    const request = once(server, 'request')
    const stop = startWorker(s, 'A', 60_000)
    t.after(stop)
    const [, response] = await request
    const closed = once(response, 'close', { signal: AbortSignal.timeout(2500) })
    if (cancel) {
      await cancelRun(s.db, id)
      s.eventBus.publishSignal(id, 'cancel')
      await closed
    }
    await stop()
    if (!cancel) await closed
    const { rows: [row] } = await s.db.query('SELECT status,steps_used FROM runs WHERE id=$1', [id])
    assert.equal(row.status, cancel ? 'cancelled' : 'queued')
    assert.equal(row.steps_used, 1)
    if (!cancel) {
      const b = (await claimNextRun(s.db, 'B', 15000))!
      assert.equal(b.lease_version, 2)
      assert.equal(b.steps_used, 1)
      await cancelRun(s.db, id)
    } else assert.equal(await claimNextRun(s.db, 'B', 15000), undefined)
  }
})

test('conversation · 打断、继续、批准、继承与撤销，历史证据不变', async t => {
  const server = createApiServer(s, 'mock').listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const url = 'http://127.0.0.1:' + addr.port + '/runs'
  const session = randomUUID()
  async function post(path: string, data: object, status = 200, key = randomUUID()) {
    const res = await fetch(url + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(data),
    })
    assert.equal(res.status, status, path)
    return res.json()
  }
  const get = async (id: string) => (await fetch(url + '/' + id)).json()
  const key = randomUUID()
  const submitRound = (revision: number, expected = 201, k = randomUUID(), permission = 'ask') =>
    post('', { task: 'fix', session: { id: session, revision }, permission }, expected, k)
  const { id } = await submitRound(0, 201, key)
  await post('/' + id + '/pause', { leaseVersion: 0 })
  assert.equal(await claimNextRun(s.db, 'A', 15000), undefined)
  await post('/' + id + '/resume', { leaseVersion: 0 })
  const a = (await claimNextRun(s.db, 'A', 15000))!
  await assert.rejects(runWithSandbox(s, a), RunExecutionStopped)
  const proposal = (await get(id)).approvalRequest
  assert.equal(proposal.id, id + '/4')
  await post('/' + id + '/pause', { leaseVersion: 1 })
  assert.equal((await get(id)).status, 'paused')
  await post('/' + id + '/approve', { id: proposal.id, allow: true }, 409)
  await submitRound(0, 409)
  await post('/' + id + '/resume', { leaseVersion: 1 })
  assert.equal((await get(id)).status, 'waiting')
  await post('/' + id + '/approve', { id: proposal.id, allow: true })
  const b = (await claimNextRun(s.db, 'B', 15000))!
  await post('/' + id + '/pause', { leaseVersion: 1 }, 409)
  await runWithSandbox(s, b)
  const timeline = await traceDetail(s.db, id)
  const waits: { kind: string, status: string, start: number, ms: number }[] = timeline!.spans.filter((span: { kind: string }) => ['pause', 'approval'].includes(span.kind))
  assert.deepEqual(waits.map(span => span.kind), ['pause', 'approval', 'pause', 'approval'])
  assert.ok(waits.every(span => span.status === 'closed'))
  assert.ok(waits.every((span, i) => i === 0 || span.start >= waits[i - 1].start + waits[i - 1].ms))
  const one = (await get(id)).session
  assert.equal(one.revision, 1)
  assert.match(one.files['sum.js'], /a \+ b/)
  assert.equal((await submitRound(0, 201, key)).id, id)
  await submitRound(0, 409)
  const { id: second } = await submitRound(1)
  await post('/' + id + '/undo', { revision: 1 }, 409)
  assert.equal((await get(second)).files['sum.js'], one.files['sum.js'])
  const c = (await claimNextRun(s.db, 'C', 15000))!
  assert.equal(c.steps_used, 0)
  assert.equal(c.approval_request, null)
  assert.equal(c.frozen_inputs.base?.conversationHistory[0].id, id)
  await runWithSandbox(s, c)
  const two = await get(second)
  assert.equal(two.session.conversationHistory.length, 2)
  assert.equal(two.answer, 'Verified existing sum.')
  await post('/' + second + '/undo', { revision: 2 })
  await post('/' + second + '/undo', { revision: 2 }, 409)
  assert.equal((await get(second)).session.headRunId, id)
  await post('/' + id + '/undo', { revision: 3 })
  const view = await get(id)
  assert.equal(view.status, 'done')
  assert.equal(view.files['sum.js'], one.files['sum.js'])
  assert.equal(view.session.files['sum.js'], sampleSumCode)
  assert.equal(view.session.conversationHistory.length, 0)
  assert.equal(view.session.revision, 4)
  const { id: third } = await submitRound(4, 201, randomUUID(), 'read-only')
  const d = (await claimNextRun(s.db, 'D', 15000))!
  await runWithSandbox(s, d)
  const denied = await get(third)
  assert.equal(denied.approvalRequest, null)
  assert.equal(denied.files['sum.js'], sampleSumCode)
  assert.match(denied.answer, /read-only/)
  assert.deepEqual(denied.session.conversationHistory.map((m: { id: string }) => m.id), [third])
  console.log('R/4 打断后仍需原审批 → 新轮看到加号 → 两次撤销回到减号 → 只读模式拒绝修改')
})

test('conversation · 打断中的旧 Worker 不能发布，恢复不退还预算', async () => {
  const { db, objectStore } = s
  const id = await submitRun(db, randomUUID(), 'read', 'mock')
  const a = (await claimNextRun(db, 'A', 15000))!
  const loopState = { ...createLoopState(a.task, a.model), id, stepsUsed: 1 }
  await commitCheckpoint(db, objectStore, a, { loopState, files: { ...sampleFiles } })
  await pauseRun(db, id, 1)
  await assert.rejects(commitCheckpoint(db, objectStore, a, { loopState, files: { 'sum.js': 'late' } }), LeaseLostError)
  await resumeRun(db, id, 1)
  const b = (await claimNextRun(db, 'B', 15000))!
  assert.deepEqual([b.lease_version, b.steps_used], [2, 1])
  assert.equal((await readCheckpoint(objectStore, b.checkpoint_path!)).files['sum.js'], sampleSumCode)
  await cancelRun(db, id)
})

test('settings · 配置校验、版本冲突、原审批接管和新任务权限', async t => {
  const server = createApiServer(s, 'mock').listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const url = 'http://127.0.0.1:' + addr.port
  const get = async (path: string) => (await fetch(url + path)).json()
  const post = async (path: string, data: object, status = 200, key = randomUUID()) => {
    const res = await fetch(url + path, {
      method: 'POST', body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    })
    assert.equal(res.status, status, path)
    return res.json()
  }
  assert.equal((await fetch(url + '/runtime.js')).status, 200)
  const { revision, config, defaults } = await get('/runtime')
  assert.deepEqual(config, defaults)
  assert.equal(config.maxSteps, 12)
  for (const patch of [{ maxSteps: 0 }, { maxSteps: 25 }, { maxSteps: 1.5 }, { repeatLimit: 1 }, { stallLimit: 7 },
    { systemPrompt: '  ' }, { systemPrompt: 'x\0x' }, { systemPrompt: 'x'.repeat(4001) }, { enabledTools: ['read_file', 'read_file'] },
    { enabledTools: ['shell'] }, { permission: 'auto' }, { env: {} }]) {
    await post('/runtime', { revision, config: { ...config, ...patch } }, 400)
  }
  const key = randomUUID()
  const task = { task: 'fix', runtimeRevision: revision }
  const { id } = await post('/runs', task, 201, key)
  const next = async () => (await claimNextRun(s.db, 'worker', 15000))!
  await assert.rejects(runWithSandbox(s, await next()), RunExecutionStopped)
  const { approvalRequest } = await get('/runs/' + id)
  const locked = { ...config, permission: 'read-only', systemPrompt: 'Report findings only.' }
  const saved = await post('/runtime', { revision, config: locked })
  assert.equal(saved.revision, revision + 1)
  await post('/runtime', { revision, config }, 409)
  await post('/runs', task, 409)
  assert.equal((await post('/runs', task, 201, key)).id, id)
  await post('/runs/' + id + '/approve', { id: approvalRequest.id, allow: true })
  await runWithSandbox(s, await next())
  const original = await get('/runs/' + id)
  assert.equal(original.runtime.revision, revision)
  assert.equal(original.runtime.systemPrompt, config.systemPrompt)
  assert.equal(original.status, 'done')
  assert.match(original.files['sum.js'], /a \+ b/)
  const readonly = await post('/runs', { task: 'fix', permission: 'ask' }, 201)
  await runWithSandbox(s, await next())
  const denied = await get('/runs/' + readonly.id)
  assert.equal(denied.runtime.systemPrompt, locked.systemPrompt)
  assert.equal(denied.permission, 'read-only')
  assert.ok(!denied.runtime.enabledTools.includes('edit_file'))
  assert.equal(denied.approvalRequest, null)
  assert.equal(denied.files['sum.js'], sampleSumCode)
  assert.match(denied.answer, /read-only/)
  const limited = await post('/runtime', { revision: saved.revision, config: { ...config, maxSteps: 3 } })
  const short = await post('/runs', { task: 'fix' }, 201)
  const disabled = await post('/runtime', { revision: limited.revision, config: { ...config, enabledTools: [] } })
  await runWithSandbox(s, await next())
  const result = await get('/runs/' + short.id)
  assert.deepEqual([result.status, result.stepsUsed, result.approvalRequest], ['failed', 3, null])
  assert.match(result.answer, /3-step limit/)
  const empty = await post('/runs', { task: 'fix' }, 201)
  await runWithSandbox(s, await next())
  const without = await get('/runs/' + empty.id)
  assert.deepEqual(without.runtime.enabledTools, [])
  assert.match(without.answer, /disabled/)
  assert.equal((await s.db.query('SELECT sandbox_id FROM run_leases WHERE run_id=$1', [empty.id])).rows[0].sandbox_id, null)
  await post('/runtime', { revision: disabled.revision, config: defaults })
  console.log('v0 审批接管 → v1 只读 → v2 第 3 步停止 → v3 禁用工具，不启动沙箱')
})

test('settings · 真实 Worker 请求沿用原系统提示，拒绝模型返回的未授权编辑', async t => {
  const previous = process.env.OPENAI_BASE_URL
  const requests: { messages: { role: string, content: string }[], tools: { function: { name: string } }[] }[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    const edit = { name: 'edit_file', arguments: JSON.stringify({ path: 'sum.js', before: 'a - b', after: 'a + b' }) }
    const message = requests.length === 1
      ? { tool_calls: [{ id: 'call1', type: 'function', function: edit }] } : { content: 'No change.' }
    res.end(JSON.stringify({ choices: [{ message }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
    if (previous === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = previous
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:' + addr.port
  const { revision, config } = await readSettings(s.db)
  const systemPrompt = 'Explain the checks. Do not edit.'
  const saved = await saveSettings(s.db, { revision, config: { ...config, systemPrompt, enabledTools: ['read_file', 'edit_file'] } })
  const id = await submitRun(s.db, randomUUID(), 'Inspect sum', 'openai:test', undefined, 'read-only')
  await saveSettings(s.db, { revision: saved.revision, config })
  await runWithSandbox(s, (await claimNextRun(s.db, 'worker', 15000))!)
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.deepEqual(request.messages[0], { role: 'system', content: systemPrompt })
    assert.deepEqual(request.tools.map(tool => tool.function.name), ['read_file'])
    assert.ok(request.messages.some(m => m.role === 'user' && m.content.includes('Inspect sum')))
  }
  assert.equal(JSON.parse(requests[1].messages.at(-1)!.content).status, 'denied')
  const row = (await s.db.query('SELECT checkpoint_path,approval_request FROM runs WHERE id=$1', [id])).rows[0]
  assert.equal(row.approval_request, null)
  assert.equal((await readCheckpoint(s.objectStore, row.checkpoint_path)).files['sum.js'], sampleSumCode)
})

test('stream · 迟订阅和重连用整段前缀接续，数据库游标只补事件', async t => {
  const api = createApiServer(s, 'stub').listen(0, '127.0.0.1')
  t.after(() => { api.close(); api.closeAllConnections() })
  await once(api, 'listening')
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  const id = await submitRun(s.db, randomUUID(), 'stream', 'stub')
  const job = (await claimNextRun(s.db, 'stream-worker', 15000))!
  assert.equal(job.id, id)
  const path = 'http://127.0.0.1:' + address.port + '/runs/' + id
  const seq = (await s.db.query('SELECT max(seq) AS cursor FROM run_events WHERE run_id=$1', [id])).rows[0].cursor
  async function open(cursor: number) {
    const response = await fetch(path + '/events', { headers: { 'Last-Event-ID': String(cursor) }, signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let bytes = ''
    return {
      close: () => reader.cancel(),
      async next() {
        for (;;) {
          const end = bytes.indexOf('\n\n')
          if (end >= 0) {
            const event = bytes.slice(0, end)
            bytes = bytes.slice(end + 2)
            if (event.startsWith(':')) continue
            return event
          }
          const { done, value } = await reader.read()
          assert.equal(done, false)
          bytes += value
        }
      },
    }
  }
  const emit = (chunk: string) => s.eventBus.publishTextDelta(id, job.lease_version, chunk, 1, 1)
  const emitThinking = (chunk: string) => s.eventBus.publishThinkingDelta(id, job.lease_version, chunk, 1, 1)
  function checkFrame(event: string, chunk: string, replace: boolean, kind: 'delta' | 'thinking' = 'delta') {
    const prefix = `event: ${kind}\ndata: `
    assert.ok(event.startsWith(prefix), `expected ${kind}, got: ${event}`)
    assert.deepEqual(JSON.parse(event.slice(prefix.length)), { leaseVersion: job.lease_version, chunk, step: 1, routeTry: 1, replace })
  }
  emitThinking('思考')
  emit('首')
  emit('段')
  const first = await open(seq)
  checkFrame(await first.next(), '思考', true, 'thinking')
  checkFrame(await first.next(), '首段', true, 'delta')
  emitThinking('中')
  checkFrame(await first.next(), '中', false, 'thinking')
  emit('和')
  checkFrame(await first.next(), '和', false, 'delta')
  await first.close()
  emit('中段')
  const again = await open(seq)
  checkFrame(await again.next(), '思考中', true, 'thinking')
  checkFrame(await again.next(), '首段和中段', true, 'delta')
  emit('。')
  checkFrame(await again.next(), '。', false, 'delta')
  await again.close()
  // Large thinking preview (>16 KiB write buffer) must not loop on drain or starve delta catch-up.
  const bulkThought = '思'.repeat(43_000)
  emitThinking(bulkThought)
  const large = await open(seq)
  checkFrame(await large.next(), '思考中' + bulkThought, true, 'thinking')
  checkFrame(await large.next(), '首段和中段。', true, 'delta')
  await large.close()
  await finishLease(s.db, job, 'done', '首段和中段。')
  const ended = await open(seq)
  const message = await ended.next()
  assert.match(message, /^id: \d+\ndata: .*"kind":"done"/)
  await ended.close()
  const run = await (await fetch(path)).json()
  assert.equal(run.answer, '首段和中段。')
  assert.ok(run.events.every((e: { kind: string }) => e.kind !== 'delta' && e.kind !== 'thinking'))
})

test('partial-indexes · 活跃任务队列与租约扫描存在部分索引', async () => {
  const { rows } = await s.db.query(
    `SELECT indexname, indexdef FROM pg_indexes WHERE tablename='runs'
     AND indexname IN ('runs_queued_idx', 'runs_running_lease_idx') ORDER BY indexname`,
  )
  assert.equal(rows.length, 2)
  assert.match(rows[0].indexdef, /WHERE \(status = 'queued'::text\)/)
  assert.match(rows[1].indexdef, /WHERE \(status = 'running'::text\)/)
})

test('lease-headroom · 本地租约余量不足时在上传对象前快速失败', async () => {
  const { db, objectStore } = s
  const id = await submitRun(db, randomUUID(), 'fix', 'mock')
  const job = (await claimNextRun(db, 'tight-lease', 15000))!
  job.leaseDeadlineMs = Date.now() + 500
  let uploaded = false
  const spy = { ...objectStore, put: async (key: string, data: Buffer) => { uploaded = true; return objectStore.put(key, data) } }
  const loopState = { ...createLoopState(job.task, job.model), id, stepsUsed: 1 }
  await assert.rejects(commitCheckpoint(db, spy, job, { loopState, files: { ...sampleFiles } }), LeaseLostError)
  assert.equal(uploaded, false)
  await cancelRun(db, id)
})

test('worker-concurrency · 单 Worker 多槽位可并行执行多个任务', { timeout: 10_000 }, async t => {
  const previous = process.env.OLLAMA_BASE_URL
  let inflight = 0
  let peak = 0
  const pending: Array<() => void> = []
  const server = createServer((req, res) => {
    req.resume()
    inflight++
    peak = Math.max(peak, inflight)
    const finish = () => {
      inflight--
      res.end('{"message":{"content":"ok"},"done":true,"prompt_eval_count":5,"eval_count":2}\n')
    }
    pending.push(finish)
    if (pending.length === 2) while (pending.length) pending.shift()!()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL
    else process.env.OLLAMA_BASE_URL = previous
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:' + addr.port
  const a = await submitRun(s.db, randomUUID(), 'first', 'stub')
  const b = await submitRun(s.db, randomUUID(), 'second', 'stub')
  const stop = startWorker(s, 'concurrent-worker', 15000, { concurrency: 2, pollMs: 100, jitterMs: 50 })
  t.after(stop)
  for (let i = 0; i < 60; i++) {
    const { rows } = await s.db.query('SELECT status FROM runs WHERE id = ANY($1::uuid[])', [[a, b]])
    if (rows.every((r: { status: string }) => r.status === 'done')) break
    await wait(50)
  }
  await stop()
  const { rows } = await s.db.query('SELECT status FROM runs WHERE id = ANY($1::uuid[])', [[a, b]])
  assert.deepEqual(rows.map((r: { status: string }) => r.status), ['done', 'done'])
  assert.equal(peak, 2)
})

test('stuck-object-io · 挂起的对象读取会被限时中断并允许停机或接管，不会无限续租', { timeout: 10_000 }, async t => {
  const { db, objectStore } = s
  const id = await submitRun(db, randomUUID(), 'fix', 'mock')
  // Advance to waiting so the run has a real checkpoint snapshot in object storage.
  await assert.rejects(runWithSandbox(s, (await claimNextRun(db, 'seed', 15_000))!), RunExecutionStopped)
  const { rows: [waiting] } = await db.query('SELECT approval_request FROM runs WHERE id=$1', [id])
  await applyApproval(db, id, { id: waiting.approval_request.id, allow: true })

  // 1. A hung objectStore.get that ignores AbortSignal is still aborted immediately on graceful worker stop.
  const readStarted = Promise.withResolvers<void>()
  const releaseHang = Promise.withResolvers<void>()
  const hungObjects = {
    ...objectStore,
    async get(key: string) {
      readStarted.resolve()
      await releaseHang.promise
      return objectStore.get(key)
    },
  }
  const stopHung = startWorker({ ...s, objectStore: hungObjects }, 'hung-worker', 2000, { pollMs: 50, jitterMs: 0, objectTimeoutMs: 5000 })
  await readStarted.promise
  const stopStarted = Date.now()
  await stopHung()
  releaseHang.resolve()
  assert.ok(Date.now() - stopStarted < 1500, 'worker stop should not wait for hung object I/O')
  const { rows: [afterStop] } = await db.query('SELECT status FROM runs WHERE id=$1', [id])
  assert.equal(afterStop.status, 'queued')

  // 2. Without stop(), objectTimeoutMs bounds the hung read so lease renewal stops and another worker takes over.
  const readStarted2 = Promise.withResolvers<void>()
  const releaseHang2 = Promise.withResolvers<void>()
  const hungOnce = {
    ...objectStore,
    async get(key: string) {
      readStarted2.resolve()
      await releaseHang2.promise
      return objectStore.get(key)
    },
  }
  const stopTimeout = startWorker({ ...s, objectStore: hungOnce }, 'timeout-worker', 600, { pollMs: 5000, jitterMs: 0, objectTimeoutMs: 150 })
  t.after(async () => {
    releaseHang2.resolve()
    await stopTimeout()
  })
  await readStarted2.promise
  // Wait past objectTimeoutMs (150ms) + leaseMs (600ms) while timeout-worker stays alive:
  // lease must NOT be renewed while object I/O timed out, so healthy-worker can take over!
  await wait(850)
  const recovered = await claimNextRun(db, 'healthy-worker', 15_000)
  assert.equal(recovered?.id, id)
  await runWithSandbox(s, recovered!)
  const { rows: [done] } = await db.query('SELECT status, verification FROM runs WHERE id=$1', [id])
  assert.equal(done.status, 'done')
  assert.equal(done.verification.status, 'passed')
  releaseHang2.resolve()
  await stopTimeout()
})

test('wall-clock-budget · 慢检查点读取与写入受 maxWallMs 约束并计入预算', { timeout: 10_000 }, async () => {
  const { db, objectStore } = s
  // 1. Slow checkpoint write is aborted at maxWallMs (1000ms) even when objectTimeoutMs is 5000ms.
  const writeId = await submitRun(db, randomUUID(), 'fix', 'mock')
  await db.query(
    `UPDATE runs SET frozen_inputs = jsonb_set(frozen_inputs, '{runtime,config,budget,maxWallMs}', '1000'::jsonb, true) WHERE id=$1`,
    [writeId],
  )
  const slowPut = {
    ...objectStore,
    async put(key: string, data: Buffer, signal?: AbortSignal) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 4000)
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
      })
      return objectStore.put(key, data, signal)
    },
  }
  const writeJob = (await claimNextRun(db, 'wall-write-worker', 15_000))!
  assert.equal(writeJob.id, writeId)
  const writeStarted = Date.now()
  await runWithSandbox({ ...s, objectStore: slowPut }, writeJob, undefined, { objectTimeoutMs: 5000 })
  assert.ok(Date.now() - writeStarted < 2500, 'checkpoint write should abort at maxWallMs')
  const { rows: [writeFailed] } = await db.query('SELECT status, answer, published FROM runs WHERE id=$1', [writeId])
  assert.equal(writeFailed.status, 'failed')
  assert.equal(writeFailed.published, false)
  assert.match(writeFailed.answer, /wall-clock run budget/)

  // 2. Slow setup checkpoint read enforces remaining maxWallMs (1000ms - 900ms prior elapsed = 100ms).
  const readId = await submitRun(db, randomUUID(), 'fix', 'mock')
  await assert.rejects(runWithSandbox(s, (await claimNextRun(db, 'seed-wall', 15_000))!), RunExecutionStopped)
  const { rows: [waiting] } = await db.query('SELECT approval_request FROM runs WHERE id=$1', [readId])
  await applyApproval(db, readId, { id: waiting.approval_request.id, allow: true })
  await db.query(
    `UPDATE runs SET elapsed_ms = 900,
      frozen_inputs = jsonb_set(frozen_inputs, '{runtime,config,budget,maxWallMs}', '1000'::jsonb, true) WHERE id=$1`,
    [readId],
  )
  const slowGet = {
    ...objectStore,
    async get(key: string, signal?: AbortSignal) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 4000)
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
      })
      return objectStore.get(key, signal)
    },
  }
  const readJob = (await claimNextRun(db, 'wall-read-worker', 15_000))!
  assert.equal(readJob.id, readId)
  const readStarted = Date.now()
  await runWithSandbox({ ...s, objectStore: slowGet }, readJob, undefined, { objectTimeoutMs: 5000 })
  assert.ok(Date.now() - readStarted < 600, 'setup checkpoint read should enforce remaining wall-clock budget (100ms)')
  const { rows: [readFailed] } = await db.query('SELECT status, answer, published FROM runs WHERE id=$1', [readId])
  assert.equal(readFailed.status, 'failed')
  assert.equal(readFailed.published, false)
  assert.match(readFailed.answer, /wall-clock run budget/)

  // 3. Slow checkpoint upload before approval persists upload duration into runs.elapsed_ms.
  const approvalId = await submitRun(db, randomUUID(), 'fix', 'mock')
  await db.query(
    `UPDATE runs SET frozen_inputs = jsonb_set(frozen_inputs, '{runtime,config,budget,maxWallMs}', '3000'::jsonb, true) WHERE id=$1`,
    [approvalId],
  )
  let putCount = 0
  const delayedApprovalPut = {
    ...objectStore,
    async put(key: string, data: Buffer, signal?: AbortSignal) {
      putCount++
      // Delay the final upload right before entering waiting for approval.
      if (putCount === 8) await wait(400)
      return objectStore.put(key, data, signal)
    },
  }
  await assert.rejects(
    runWithSandbox({ ...s, objectStore: delayedApprovalPut }, (await claimNextRun(db, 'upload-wall-worker', 15_000))!),
    RunExecutionStopped,
  )
  const { rows: [waitingRow] } = await db.query('SELECT status, elapsed_ms FROM runs WHERE id=$1', [approvalId])
  assert.equal(waitingRow.status, 'waiting')
  assert.ok(waitingRow.elapsed_ms >= 350, `expected persisted elapsed_ms to include 400ms upload, got ${waitingRow.elapsed_ms}`)
  await cancelRun(db, approvalId)
})
