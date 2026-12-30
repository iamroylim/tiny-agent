import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'
import { createApiServer } from '../../src/api/server.ts'
import { origin, phases, pathsFor, repeated } from '../../web/scripts/debug-data.js'
import { debugSources } from '../../src/observability/debug.ts'
import { startWorker } from '../../src/worker/worker.ts'
import { cancelRun, submitRun } from '../../src/infra/db.ts'

test('调试视图 · 源码定位和连续提议计数随实际阶段与比较结果变化', () => {
  const sources = debugSources()
  for (const key of Object.keys(phases)) assert.notEqual(origin(sources, key, undefined).line, -1, key)
  assert.equal(repeated([]), 1)
  assert.equal(repeated([false, true]), 2)
  assert.equal(repeated([true, false]), 1)
  assert.equal(repeated([true, true]), 3)
  assert.equal(repeated(undefined), undefined)
})

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

test('真实 Worker 调试 · 首步停住、独立回放、租约并发、自动继续、模型与循环保护', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tiny-debug-'))
  const s = await connectLocalStorage(dir)
  const server = createApiServer(s, 'mock')
  const url = await listen(server)
  const stop = startWorker(s, 'test-worker')
  const previous = process.env.OLLAMA_BASE_URL
  let calls = 0
  const provider = createServer((req, res) => {
    req.resume()
    calls++
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.end(JSON.stringify({
      message: {
        role: 'assistant', content: '', thinking: 'hidden-provider-text',
        tool_calls: [{ function: { name: 'read_file', arguments: { path: 'sum.js' } } }],
      }, done: true,
    }) + '\n')
  })
  t.after(async () => {
    server.close()
    provider.close()
    await stop()
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL
    else process.env.OLLAMA_BASE_URL = previous
    await s.close()
    await rm(dir, { recursive: true, force: true })
  })
  process.env.OLLAMA_BASE_URL = await listen(provider)
  const session = { id: randomUUID(), revision: 0 }
  const response = await fetch(url + '/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ task: 'repair', workspaceMode: 'demo', debug: 'break-on-start', session }),
  })
  assert.equal(response.status, 201)
  const { id } = await response.json()
  const api = url + '/runs/' + id + '/debug'
  async function until(endpoint: string, status?: string) {
    for (let i = 0; i < 200; i++) {
      const r = await fetch(endpoint)
      assert.equal(r.status, 200)
      const data = await r.json()
      if (status ? data.run.status === status : data.control.pausedFrameSeq) return data
      await wait(50)
    }
    throw new Error('Timed out at ' + endpoint)
  }
  const command = async (pausedFrameSeq: number | null, action: string, leaseVersion = 1, breakpoints = ['pending-tool-saved']) =>
    (await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leaseVersion, pausedFrameSeq, action, breakpoints }) })).status
  const first = await until(api)
  assert.equal(first.run.sessionId, session.id)
  assert.equal(first.frames.at(-1).phase, 'before-model')
  const seq = first.control.pausedFrameSeq
  assert.equal(await command(seq, 'step', 2), 409)
  assert.equal(await command(seq, 'step', 1, ['request']), 400)
  assert.equal(await command(seq, 'step'), 200)
  assert.equal(await command(seq, 'step'), 409)
  const second = await until(api)
  assert.equal(second.frames.at(-1).phase, 'check-repeat-call')
  assert.equal(await command(second.control.pausedFrameSeq, 'continue'), 200)
  const third = await until(api)
  assert.equal(third.frames.at(-1).phase, 'pending-tool-saved')
  assert.equal((await (await fetch(api + '?frame=' + seq)).json()).payload.state.toolHistoryCount, 0)
  assert.equal((await (await fetch(api + '?after=' + seq)).json()).frames[0].phase, 'context')
  assert.equal((await (await fetch(api)).json()).control.pausedFrameSeq, third.control.pausedFrameSeq)
  await s.db.query("UPDATE debug_controls SET expires_at=now()-interval '1 second' WHERE run_id=$1", [id])
  const waiting = await until(api, 'waiting')
  assert.ok(waiting.frames.some((f: { phase: string }) => f.phase === 'sandbox'))
  assert.ok(!waiting.frames.some((f: { phase: string }) => f.phase === 'request'))
  assert.equal(await command(null, 'continue'), 409)
  await cancelRun(s.db, id)
  const secondId = await submitRun(s.db, randomUUID(), 'read file password=never-expose-this', 'local')
  s.eventBus.publishSignal(secondId, 'submit')
  const other = url + '/runs/' + secondId + '/debug'
  assert.equal((await fetch(other + '?frame=' + seq)).status, 404)
  const data = await until(other, 'failed')
  assert.equal(calls, 3)
  const trace = await Promise.all(data.frames.map(async ({ seq }: { seq: number }) => (await fetch(other + '?frame=' + seq)).json()))
  const phase = (name: string) => trace.filter(f => f.phase === name)
  assert.equal(phase('request').length, 3)
  assert.equal(phase('response')[2].payload.state.packet.format, 'ndjson')
  assert.equal(phase('sandbox').length, 2)
  assert.equal(phase('check-repeat-call')[2].payload.state.blocked, true)
  assert.deepEqual(phase('check-repeat-call')[2].payload.state.matches, [true, true])
  assert.equal(phase('loop-ended')[0].payload.state.stopResult.reason, 'repeat')
  assert.deepEqual(pathsFor(phase('request')[0], data.run).map(w => [w.a, w.b]), [['model', 'llm']])
  assert.deepEqual(pathsFor(phase('response')[0], data.run).map(w => [w.a, w.b]), [['llm', 'model']])
  assert.equal(pathsFor(phase('loop-ended')[0], data.run)[0].a, 'guard')
  assert.doesNotMatch(JSON.stringify([trace, data]), /hidden-provider-text|never-expose-this/)
  assert.match((await (await fetch(url + '/debug/sources')).json()).runtime, /const blocked =/)
  for (const name of ['three.module.js', 'three.core.js']) assert.equal((await fetch(url + '/vendor/' + name)).status, 200)
  await s.db.query('DELETE FROM debug_frames WHERE run_id=$1', [secondId])
  const old = await until(other, 'failed')
  assert.ok(old.legacy && old.events.length && !old.frames.length)
  const lastId = await submitRun(s.db, randomUUID(), 'cancel', 'mock', undefined, 'ask', undefined, 'break-on-start')
  s.eventBus.publishSignal(lastId, 'submit')
  const last = url + '/runs/' + lastId
  const paused = await until(last + '/debug')
  assert.ok(paused.control.pausedFrameSeq)
  const readTable = async (table: string) => (await (await fetch(last + '/inspect?kind=pg&table=' + table)).json()).rows
  assert.equal((await readTable('debug_controls'))[0].paused_frame_seq, paused.control.pausedFrameSeq)
  assert.equal((await readTable('debug_frames'))[0].run_id, lastId)
  assert.ok((await fetch(last + '/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).ok)
  const cancelled = await until(last + '/debug', 'cancelled')
  assert.equal(cancelled.control.pausedFrameSeq, null)
  assert.deepEqual(await readTable('debug_controls'), [])
  assert.equal(cancelled.frames.at(-1).phase, 'cancelled')
})
