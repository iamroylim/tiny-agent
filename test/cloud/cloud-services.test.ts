import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEventBus } from '../../src/infra/event-bus.ts'
import { createS3ObjectStore } from '../../src/infra/object-store.ts'
import { checkObjects } from '../../infra/docker/check-objects.ts'
import { waitFor } from '../../infra/docker/verify.ts'

test('cloud bus · 纯本地模式立即派发唤醒、取消和流式片段', t => {
  const bus = createEventBus()
  t.after(() => bus.close())
  const delivered: unknown[] = []
  bus.onWake(id => delivered.push(id))
  bus.onLeaseCheckRequested('run', () => delivered.push('cancel'))
  bus.onTextDelta('run', (...args) => delivered.push(args))
  bus.publishSignal('run', 'cancel')
  bus.publishTextDelta('run', 1, 'local', 2, 3)
  assert.equal(bus.ready, false)
  assert.deepEqual(delivered, ['run', 'cancel', [1, 'local', 2, 3]])
})

const redisServer = process.env.TINY_TEST_REDIS_SERVER
test('cloud bus · 真实 Redis 进程停机、本地派发和重连', { skip: !redisServer, timeout: 25_000 }, async () => {
  const dir = await mkdtemp('/tmp/tiny-redis-')
  const socket = join(dir, 'redis.sock')
  const left = createEventBus(socket)
  const right = createEventBus(socket)
  let server: ChildProcess | undefined
  const local: string[] = []
  const remote: string[] = []
  left.onTextDelta('run', (_, chunk) => local.push(chunk))
  right.onTextDelta('run', (_, chunk) => remote.push(chunk))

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
    left.publishTextDelta('run', 1, 'online', 1, 1)
    left.publishThinkingDelta('run', 1, 'ponder', 1, 1)
    await waitFor('remote online delta', async () => remote.includes('online') && right.getThinkingPreview('run')?.chunk === 'ponder' ? true : undefined, 3000)
    left.publishSignal('run', 'pause', 1)
    await waitFor('remote pause clears previews', async () => !right.getTextPreview('run') && !right.getThinkingPreview('run') ? true : undefined, 3000)
    left.publishTextDelta('run', 1, 'stale-after-pause', 1, 1)
    left.publishThinkingDelta('run', 1, 'stale-thought', 1, 1)
    await new Promise(r => setTimeout(r, 80))
    assert.equal(right.getTextPreview('run'), undefined)
    assert.equal(right.getThinkingPreview('run'), undefined)
    await stop()
    await waitFor('Redis offline', async () => !left.ready && !right.ready ? true : undefined, 3000)
    left.publishTextDelta('run', 2, 'offline', 1, 1)
    assert.deepEqual(local, ['online', 'offline'])
    assert.deepEqual(remote, ['online'])
    await start()
    left.publishTextDelta('run', 2, 'reconnected', 1, 1)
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
  const objects = await createS3ObjectStore(endpoint!, TINY_TEST_BUCKET, TINY_TEST_S3_ID, TINY_TEST_S3_SECRET)
  t.after(() => objects.close())
  await checkObjects(objects)
})

test('stream · replay isolates runs, discards stale frames, bounds retention and forgets paused output', t => {
  const bus = createEventBus()
  t.after(() => bus.close())
  bus.publishTextDelta('one', 1, 'old', 1, 1)
  bus.publishTextDelta('two', 1, 'independent', 1, 1)
  bus.publishTextDelta('one', 1, 'new step', 2, 1)
  bus.publishTextDelta('one', 1, 'new attempt', 2, 2)
  bus.publishTextDelta('one', 1, 'late attempt', 2, 1)
  bus.publishTextDelta('one', 1, 'late step', 1, 2)
  assert.deepEqual(bus.getTextPreview('one'), { leaseVersion: 1, step: 2, routeTry: 2, chunk: 'new attempt' })
  bus.publishTextDelta('one', 2, '新的', 3, 1)
  bus.publishTextDelta('one', 1, 'expired epoch', 4, 1)
  bus.publishTextDelta('one', 2, '回答', 3, 1)
  assert.equal(bus.getTextPreview('one')?.chunk, '新的回答')
  assert.equal(bus.getTextPreview('two')?.chunk, 'independent')
  bus.publishSignal('one', 'pause')
  assert.equal(bus.getTextPreview('one'), undefined)
  bus.publishTextDelta('one', 3, 'next', 4, 1)
  bus.publishSignal('one', 'cancel')
  assert.equal(bus.getTextPreview('one'), undefined)
  for (let i = 0; i < 24; i++) bus.publishTextDelta(String(i), 1, 'reply', 1, 1)
  assert.equal(bus.getTextPreview('two'), undefined)
})

test('stream · thinking channel stays isolated from delta, evicts stale sibling previews, and clears on pause/cancel', t => {
  const bus = createEventBus()
  t.after(() => bus.close())
  const textEvents: unknown[] = []
  const thinkingEvents: unknown[] = []
  bus.onTextDelta('r1', (...args) => textEvents.push(args))
  bus.onThinkingDelta('r1', (...args) => thinkingEvents.push(args))

  bus.publishThinkingDelta('r1', 1, 'plan ', 1, 1)
  bus.publishThinkingDelta('r1', 1, 'step', 1, 1)
  bus.publishTextDelta('r1', 1, 'answer', 1, 1)
  assert.deepEqual(bus.getThinkingPreview('r1'), { leaseVersion: 1, step: 1, routeTry: 1, chunk: 'plan step' })
  assert.deepEqual(bus.getTextPreview('r1'), { leaseVersion: 1, step: 1, routeTry: 1, chunk: 'answer' })
  assert.deepEqual(thinkingEvents, [[1, 'plan ', 1, 1], [1, 'step', 1, 1]])
  assert.deepEqual(textEvents, [[1, 'answer', 1, 1]])

  // Advancing to a newer attempt/step on thinking evicts stale text preview and rejects late frames even after 70 other runs.
  bus.publishThinkingDelta('r1', 1, 'retry thought', 1, 2)
  assert.equal(bus.getTextPreview('r1'), undefined)
  assert.deepEqual(bus.getThinkingPreview('r1'), { leaseVersion: 1, step: 1, routeTry: 2, chunk: 'retry thought' })
  for (let i = 0; i < 70; i++) bus.publishTextDelta('other-run-' + i, 1, 'x', 1, 1)
  bus.publishTextDelta('r1', 1, 'late attempt 1 answer', 1, 1)
  assert.equal(bus.getTextPreview('r1'), undefined)
  assert.deepEqual(textEvents, [[1, 'answer', 1, 1]])

  // Pause/cancel clears both previews and rejects in-flight frames for the stopped epoch even after 70 other pauses.
  bus.publishSignal('r1', 'pause', 1)
  assert.equal(bus.getThinkingPreview('r1'), undefined)
  assert.equal(bus.getTextPreview('r1'), undefined)
  for (let i = 0; i < 70; i++) bus.publishSignal('other-pause-' + i, 'pause', 1)
  bus.publishTextDelta('r1', 1, 'in-flight after pause', 1, 2)
  bus.publishThinkingDelta('r1', 1, 'in-flight thought', 1, 2)
  assert.equal(bus.getTextPreview('r1'), undefined)
  assert.equal(bus.getThinkingPreview('r1'), undefined)
  bus.publishTextDelta('r1', 2, 'resumed epoch 2', 1, 1)
  assert.deepEqual(bus.getTextPreview('r1'), { leaseVersion: 2, step: 1, routeTry: 1, chunk: 'resumed epoch 2' })

  // A delayed pause for epoch 0 (queued before claim) must not clear a live epoch 1 preview.
  bus.publishTextDelta('r2', 1, 'live epoch 1', 1, 1)
  bus.publishSignal('r2', 'pause', 0)
  assert.deepEqual(bus.getTextPreview('r2'), { leaseVersion: 1, step: 1, routeTry: 1, chunk: 'live epoch 1' })
})
