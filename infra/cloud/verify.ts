import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export async function waitFor<T>(label: string, check: () => Promise<T | undefined>, timeout = 25_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const result = await check()
    if (result !== undefined) return result
    if (Date.now() >= deadline) throw new Error('等待超时 · ' + label)
    await delay(250)
  }
}

type Health = { model: string, agentReady: boolean, database: string, redis: boolean }
type Run = {
  id: string, status: string, epoch: number, source: string, answer: string | null, approval: { id: string } | null
  events: Array<{ kind: string, detail: string }>
  session: { id: string, revision: number, head: string } | null
}

type Stack = {
  url(): string
  workers(which: 0 | 1 | 'both'): void | Promise<void>
  redis(up: boolean): void | Promise<void>
  redisSubscribers(): number | Promise<number>
  redisKinds(id: string): string[] | Promise<string[]>
  restart(): void | Promise<void>
}

export async function verifyCloud(stack: Stack) {
  async function request<T>(path: string, body?: object, key = randomUUID(), expected = 200): Promise<T> {
    const response = await fetch(stack.url() + path, {
      signal: AbortSignal.timeout(4000),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body) }),
    })
    assert.equal(response.status, expected, path)
    return response.json() as Promise<T>
  }

  const health = (online: boolean) => waitFor('Redis ' + (online ? '已连接并订阅' : '已降级'), async () => {
    const value = await request<Health>('/health').catch(() => undefined)
    if (value?.redis !== online) return
    assert.deepEqual([value.database, value.model, value.agentReady], ['cloud', 'offline', true])
    return value
  })
  const getRun = (id: string) => request<Run>('/runs/' + id)
  const status = (id: string, expected: 'waiting' | 'done') => waitFor('任务 ' + expected, async () => {
    const run = await getRun(id)
    if (run.status === 'failed') throw new Error('Worker 任务失败 · ' + run.answer)
    return run.status === expected ? run : undefined
  })
  const submit = (task: object, key?: ReturnType<typeof randomUUID>) => request<{ id: string }>('/runs', task, key, 201)

  await health(true)
  await stack.workers(0)
  const session = randomUUID()
  const task = { task: '修复 sum.js', session: { id: session, revision: 0 } }
  const receipt = randomUUID()
  const { id } = await submit(task, receipt)
  const waiting = await status(id, 'waiting')
  assert.ok(waiting.approval)
  assert.equal(waiting.epoch, 1)
  await stack.workers(1)
  await request('/runs/' + id + '/approve', { id: waiting.approval.id, allow: true })
  const done = await status(id, 'done')
  const claims = done.events.filter(event => event.kind === 'claim').map(event => event.detail.split(' · epoch ')[0])
  assert.equal(claims.length, 2)
  assert.notEqual(claims[0], claims[1])
  assert.equal(done.epoch, 2)
  assert.match(done.source, /a \+ b/)
  assert.deepEqual(done.session && [done.session.id, done.session.head, done.session.revision], [session, id, 1])
  console.log('通过 · 两个 Worker 接续审批并从 S3 恢复检查点')
  await stack.workers('both')

  await stack.redis(false)
  await health(false)
  const degraded = await submit({ task: '修复 sum.js', permission: 'read-only' })
  assert.match((await status(degraded.id, 'done')).answer ?? '', /read-only/)
  await stack.redis(true)
  await health(true)
  await waitFor('Control 与两个 Worker 重新订阅 Redis', async () =>
    (await stack.redisSubscribers()) === 3 ? true : undefined)
  const recovered = await submit({ task: '修复 sum.js', permission: 'read-only' })
  await status(recovered.id, 'done')
  const kinds = await stack.redisKinds(recovered.id)
  assert.ok(kinds.includes('submit') && kinds.includes('claim'), 'Control 和 Worker 应继续发布 Redis 信号')
  console.log('通过 · Redis 停机时 PostgreSQL 轮询推进任务，恢复后 Control 与 Worker 重新发布信号')

  await stack.restart()
  await health(true)
  const persisted = await getRun(id)
  assert.deepEqual([persisted.status, persisted.source, persisted.session], [done.status, done.source, done.session])
  assert.deepEqual(persisted.events, done.events)
  assert.equal((await submit(task, receipt)).id, id)
  const next = await submit({ task: '检查 sum.js', session: { id: session, revision: 1 } })
  assert.equal((await status(next.id, 'done')).answer, 'Verified existing sum.')
  console.log('通过 · PostgreSQL 与对象存储重启后保留运行记录、幂等回执、会话和对象内容')
}
