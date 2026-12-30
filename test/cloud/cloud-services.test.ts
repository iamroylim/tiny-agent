import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { signals } from '../../src/infra/bus.ts'
import { bucket } from '../../src/infra/objects.ts'
import { checkObjects } from '../../infra/cloud/check-objects.ts'
import { waitFor } from '../../infra/cloud/verify.ts'

test('cloud bus · 纯本地模式立即派发唤醒、取消和流式片段', t => {
  const bus = signals()
  t.after(() => bus.close())
  const delivered: unknown[] = []
  bus.listen(id => delivered.push(id))
  bus.onCancel('run', () => delivered.push('cancel'))
  bus.onDelta('run', (...args) => delivered.push(args))
  bus.emit('run', 'cancel')
  bus.delta('run', 1, 'local', 2, 3)
  assert.equal(bus.ready, false)
  assert.deepEqual(delivered, ['run', 'cancel', [1, 'local', 2, 3]])
})

const redisServer = process.env.TINY_TEST_REDIS_SERVER
test('cloud bus · 真实 Redis 进程停机、本地派发和重连', { skip: !redisServer, timeout: 25_000 }, async () => {
  const dir = await mkdtemp('/tmp/tiny-redis-')
  const socket = join(dir, 'redis.sock')
  const left = signals(socket)
  const right = signals(socket)
  let server: ChildProcess | undefined
  const local: string[] = []
  const remote: string[] = []
  left.onDelta('run', (_, chunk) => local.push(chunk))
  right.onDelta('run', (_, chunk) => remote.push(chunk))

  async function start() {
    server = spawn(redisServer!, ['--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
      '--dir', dir, '--save', '', '--appendonly', 'no'], { stdio: 'ignore' })
    await once(server, 'spawn')
    await waitFor('Redis subscriptions', async () => left.ready && right.ready ? true : undefined, 7000)
  }
  async function stop() {
    if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return
    const exited = once(server, 'exit', { signal: AbortSignal.timeout(3000) })
    server.kill()
    try { await exited } catch {
      const killed = once(server, 'exit', { signal: AbortSignal.timeout(1500) })
      server.kill('SIGKILL')
      await killed
    }
  }

  try {
    await start()
    left.delta('run', 1, 'online', 1, 1)
    left.thinking('run', 1, 'ponder', 1, 1)
    await waitFor('remote online delta', async () => remote.includes('online') && right.previewThinking('run')?.chunk === 'ponder' ? true : undefined, 3000)
    left.emit('run', 'pause', 1)
    await waitFor('remote pause clears previews', async () => !right.preview('run') && !right.previewThinking('run') ? true : undefined, 3000)
    left.delta('run', 1, 'stale-after-pause', 1, 1)
    left.thinking('run', 1, 'stale-thought', 1, 1)
    await new Promise(r => setTimeout(r, 80))
    assert.equal(right.preview('run'), undefined)
    assert.equal(right.previewThinking('run'), undefined)
    await stop()
    await waitFor('Redis offline', async () => !left.ready && !right.ready ? true : undefined, 3000)
    left.delta('run', 2, 'offline', 1, 1)
    assert.deepEqual(local, ['online', 'offline'])
    assert.deepEqual(remote, ['online'])
    await start()
    left.delta('run', 2, 'reconnected', 1, 1)
    await waitFor('remote reconnected delta', async () => remote.includes('reconnected') ? true : undefined, 3000)
    assert.deepEqual(local, ['online', 'offline', 'reconnected'])
    assert.deepEqual(remote, ['online', 'reconnected'])
  } finally {
    left.close()
    right.close()
    await stop()
    await rm(dir, { recursive: true, force: true })
  }
})

const endpoint = process.env.TINY_TEST_S3_URL
test('cloud storage · 真实 S3 服务拒绝条件覆盖', { skip: !endpoint, timeout: 30_000 }, async t => {
  const { TINY_TEST_S3_ID, TINY_TEST_S3_SECRET, TINY_TEST_BUCKET } = process.env
  assert.equal(new URL(endpoint!).hostname, '127.0.0.1')
  assert.ok(TINY_TEST_S3_ID && TINY_TEST_S3_SECRET && TINY_TEST_BUCKET,
    'Provide the credentials and bucket for an isolated local S3 instance.')
  const objects = await bucket(endpoint!, TINY_TEST_BUCKET, TINY_TEST_S3_ID, TINY_TEST_S3_SECRET)
  t.after(() => objects.close())
  await checkObjects(objects)
})

test('stream · replay isolates runs, discards stale frames, bounds retention and forgets paused output',t=>{
  const bus=signals()
  t.after(()=>bus.close())
  bus.delta('one',1,'old',1,1)
  bus.delta('two',1,'independent',1,1)
  bus.delta('one',1,'new step',2,1)
  bus.delta('one',1,'new attempt',2,2)
  bus.delta('one',1,'late attempt',2,1)
  bus.delta('one',1,'late step',1,2)
  assert.deepEqual(bus.preview('one'),{epoch:1,step:2,attempt:2,chunk:'new attempt'})
  bus.delta('one',2,'新的',3,1)
  bus.delta('one',1,'expired epoch',4,1)
  bus.delta('one',2,'回答',3,1)
  assert.equal(bus.preview('one')?.chunk,'新的回答')
  assert.equal(bus.preview('two')?.chunk,'independent')
  bus.emit('one','pause')
  assert.equal(bus.preview('one'),undefined)
  bus.delta('one',3,'next',4,1)
  bus.emit('one','cancel')
  assert.equal(bus.preview('one'),undefined)
  for (let i=0;i<24;i++) bus.delta(String(i),1,'reply',1,1)
  assert.equal(bus.preview('two'),undefined)
})

test('stream · thinking channel stays isolated from delta, evicts stale sibling previews, and clears on pause/cancel', t => {
  const bus = signals()
  t.after(() => bus.close())
  const textEvents: unknown[] = []
  const thinkingEvents: unknown[] = []
  bus.onDelta('r1', (...args) => textEvents.push(args))
  bus.onThinking('r1', (...args) => thinkingEvents.push(args))

  bus.thinking('r1', 1, 'plan ', 1, 1)
  bus.thinking('r1', 1, 'step', 1, 1)
  bus.delta('r1', 1, 'answer', 1, 1)
  assert.deepEqual(bus.previewThinking('r1'), { epoch: 1, step: 1, attempt: 1, chunk: 'plan step' })
  assert.deepEqual(bus.preview('r1'), { epoch: 1, step: 1, attempt: 1, chunk: 'answer' })
  assert.deepEqual(thinkingEvents, [[1, 'plan ', 1, 1], [1, 'step', 1, 1]])
  assert.deepEqual(textEvents, [[1, 'answer', 1, 1]])

  // Advancing to a newer attempt/step on thinking evicts stale text preview and rejects late frames even after 70 other runs.
  bus.thinking('r1', 1, 'retry thought', 1, 2)
  assert.equal(bus.preview('r1'), undefined)
  assert.deepEqual(bus.previewThinking('r1'), { epoch: 1, step: 1, attempt: 2, chunk: 'retry thought' })
  for (let i = 0; i < 70; i++) bus.delta('other-run-' + i, 1, 'x', 1, 1)
  bus.delta('r1', 1, 'late attempt 1 answer', 1, 1)
  assert.equal(bus.preview('r1'), undefined)
  assert.deepEqual(textEvents, [[1, 'answer', 1, 1]])

  // Pause/cancel clears both previews and rejects in-flight frames for the stopped epoch even after 70 other pauses.
  bus.emit('r1', 'pause', 1)
  assert.equal(bus.previewThinking('r1'), undefined)
  assert.equal(bus.preview('r1'), undefined)
  for (let i = 0; i < 70; i++) bus.emit('other-pause-' + i, 'pause', 1)
  bus.delta('r1', 1, 'in-flight after pause', 1, 2)
  bus.thinking('r1', 1, 'in-flight thought', 1, 2)
  assert.equal(bus.preview('r1'), undefined)
  assert.equal(bus.previewThinking('r1'), undefined)
  bus.delta('r1', 2, 'resumed epoch 2', 1, 1)
  assert.deepEqual(bus.preview('r1'), { epoch: 2, step: 1, attempt: 1, chunk: 'resumed epoch 2' })

  // A delayed pause for epoch 0 (queued before claim) must not clear a live epoch 1 preview.
  bus.delta('r2', 1, 'live epoch 1', 1, 1)
  bus.emit('r2', 'pause', 0)
  assert.deepEqual(bus.preview('r2'), { epoch: 1, step: 1, attempt: 1, chunk: 'live epoch 1' })
})
