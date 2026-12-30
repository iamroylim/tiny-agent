import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { createEventBus } from '../../src/infra/event-bus.ts'
import { flowView } from '../../src/observability/flow.ts'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'

let services: Awaited<ReturnType<typeof connectLocalStorage>>
let dir: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiny-flow-'))
  services = await connectLocalStorage(dir)
})
after(async () => {
  await services?.close()
  await rm(dir, { recursive: true, force: true })
})

async function insertRun(frozenInputs = {}) {
  const id = randomUUID()
  await services.db.query(`INSERT INTO runs (id,idempotency_key,task,model,shared_note,frozen_inputs)
    VALUES ($1,$2,'检查工作区','mock','', $3)`, [id, id, frozenInputs])
  return id
}

test('空运行仅确认 PG 读取得到结果，能够区分 Redis 未接入、无租约和沙箱尚未绑定', async () => {
  const id = await insertRun()
  const view = await flowView(services, id)
  assert.ok(view)
  assert.equal(view.run.workspaceMode, 'demo')
  assert.equal(view.database, 'pglite')
  assert.equal(view.run.status, 'queued')
  assert.equal(view.worker.current, null)
  assert.equal(view.sandbox, null)
  assert.deepEqual(view.redis, { status: 'not-configured', subscribed: false, entries: [] })
  assert.equal(view.storage.backend, 'local')
  assert.equal(view.storage.status, 'absent')
  assert.deepEqual(view.events, [])
  assert.deepEqual(view.messages, [{ role: 'user', text: '检查工作区' }])
  assert.equal(await flowView(services, randomUUID()), null)
  assert.equal(await flowView(services, '../../other'), null)
})

test('项目检查点、PG 与对象模式上下文、真实 lease 和 step、独立 run 数据和脱敏', async () => {
  const id = await insertRun({ workspaceMode: 'project', route: { apiKey: 'route-secret-should-stay-private' } })
  const other = await insertRun()
  const sessionId = randomUUID()
  const sandboxId = randomUUID()
  const checkpoint = 'checkpoints/' + id + '/2/' + randomUUID() + '.json.gz'
  const orphan = 'checkpoints/' + id + '/2/' + randomUUID() + '.json.gz'
  const modelInput = 'model-inputs/' + id + '/2/' + randomUUID() + '.json.gz'
  const base = 'checkpoints/' + other + '/1/' + randomUUID() + '.json.gz'
  const ws = { 'docs/guide.md': 'unrequested-file-content', 'main.ts': 'export {}' }

  await services.objectStore.put(checkpoint, gzipSync(JSON.stringify({
    files: ws, loopState: {
      id, stepsUsed: 3, toolHistory: [
        { call: { name: 'read_file', args: { raw: 'unrequested-tool-args' } }, result: { status: 'ok', text: 'password=fake-password-value\nread ok' } },
      ],
    },
  })))
  await services.db.query("INSERT INTO sessions(id,workspace_mode,initial_files,head_run_id) VALUES($1,'project',$2,$3)", [sessionId, {}, other])
  await services.db.query("UPDATE runs SET status='done',checkpoint_path=$2,session_id=$3 WHERE id=$1", [other, base, sessionId])
  await services.db.query(`UPDATE runs SET status='running',lease_version=2,steps_used=3,checkpoint_path=$2,
    session_id=$3,lease_expires_at=now()+interval '1 hour',
    frozen_inputs=frozen_inputs||jsonb_build_object('base',jsonb_build_object('checkpointPath',$4::text))
    WHERE id=$1`, [id, checkpoint, sessionId, base])
  await services.db.query(`INSERT INTO run_leases(run_id,lease_version,worker,outcome,ended_at,sandbox_id,sandbox_bound_at)
    VALUES($1,1,'old','expired',now(),NULL,NULL),($1,2,'current','running',NULL,$2,now())`, [id, sandboxId])
  await services.db.query(`INSERT INTO run_events(run_id,kind,detail)
    VALUES($1,'claim','current · lease v2'),($1,'step_reserved','第 3 次决策步已计入预算'),
      ($1,'flow.worker.objects.write','api_key=operations-secret'),($2,'claim','other run')`, [id, other])
  await services.db.query(`INSERT INTO model_calls(run_id,step,outcome,input_tokens,output_tokens,model_input_gzip,model_input_path)
    VALUES($1,1,'tool',123,12,$2,NULL),($1,2,'tool',234,23,NULL,$3),($1,3,'pending',NULL,NULL,NULL,NULL)`,
    [id, Buffer.from('should-not-expose-compressed-payload'), modelInput])
  await services.db.query(`INSERT INTO stored_objects(run_id,lease_version,object_path)
    VALUES($1,2,$2),($1,2,$3),($1,2,$4),($5,1,$6)`, [id, checkpoint, orphan, modelInput, other, base])

  const view = await flowView({ ...services, database: 'postgresql', storageBackend: 'oss' }, id)
  assert.ok(view)
  assert.equal(view.database, 'postgresql')
  assert.equal(view.run.workspaceMode, 'project')
  assert.equal(view.worker.current?.worker, 'current')
  assert.deepEqual(view.worker.leases.map(a => a.lease_version), [2, 1])
  assert.equal(view.sandbox?.id, sandboxId)
  assert.equal(view.sandbox?.status, 'bound')
  assert.equal(view.storage.backend, 'oss')
  assert.equal(view.storage.status, 'read')
  assert.deepEqual(view.storage.pointers, { active: checkpoint, base, session: base })
  assert.deepEqual(view.storage.files, Object.keys(ws).sort())
  assert.equal(view.storage.registry.find(o => o.objectPath === modelInput)?.contextStep, 2)
  assert.equal(view.storage.registry.find(o => o.objectPath === orphan)?.active, false)
  assert.equal(view.storage.registry.some(o => o.objectPath === base), false)
  assert.deepEqual(view.steps.map(d => d.context), ['pg', 'object', 'missing'])
  assert.deepEqual(view.events.map(d => d.kind), ['claim', 'step_reserved', 'flow.worker.objects.write'])
  assert.deepEqual(view.messages.map(m => m.role), ['user', 'assistant', 'tool'])
  const json = JSON.stringify(view)
  for (const privateValue of ['fake-password-value', 'route-secret-should-stay-private', 'unrequested-file-content',
    'operations-secret', 'other run', 'unrequested-tool-args', 'should-not-expose-compressed-payload']) {
    assert.equal(json.includes(privateValue), false)
  }

  await services.db.query("UPDATE runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id])
  const expired = await flowView(services, id)
  assert.equal(expired?.worker.current, null)
  assert.equal(expired?.sandbox?.status, 'cleanup-unconfirmed')
  await services.db.query('UPDATE run_leases SET sandbox_closed_at=now() WHERE run_id=$1 AND lease_version=2', [id])
  assert.equal((await flowView(services, id))?.sandbox?.status, 'closed')
})

test('检查点登记与可读性可以独立验证', async () => {
  const id = await insertRun()
  const missing = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  const valid = 'checkpoints/' + id + '/1/' + randomUUID() + '.json.gz'
  await services.db.query('UPDATE runs SET checkpoint_path=$2 WHERE id=$1', [id, missing])
  await services.db.query('INSERT INTO stored_objects(run_id,lease_version,object_path) VALUES ($1,1,$2)', [id, missing])
  const broken = await flowView({ ...services, database: 'postgresql', storageBackend: 's3' }, id)
  assert.equal(broken?.storage.backend, 's3')
  assert.equal(broken?.storage.status, 'unavailable')
  assert.equal(broken?.storage.registry[0].active, true)
  assert.deepEqual(broken?.storage.files, [])

  await services.objectStore.put(valid, gzipSync(JSON.stringify({
    loopState: { id, stepsUsed: 0, toolHistory: [] },
    files: { 'sum.js': 'function sum(a, b) { return a - b }\n' },
  })))
  await services.db.query('UPDATE runs SET checkpoint_path=$2 WHERE id=$1', [id, valid])
  const available = await flowView(services, id)
  assert.equal(available?.storage.status, 'read')
  assert.deepEqual(available?.storage.files, ['sum.js'])
  assert.equal(available?.storage.pointers.active, valid)
})

const resp = (value: string | (string | string[] | [string, string[]])[]): string => Array.isArray(value) ?
  '*' + value.length + '\r\n' + value.map(item => resp(item)).join('') :
  '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n'

test('Redis 读取绑定唯一 run，限定只读和数量，错误不暴露底层凭证', { timeout: 5000 }, async t => {
  const id = randomUUID()
  const reads: string[][] = []
  let denied = false
  const server = createServer(socket => {
    let pending = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      pending += chunk
      const lines = pending.split('\r\n')
      // ioredis sends RESP arrays of bulk strings. All request arguments in this test are ASCII.
      while (lines.length > 1) {
        assert.match(lines[0], /^\*\d+$/)
        const count = Number(lines[0].slice(1))
        if (lines.length <= count * 2 + 1) break
        const parts = lines.splice(0, count * 2 + 1)
        const [command, ...args] = parts.filter((_, i) => i > 0 && i % 2 === 0)
        switch (command.toLowerCase()) {
          case 'subscribe':
            for (const [i, topic] of args.entries()) {
              socket.write('*3\r\n' + resp('subscribe') + resp(topic) + ':' + (i + 1) + '\r\n')
            }
            break
          case 'info':
            socket.write(resp('redis_version:7.4.0\r\nloading:0\r\n'))
            break
          case 'xrevrange':
            reads.push(args)
            socket.write(denied ? '-NOPERM fake-credential-details\r\n' : resp([
              ['1760000000015-0', ['kind', 'secret-kind', 'random', 'a-hidden-value']],
              ['1760000000000-0', ['kind', 'submit']],
            ]))
            break
          default: socket.write('+OK\r\n')
        }
      }
      pending = lines.join('\r\n')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const bus = createEventBus('redis://127.0.0.1:' + address.port)
  t.after(async () => { bus.close(); await new Promise<void>(resolve => server.close(() => resolve())) })
  for (let attempt = 0; attempt < 100 && !bus.ready; attempt++) await delay(20)
  assert.ok(bus.ready)
  await assert.rejects(bus.readSignals('arbitrary-key'), TypeError)

  const result = await bus.readSignals(id)
  assert.equal(result.status, 'read')
  assert.equal(result.subscribed, true)
  assert.deepEqual(reads, [['tiny:run:' + id + ':signals', '+', '-', 'COUNT', '64']])
  assert.deepEqual(result.entries.map(e => e.kind), ['submit', 'other'])
  assert.deepEqual(result.entries.map(e => e.at), ['2025-10-09T08:53:20.000Z', '2025-10-09T08:53:20.015Z'])
  assert.equal(JSON.stringify(result).includes('a-hidden-value'), false)

  denied = true
  assert.deepEqual(await bus.readSignals(id), { status: 'unavailable', subscribed: true, entries: [] })
})
