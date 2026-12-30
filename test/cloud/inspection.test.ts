import assert from 'node:assert/strict'
import { before, after, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'
import { applyApproval, cancelRun, claimNextRun, resumeRun, submitRun, undoSessionHead } from '../../src/infra/db.ts'
import { RunExecutionStopped, runWithSandbox } from '../../src/worker/worker.ts'
import { createApiServer } from '../../src/api/server.ts'
import { defaults, readSettings, saveSettings } from '../../src/infra/settings.ts'
import { recordSpan, traceDetail } from '../../src/observability/trace.ts'
import { transaction } from '../../src/infra/transaction.ts'
import { loadConversationHistory } from '../../src/infra/sessions.ts'
import { deleteOrphanObjects, readCheckpoint, saveModelInput } from '../../src/infra/checkpoints.ts'
import { sampleFiles, sampleSumCode } from '../../src/llm/model.ts'

let services: Awaited<ReturnType<typeof connectLocalStorage>>, dir: string, server: Server, url: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiny-inspect-'))
  services = await connectLocalStorage(dir)
  server = createApiServer(services, 'mock').listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  url = 'http://127.0.0.1:' + address.port
})
after(async () => {
  server.close(); server.closeAllConnections()
  await services.close()
  await rm(dir, { recursive: true, force: true })
})
async function read(id: string) {
  const r = await fetch(url + '/runs/' + id)
  assert.equal(r.status, 200)
  return r.json()
}
async function next(name: string) {
  const job = await claimNextRun(services.db, name, 15000)
  assert.ok(job)
  return job
}
async function waiting(name: string) {
  await assert.rejects(runWithSandbox(services, await next(name)), RunExecutionStopped)
}
async function configure(config: typeof defaults) {
  const { revision } = await readSettings(services.db)
  await saveSettings(services.db, { revision, config })
}
test('step · every tool result is durable before pause, including per-call approval and child spans', async () => {
  const { db } = services
  await configure({ ...defaults, enabledTools: [...defaults.enabledTools, 'update_plan', 'delegate_agents'], askTools: ['delegate_agents'] })
  const id = await submitRun(db, randomUUID(), 'repair', 'mock', undefined, 'ask', undefined, 'pause-after-tool')
  await waiting('plan')
  const first = await read(id)
  assert.deepEqual([first.status, first.stepsUsed, first.toolHistory[0].call.name], ['paused', 1, 'update_plan'])
  assert.equal(first.leases[0].outcome, 'paused')
  await resumeRun(db, id, first.leaseVersion, { pauseAfterTool: true })
  await waiting('proposal')
  const second = await read(id)
  assert.equal(second.approvalRequest.tool, 'delegate_agents')
  await applyApproval(db, id, { id: second.approvalRequest.id, allow: true })
  await waiting('delegation')
  const receipt = await read(id)
  assert.deepEqual([receipt.stepsUsed, receipt.status, receipt.toolHistory[1].result.status], [2, 'paused', 'ok'])
  assert.equal(JSON.parse(receipt.toolHistory[1].result.text).children.length, 2)
  const context = await read(id + '/context/2')
  assert.ok(context.report.after < context.report.limit)
  assert.ok(context.messages.some((m: { content: string }) => m.content?.includes('revision')))
  const trace = await traceDetail(db, id)
  assert.ok(trace?.spans.some((s: { parent: string }) => s.parent === 'lease-3/t2'))
  await cancelRun(db, id)
  await configure(defaults)
})

test('handoff · lost lease after one committed result, next lease resumes, storage failure blocks approval only', async () => {
  const { db, objectStore } = services
  const id = await submitRun(db, randomUUID(), 'fix', 'mock', undefined, 'ask', undefined, 'expire-first-lease')
  await waiting('expired')
  await waiting('takeover')
  const run = await read(id)
  assert.deepEqual([run.status, run.stepsUsed, run.leases[0].outcome, run.leases[1].worker], ['waiting', 4, 'expired', 'takeover'])
  assert.equal(run.toolHistory.filter((t: { id: string }) => t.id === id + '/1').length, 1)
  const original = objectStore.get
  objectStore.get = async () => { throw new Error('storage offline') }
  try {
    const unavailable = await read(id)
    assert.equal(unavailable.filesUnavailable, true)
    assert.equal(unavailable.files, null)
    assert.equal(unavailable.approvalRequest.id, run.approvalRequest.id)
    assert.ok(unavailable.events.length)
    const decide = (allow: boolean) => fetch(url + '/runs/' + id + '/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: run.approvalRequest.id, allow }),
    })
    assert.equal((await decide(true)).status, 503)
    assert.equal((await decide(false)).status, 200)
  } finally { objectStore.get = original }
  await runWithSandbox(services, await next('deny'))
  const denied = await read(id)
  assert.equal(denied.files['sum.js'], sampleSumCode)
  assert.equal(denied.toolHistory.at(-1).result.status, 'denied')
})

test('session · published parent chain keeps long answers, excludes the undone branch and avoids quadratic row copies', async () => {
  const { db } = services
  const session = randomUUID()
  await db.query("INSERT INTO sessions(id,workspace_mode,initial_files) VALUES($1,'demo',$2)", [session, sampleFiles])
  let head: string | null = null
  const ids: string[] = []
  for (let n = 0; n < 16; n++) {
    const id = randomUUID()
    await db.query(`INSERT INTO runs(id,idempotency_key,session_id,parent_run_id,task,model,shared_note,status,answer,checkpoint_path)
      VALUES($1,$2,$3,$4,$5,'mock','','done',$6,'fixture')`, [id, randomUUID(), session, head, 'question ' + n, '长'.repeat(1800) + n])
    ids.push(id); head = id
  }
  await db.query('UPDATE sessions SET revision=16,head_run_id=$2 WHERE id=$1', [session, head])
  await undoSessionHead(db, head!, 16)
  const history = await loadConversationHistory(db, session, ids[14])
  assert.deepEqual(history.map(m => m.id), ids.slice(0, 15))
  assert.ok(history[0].answer.length > 1000)
  const id = await submitRun(db, randomUUID(), 'branch', 'mock', { id: session, revision: 17 })
  const row = (await db.query('SELECT frozen_inputs FROM runs WHERE id=$1', [id])).rows[0]
  assert.deepEqual(row.frozen_inputs.base.conversationHistory, [])
  const job = await next('new-branch')
  assert.deepEqual(job.frozen_inputs.base?.conversationHistory, history)
  await cancelRun(db, id)
})

test('optional trace · invalid Unicode and conflicting spans do not poison the authoritative transaction', async () => {
  const { db } = services
  const trace = randomUUID()
  await transaction(db, async tx => {
    const entry = { id: 'example', name: 'test', kind: 'tool', status: 'ok', start: Date.now(), ms: 1, input: 'x\0y', output: 'z\ud800' }
    await recordSpan(tx, trace, entry)
    await recordSpan(tx, trace, entry)
    assert.equal((await tx.query('SELECT 1 AS value')).rows[0].value, 1)
  })
  const row = (await db.query('SELECT input,output FROM trace_spans WHERE trace_id=$1', [trace])).rows[0]
  assert.deepEqual(row, { input: 'x\uFFFDy', output: 'z\uFFFD' })
})

test('isolated shell · Worker requires exact approval, rebuilds the disposable copy and verifies before publication',
  { skip: process.platform !== 'darwin' || process.getuid?.() === 0 }, async t => {
    const { db, objectStore } = services
    const saved = { url: process.env.OPENAI_BASE_URL, sandbox: process.env.TINY_SANDBOX_PROVIDER }
    const command = "printf '%s\\n' 'function sum(a,b) { return a + b }' > sum.js"
    let n = 0
    const endpoint = createServer(async (req, res) => {
      for await (const _ of req) { /* drain request */ }
      const message = ++n === 1 ? { tool_calls: [{ id: 'exec', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command }) } }] } : { content: 'verified' }
      res.end(JSON.stringify({ choices: [{ message }] }))
    }).listen(0, '127.0.0.1')
    await once(endpoint, 'listening')
    t.after(async () => {
      endpoint.close(); endpoint.closeAllConnections()
      if (saved.url === undefined) delete process.env.OPENAI_BASE_URL
      else process.env.OPENAI_BASE_URL = saved.url
      if (saved.sandbox === undefined) delete process.env.TINY_SANDBOX_PROVIDER
      else process.env.TINY_SANDBOX_PROVIDER = saved.sandbox
      await configure(defaults)
    })
    const addr = endpoint.address()
    assert.ok(addr && typeof addr === 'object')
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:' + addr.port
    process.env.TINY_SANDBOX_PROVIDER = 'seatbelt'
    await configure({ ...defaults, enabledTools: ['run_shell'] })
    const session = { id: randomUUID(), revision: 0 }
    const id = await submitRun(db, randomUUID(), 'repair', 'openai:test', session)
    await waiting('propose')
    const proposal = await read(id)
    assert.equal(proposal.files['sum.js'], sampleSumCode)
    assert.equal(proposal.approvalRequest.after, command)
    await applyApproval(db, id, { id: proposal.approvalRequest.id, allow: true })
    const job = await next('approved')
    await runWithSandbox(services, job)
    assert.match((await readCheckpoint(objectStore, job.checkpoint_path!)).files['sum.js'], /a \+ b/)
    assert.equal((await read(id)).session.headRunId, id)
    assert.equal(n, 2)
  })

test('memory · two corrections race, the losing transaction cannot re-enable a superseded record', async () => {
  const { db } = services
  const { addDoc, approveDoc } = await import('../../src/domains/memory/knowledge.ts')
  const { reviewMemory, proposeCorrection } = await import('../../src/domains/memory/long-memory.ts')
  const old = await addDoc(db, 'SDK', 'v1')
  await approveDoc(db, old)
  const a = await proposeCorrection(db, old, 1, 'v2-A')
  const b = await proposeCorrection(db, old, 1, 'v2-B')
  assert.equal(await approveDoc(db, a.id), false)
  const results = await Promise.allSettled([reviewMemory(db, a.id, 0, 'approve'), reviewMemory(db, b.id, 0, 'approve')])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const { rows } = await db.query("SELECT id FROM knowledge_docs WHERE title='SDK' AND approved")
  assert.equal(rows.length, 1)
  assert.notEqual(rows[0].id, old)
})

test('inspector · large payloads live in objects, GC retains the model call pointer and cleans replaced versions', async () => {
  const { db, objectStore } = services
  const { fitContextToBudget } = await import('../../src/core/context.ts')
  const id = await submitRun(db, randomUUID(), 'large', 'mock')
  const job = await next('large')
  await db.query('INSERT INTO model_calls(run_id,step) VALUES ($1,1)', [id])
  const task = 'a long synthetic trace of evidence '.repeat(1200)
  const prepared = fitContextToBudget({ toolHistory: [], task, sharedNote: '' }, undefined, 'openai')
  await saveModelInput(db, objectStore, job, 1, prepared)
  await saveModelInput(db, objectStore, job, 1, prepared)
  const row = (await db.query('SELECT model_input_path,model_input_gzip FROM model_calls WHERE run_id=$1', [id])).rows[0]
  assert.match(row.model_input_path, /^model-inputs\//)
  assert.equal(row.model_input_gzip, null)
  await cancelRun(db, id)
  await db.query("UPDATE stored_objects SET created_at=now()-interval '2 hours' WHERE run_id=$1", [id])
  assert.equal(await deleteOrphanObjects(db, objectStore), 1)
  assert.equal((await read(id + '/context/1')).messages.at(-1).content, task)
})

test('run inspection · scoped PG rows, paged events, frozen memory and redaction', async () => {
  const { inspectRun } = await import('../../src/observability/inspection.ts')
  const { gzipSync } = await import('node:zlib')
  const { db } = services
  const session = { id: randomUUID(), revision: 0 }
  const inbox = 'synthetic-inbox-' + randomUUID()
  await db.query("INSERT INTO shared_note VALUES ('project','frozen note',1) ON CONFLICT (scope) DO UPDATE SET note=EXCLUDED.note")
  const id = await submitRun(db, inbox, 'inspect pg', 'mock', session)
  const other = await submitRun(db, randomUUID(), 'other run', 'mock')
  await db.query("UPDATE shared_note SET note='subsequent global note' WHERE scope='project'")
  await db.query('UPDATE runs SET answer=$2,frozen_inputs=frozen_inputs || $3::jsonb WHERE id=$1', [id,
    'copied ' + inbox + ' https://database.invalid:5432/service',
    { runtime: { tokenizer: 'o200k_base', inputTokens: 15, keepRecentTokens: 8, nested: { accessToken: 'synthetic-hidden-value' } } }])
  await db.query(`INSERT INTO run_events(run_id,kind,detail) VALUES ($1,'custom','local-event'),($2,'custom','other-event')`, [id, other])
  await db.query(`INSERT INTO model_calls(run_id,step,input_tokens,output_tokens,model_input_gzip)
    VALUES ($1,1,15,7,$2)`, [id, gzipSync(JSON.stringify({ messages: [{ content: 'actual message', apiKey: 'synthetic-hidden-value' }], tools: [] }))])
  const { rows: [doc] } = await db.query("INSERT INTO knowledge_docs(title,text) VALUES ('run doc','captured doc') RETURNING id")
  await db.query("INSERT INTO knowledge_docs(title,text) VALUES ('unlinked doc','disconnected')")
  await transaction(db, tx => recordSpan(tx, id, {
    id: 'capture', name: 'check_js', kind: 'tool', status: 'ok', start: Date.now(),
    ms: 2, input: { expression: 'sum(1,2) === 3', databaseUrl: 'localhost:5432', sandboxCredentials: { challenge: 'synthetic-hidden-value' } },
    output: { stdout: 'true', tokens: 3 },
  }))
  await db.query('INSERT INTO memory_evidence VALUES ($1,$2,$3)', [doc.id, id, 'capture'])
  const pg = (table: string, extra = '') => inspectRun(services, id, new URLSearchParams('kind=pg&table=' + table + extra))
  const run = await pg('runs')
  assert.equal(run?.kind, 'pg')
  assert.equal(run.rows[0].shared_note, 'frozen note')
  assert.equal(run.rows[0].idempotency_key, '[已隐藏]')
  assert.doesNotMatch(JSON.stringify(run), /synthetic-inbox|synthetic-hidden-value|database\.invalid|subsequent global note/)
  const runtime = (run.rows[0].frozen_inputs as { runtime: unknown }).runtime
  assert.deepEqual(runtime, { tokenizer: 'o200k_base', inputTokens: 15, keepRecentTokens: 8, nested: { accessToken: '[已隐藏]' } })
  assert.equal((await pg('sessions'))?.rows[0].id, session.id)
  assert.equal((await pg('knowledge_docs'))?.rows.some(row => row.title === 'unlinked doc'), false)
  assert.equal((await pg('knowledge_docs'))?.rows.some(row => row.id === doc.id && row.text === 'captured doc'), true)
  assert.equal((await pg('memory_evidence'))?.rows[0].run_id, id)
  assert.equal((await pg('project_prompts'))?.rows.length, 1)
  assert.deepEqual((await pg('trace_scores'))?.rows, [])
  const first = await pg('run_events', '&limit=1')
  assert.equal(first?.rows[0].detail, 'local-event')
  assert.equal(first?.nextOffset, 1)
  const second = await pg('run_events', '&limit=1&offset=1')
  assert.equal(second?.rows[0].kind, 'queued')
  assert.equal(second?.nextOffset, null)
  const dispatch = await pg('model_calls')
  assert.equal(dispatch?.rows[0].input_tokens, 15)
  assert.match(JSON.stringify(dispatch), /actual message/)
  assert.doesNotMatch(JSON.stringify(dispatch), /synthetic-hidden-value/)
  const spans = await pg('trace_spans')
  assert.match(JSON.stringify(spans), /sum\(1,2\)/)
  assert.match(JSON.stringify(spans), /"tokens":3/)
  assert.doesNotMatch(JSON.stringify(spans), /localhost|synthetic-hidden-value/)
  for (const query of ['kind=pg&table=runtime_config', 'kind=pg&sql=SELECT+1', 'kind=pg&limit=1000', 'kind=pg&offset=0&offset=1']) {
    assert.equal(await inspectRun(services, id, new URLSearchParams(query)), null)
  }
  assert.equal(await inspectRun(services, 'not-a-uuid', new URLSearchParams('kind=pg')), null)
  assert.equal(await inspectRun(services, randomUUID(), new URLSearchParams('kind=pg')), null)
  await cancelRun(db, id)
  await cancelRun(db, other)
})

test('run inspection · real stored objects and workspace, ownership checks precede reads', async () => {
  const { inspectRun } = await import('../../src/observability/inspection.ts')
  const { gzipSync } = await import('node:zlib')
  const { db, objectStore } = services
  const session = { id: randomUUID(), revision: 0 }
  const id = await submitRun(db, randomUUID(), 'inspect workspace', 'openai:synthetic', session, 'ask', undefined, 'off',
    { workspaceMode: 'project', files: { 'src/main.ts': 'export const initial = true' } })
  const foreign = await submitRun(db, randomUUID(), 'foreign workspace', 'mock')
  const key = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const context = 'model-inputs/' + id + '/1/' + randomUUID() + '.json.gz'
  const missing = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const invalid = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const tooLarge = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const copied = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const foreignKey = 'checkpoints/' + foreign + '/1/' + randomUUID() + '.json.gz'
  const orphan = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const badEpoch = 'checkpoints/' + id + '/2/' + randomUUID() + '.json.gz'
  for (const path of [key, context, missing, invalid, tooLarge, copied, foreignKey, badEpoch, '../../outside.json.gz']) {
    await db.query('INSERT INTO stored_objects(object_path,run_id,lease_version) VALUES ($1,$2,1)', [path, id])
  }
  let reads: string[] = []
  const api = {
    ...services,
    objectStore: {
      ...objectStore,
      get(path: string) {
        reads.push(path)
        return objectStore.get(path)
      },
    },
  }
  const inspect = (query: Record<string, string>) => inspectRun(api, id, new URLSearchParams(query))
  const initial = await inspect({ kind: 'sandbox', path: 'src/main.ts' })
  assert.equal(initial?.kind, 'sandbox')
  assert.equal(initial.source, 'initial')
  assert.match(initial.file?.text ?? '', /initial/)
  assert.deepEqual(reads, [])

  const put = (path: string, value: unknown) => objectStore.put(path, gzipSync(JSON.stringify(value)))
  const edited = 'x'.repeat(17_000) + '\nconst answer = 42'
  const turn = {
    id: id + '/1', call: { name: 'read_file', args: { path: 'src/main.ts', password: 'synthetic-hidden-value' } },
    result: { status: 'ok', text: 'checkpoint tool result' },
  }
  const state = {
    files: {
      'src/main.ts': edited,
      '.env': 'synthetic-hidden-value', 'app.secrets.json': 'synthetic-hidden-value',
      'config.json': '{"nested":{"privateKey":{"text":"synthetic-hidden-value"},"token":"synthetic-hidden-value"},"input_tokens":23}',
    },
    loopState: { id, stepsUsed: 1, toolHistory: [turn], stopResult: { reason: 'done' } },
  }
  await put(key, state)
  await put(context, { messages: [{ content: 'actual input' }], tools: [] })
  await put(foreignKey, { loopState: { id: foreign, stepsUsed: 1 }, files: { 'sum.js': 'foreign data' } })
  await put(copied, { loopState: { id: foreign, stepsUsed: 1 }, files: { 'sum.js': 'foreign data' } })
  await put(orphan, { loopState: { id, stepsUsed: 1 }, files: { 'sum.js': 'orphan' } })
  await objectStore.put(invalid, Buffer.from('not gzip'))
  await objectStore.put(tooLarge, gzipSync(Buffer.alloc(16 * 1024 * 1024 + 1)))
  await db.query('UPDATE runs SET checkpoint_path=$2,steps_used=1 WHERE id=$1', [id, key])
  const sandboxId = randomUUID()
  await db.query(`INSERT INTO run_leases(run_id,lease_version,worker,outcome,sandbox_id,sandbox_bound_at,sandbox_closed_at)
    VALUES ($1,1,'worker-a','done',$2,now()-interval '1 second',now())`, [id, sandboxId])
  await transaction(db, tx => recordSpan(tx, id, {
    id: 'lease-1/t1', name: 'read_file', kind: 'tool', status: 'ok',
    start: Date.now(), ms: 1, input: { path: 'src/main.ts', sandboxId }, output: 'span output',
  }))

  const files = await inspect({ kind: 'sandbox', path: 'src/main.ts' })
  assert.equal(files?.kind, 'sandbox')
  assert.equal(files.source, 'checkpoint')
  assert.equal(files.file?.nextOffset, 16384)
  const rest = await inspect({ kind: 'sandbox', path: 'src/main.ts', fileOffset: String(files.file?.nextOffset) })
  assert.equal(rest?.kind, 'sandbox')
  assert.equal((files.file?.text ?? '') + rest.file?.text, edited)
  const config = await inspect({ kind: 'sandbox', path: 'config.json' })
  assert.equal(config?.kind, 'sandbox')
  assert.deepEqual(JSON.parse(config.file?.text ?? ''), { nested: { privateKey: '[已隐藏]', token: '[已隐藏]' }, input_tokens: 23 })
  const hidden = await inspect({ kind: 'sandbox', path: '.env' })
  assert.equal(hidden?.kind, 'sandbox')
  assert.equal(hidden.file?.status, 'redacted')
  assert.doesNotMatch(JSON.stringify(files.rows), /\.env|app\.secrets/)
  const empty = await inspect({ kind: 'sandbox', path: 'absent.ts' })
  assert.equal(empty?.kind, 'sandbox')
  assert.equal(empty.file?.status, 'missing')
  const attempt = await inspect({ kind: 'sandbox', view: 'leases' })
  assert.equal(attempt?.rows[0].sandbox_id, sandboxId)
  assert.equal(typeof attempt.rows[0].sandbox_closed_at, 'string')
  const tools = await inspect({ kind: 'sandbox', view: 'tools' })
  assert.equal(tools?.rows[0].output, 'span output')
  assert.match(JSON.stringify(tools), /checkpoint tool result/)
  assert.doesNotMatch(JSON.stringify(tools), /synthetic-hidden-value/)
  const list = await inspect({ kind: 'objects', limit: '1' })
  assert.equal(list?.kind, 'objects')
  assert.equal(list.rows[0].object_path, key)
  assert.equal(list.nextOffset, 1)
  assert.equal(list.backend, 'local')
  for (const [objectPath, status] of [[key, 'read'], [context, 'read'], [missing, 'missing'], [invalid, 'invalid'],
    [tooLarge, 'too-large'], [copied, 'invalid']]) {
    const response = await inspect({ kind: 'objects', objectPath })
    assert.equal(response?.kind, 'objects')
    assert.equal(response.object?.status, status)
    assert.doesNotMatch(JSON.stringify(response), /synthetic-hidden-value|foreign data/)
    if (objectPath === key) {
      assert.equal(response.object?.truncated, true)
      assert.match(JSON.stringify(response.object.value), /checkpoint tool result/)
    }
    if (objectPath === context) assert.match(JSON.stringify(response.object?.value), /actual input/)
  }
  reads = []
  for (const bad of [foreignKey, badEpoch, orphan, '../../outside.json.gz', key.replace('/1/', '/1/../1/')]) {
    assert.equal(await inspect({ kind: 'objects', objectPath: bad }), null)
  }
  assert.equal(await inspect({ kind: 'sandbox', path: '../../relative.ts' }), null)
  assert.equal(await inspect({ kind: 'sandbox', path: '../../.env' }), null)
  await db.query('UPDATE runs SET checkpoint_path=$2 WHERE id=$1', [id, foreignKey])
  const foreignWorkspace = await inspect({ kind: 'sandbox', path: 'sum.js' })
  assert.equal(foreignWorkspace?.kind, 'sandbox')
  assert.equal(foreignWorkspace.status, 'missing')
  assert.deepEqual(reads, [])

  await db.query("UPDATE runs SET checkpoint_path=$2,status='done' WHERE id=$1", [id, key])
  await db.query('UPDATE sessions SET revision=1,head_run_id=$2 WHERE id=$1', [session.id, id])
  const child = await submitRun(db, randomUUID(), 'resume published copy', 'openai:synthetic',
    { ...session, revision: 1 }, 'ask', undefined, 'off', { workspaceMode: 'project' })
  const base = await inspectRun(api, child, new URLSearchParams('kind=sandbox&path=src%2Fmain.ts'))
  assert.equal(base?.kind, 'sandbox')
  assert.equal(base.source, 'initial')
  assert.equal(base.file?.text, edited.slice(0, 16384))
  assert.equal(await inspectRun(api, child, new URLSearchParams({ kind: 'objects', objectPath: key })), null)
  await cancelRun(db, child)
  await cancelRun(db, foreign)
})

test('运行透视 · HTTP 数据范围和 Redis 未接入状态', async () => {
  const id = await submitRun(services.db, randomUUID(), '透视练习', 'mock')
  const endpoint = url + '/runs/' + id + '/inspect?'
  for (const kind of ['pg', 'redis', 'objects', 'sandbox', 'guidance']) {
    const res = await fetch(endpoint + 'kind=' + kind)
    assert.equal(res.status, 200)
    const result = await res.json()
    assert.equal(result.kind, kind)
    if (kind === 'redis') assert.equal(result.status, 'not-configured')
    if (kind === 'guidance') assert.ok(result.value.builtInSkills.some((s: { name: string }) => s.name === 'fix-js'))
  }
  for (const query of ['kind=pg&sql=select', 'kind=redis&key=another', 'kind=redis&before=invalid', 'kind=guidance&kind=pg']) {
    const res = await fetch(endpoint + query)
    assert.ok([400, 404].includes(res.status))
  }
  assert.equal((await fetch(url + '/runs/' + randomUUID() + '/inspect?kind=redis')).status, 404)
  await cancelRun(services.db, id)
})

test('运行透视 · 临时 Redis 的键名、TTL、实际值和翻页', { skip: !process.env.TINY_TEST_REDIS_SERVER }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ta-redis-view-'))
  const testLab = await connectLocalStorage(temp, process.env.TINY_TEST_REDIS_SERVER)
  t.after(async () => { await testLab.close(); await rm(temp, { recursive: true, force: true }) })
  const { eventBus } = testLab
  for (let i = 0; i < 100 && !eventBus.ready; i++) await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(eventBus.ready)
  const id = randomUUID()
  for (let i = 0; i < 65; i++) eventBus.publishSignal(id, i === 0 ? 'submit' : 'model')
  eventBus.publishSignal(randomUUID(), 'cancel')
  const page = await eventBus.inspectSignals(id)
  assert.equal(page?.key, 'tiny:run:' + id + ':signals')
  assert.ok(page?.ttl && page.ttl > 0 && page.ttl <= 300)
  assert.ok(page.length && page.length >= 64)
  assert.equal(page.rows.length, 64)
  assert.deepEqual(page.rows[0][1], ['kind', 'model'])
  assert.equal(await eventBus.inspectSignals('invalid'), null)
  if (typeof page.next === 'string') {
    const next = await eventBus.inspectSignals(id, page.next)
    assert.deepEqual(next?.rows[0][1], ['kind', 'submit'])
  }
})
