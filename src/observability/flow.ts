import { readSnapshot } from '../infra/objects.ts'
import type { Services } from '../worker/runner.ts'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const objectKey = /^state\/([0-9a-f-]{36})\/\d+\/(?:context-)?([0-9a-f-]{36})\.json\.gz$/i
const limits = { events: 120, attempts: 40, steps: 100, objects: 80, messages: 60, files: 80 }

type Attempt = {
  epoch: number, worker: string, started_at: string, ended_at: string | null, outcome: string
  sandbox_id: string | null, sandbox_bound_at: string | null, sandbox_closed_at: string | null
}
type RunEvent = { seq: number, kind: string, detail: string, at: string }
type Dispatch = {
  step: number, outcome: string, input_tokens: number | null, output_tokens: number | null,
  cached_tokens: number | null, reasoning_tokens: number | null,
  context_key: string | null, inline_context: boolean
}
type ObjectRow = { key: string, epoch: number, created_at: string }
type RunRow = {
  id: string, task: string, model: string, status: string, epoch: number, steps: number, answer: string | null
  created_at: Date, observed_at: Date, lease_until: Date | null, owns_lease: boolean
  mode: string | null, initial_snapshot: string | null, snapshot: string | null
  session_id: string | null, head_run: string | null, session_snapshot: string | null
  attempts: Attempt[], dispatches: Dispatch[], events: RunEvent[], objects: ObjectRow[]
}

const controlWrites = new Set(['queued', 'approval', 'cancelled', 'resumed', 'undone'])
const workerWrites = new Set(['claim', 'dispatch', 'model', 'tool', 'stop', 'waiting', 'published',
  'done', 'failed', 'handoff', 'storage', 'shell', 'review'])
const extraEvents = new Map([
  ['flow.worker.objects.read', 'Worker 读取了已提交的检查点'],
  ['flow.worker.objects.write', 'Worker 上传了检查点并提交了指针'],
  ['flow.control.objects.read', 'Control 读取了对象'],
])

function actor(kind: string) {
  if (controlWrites.has(kind) || kind === 'flow.control.objects.read') return 'control'
  if (workerWrites.has(kind) || extraEvents.has(kind)) return 'worker'
  return null
}

// The view carries application evidence only. It never serializes connection or routing configuration.
function preview(value: string, limit = 2000) {
  return value.slice(0, limit + 4096)
    .replace(/-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]*PRIVATE KEY-----|$)/gi, '[已隐藏私钥]')
    .replace(/\b(?:rediss?|postgres(?:ql)?|mysql):\/\/[^\s"'<>]+/gi, '[已隐藏连接地址]')
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[已隐藏凭证]@')
    .replace(/(\b(?:bearer|basic)\s+)[a-z\d._~+/=-]+/gi, '$1[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?key(?:[_-]?(?:id|secret))?|secret(?:[_-]?key)?|password|authorization|credential|signature|token)["']?\s*[:=]\s*)("(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)|[^\s,;}&]+)/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-[a-z\d_-]{12,}|gh[pousr]_[a-z\d_]{12,}|AKIA[A-Z\d]{16}|eyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+)\b/gi, '[已隐藏凭证]')
    .slice(0, limit).toWellFormed()
}

function key(value: string | null, run?: string) {
  if (!value) return null
  const match = objectKey.exec(value)
  return match && uuid.test(match[1]) && uuid.test(match[2]) && (!run || match[1] === run) ? value : null
}

type Message = { role: 'user' | 'assistant' | 'tool', text: string, name?: string, status?: string }
type Checkpoint = { status: 'read' | 'unavailable' | 'absent', checkedAt: string | null,
  messages: Message[], fileCount: number, files: string[], omittedMessages: number }

const emptyCheckpoint: Checkpoint = {
  status: 'absent', checkedAt: null, messages: [], fileCount: 0, files: [], omittedMessages: 0,
}

async function inspectCheckpoint(objects: Services['objects'], pointer: string, id: string, steps: number, mode:RunRow['mode']): Promise<Checkpoint> {
  try {
    const state = await readSnapshot(objects, pointer)
    if (state.run?.id !== id || state.run.steps !== steps) throw new Error('Checkpoint mismatch')
    const files = state.files ? Object.keys(state.files).sort() : mode!=='personal' && typeof state.source === 'string' ? ['sum.js'] : []
    const turns = state.run.turns ?? []
    const recent = turns.slice(-(limits.messages / 2)).flatMap(({call, result}): Message[] => {
      const name = preview(call.name, 120)
      return [{ role: 'assistant', text: '调用 ' + name, name },
        { role: 'tool', text: preview(result.text), name, status: preview(result.status, 40) }]
    })
    return { status: 'read', checkedAt: new Date().toISOString(), messages: recent, fileCount: files.length,
      files: files.slice(0, limits.files).map(path => preview(path, 500)),
      omittedMessages: turns.length * 2 - recent.length }
  } catch {
    return { ...emptyCheckpoint, status: 'unavailable', checkedAt: new Date().toISOString() }
  }
}

type CheckpointRead = { pointer: string, promise: Promise<Checkpoint> }
const checkpointReads = new WeakMap<Services['objects'], Map<string, CheckpointRead>>()
function checkpointView(objects: Services['objects'], run: RunRow) {
  if (!run.snapshot) return Promise.resolve(emptyCheckpoint)
  const pointer = key(run.snapshot, run.id)
  if (!pointer) return Promise.resolve({ ...emptyCheckpoint, status: 'unavailable' as const })
  let cache = checkpointReads.get(objects)
  if (!cache) checkpointReads.set(objects, cache = new Map())
  const prior = cache.get(run.id)
  if (prior?.pointer === pointer) return prior.promise
  const promise = inspectCheckpoint(objects, pointer, run.id, run.steps, run.mode)
  const entry = { pointer, promise }
  if (cache.size >= 24) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(run.id, entry)
  // A short cache avoids downloading the same immutable object every time the UI polls.
  void promise.then(result => {
    const expire = () => { if (cache.get(run.id) === entry) cache.delete(run.id) }
    if (result.status === 'read') setTimeout(expire, 12_000).unref()
    else expire()
  })
  return promise
}

export async function flowView({ db, objects, bus, backend }: Services, id: string) {
  if (!uuid.test(id)) return null
  // One statement gives PG evidence a consistent snapshot while external I/O stays outside it.
  const { rows: [run] } = await db.query<RunRow>(`
    SELECT r.id, r.task, r.model, r.status, r.epoch, r.steps, r.answer, r.created_at, r.lease_until,
      statement_timestamp() AS observed_at,
      COALESCE(r.status='running' AND r.lease_until>statement_timestamp(), false) AS owns_lease,
      r.context->>'mode' AS mode, r.context#>>'{base,key}' AS initial_snapshot,
      r.snapshot, r.session_id, s.head_run_id AS head_run, h.snapshot AS session_snapshot,
      ARRAY(SELECT row_to_json(a) FROM (
        SELECT epoch, worker, started_at, ended_at, outcome, sandbox_id, sandbox_bound_at, sandbox_closed_at
        FROM tiny_attempts WHERE run_id=r.id ORDER BY epoch DESC LIMIT ${limits.attempts + 1}
      ) a) AS attempts,
      ARRAY(SELECT row_to_json(d) FROM (
        SELECT step, outcome, input_tokens, output_tokens, cached_tokens, reasoning_tokens, context_key, context_payload IS NOT NULL AS inline_context
        FROM tiny_dispatches WHERE run_id=r.id ORDER BY step DESC LIMIT ${limits.steps + 1}
      ) d) AS dispatches,
      ARRAY(SELECT row_to_json(e) FROM (
        SELECT seq, kind, detail, at FROM tiny_events WHERE run_id=r.id ORDER BY seq DESC LIMIT ${limits.events + 1}
      ) e) AS events,
      ARRAY(SELECT row_to_json(o) FROM (
        SELECT key, epoch, created_at FROM tiny_objects WHERE run_id=r.id
        ORDER BY (key IS NOT DISTINCT FROM r.snapshot) DESC, created_at DESC, key LIMIT ${limits.objects + 1}
      ) o) AS objects
    FROM tiny_runs r
    LEFT JOIN tiny_sessions s ON s.id=r.session_id
    LEFT JOIN tiny_runs h ON h.id=s.head_run_id AND h.session_id=s.id
    WHERE r.id=$1`, [id])
  if (!run) return null

  const [checkpoint, redis] = await Promise.all([checkpointView(objects, run), bus.readLive(run.id)])
  const attempts = run.attempts.slice(0, limits.attempts).map(attempt => ({
    ...attempt,
    worker: preview(attempt.worker, 160),
  }))
  const current = run.owns_lease
    ? attempts.find(attempt => attempt.epoch === run.epoch && attempt.outcome === 'running' && !attempt.ended_at) ?? null
    : null
  const sandboxAttempt = current ?? attempts.find(attempt => attempt.sandbox_id)
  const sandbox = sandboxAttempt && {
    id: sandboxAttempt.sandbox_id, epoch: sandboxAttempt.epoch, boundAt: sandboxAttempt.sandbox_bound_at,
    closedAt: sandboxAttempt.sandbox_closed_at,
    status: !sandboxAttempt.sandbox_id ? 'unbound' : sandboxAttempt.sandbox_closed_at ? 'closed'
      : sandboxAttempt === current ? 'bound' : 'cleanup-unconfirmed',
  }
  const events = run.events.slice(0, limits.events).reverse().map(({seq, kind, detail, at}) => {
    const known = actor(kind) || ['paused', 'observation_missing'].includes(kind)
    return {
      seq, kind: known ? kind : 'other', at, actor: actor(kind),
      detail: extraEvents.get(kind) ?? (known && kind !== 'review' ? preview(detail, 320) : ''),
    }
  })
  const dispatches = run.dispatches.slice(0, limits.steps).reverse().map(row => ({
    step: row.step, outcome: preview(row.outcome, 50), input: row.input_tokens, output: row.output_tokens,
    cached: row.cached_tokens, reasoning: row.reasoning_tokens,
    contextKey: key(row.context_key, run.id), context: row.context_key ? 'object' : row.inline_context ? 'pg' : 'missing',
  }))
  const active = key(run.snapshot, run.id)
  const contexts = new Map(dispatches.flatMap(d => d.contextKey ? [[d.contextKey, d.step]] : []))
  const registry = run.objects.slice(0, limits.objects).flatMap(row => {
    const object = key(row.key, run.id)
    return object ? [{
      key: object, epoch: row.epoch, registeredAt: row.created_at,
      active: object === active, contextStep: contexts.get(object) ?? null,
    }] : []
  })
  const messages: Message[] = [
    { role: 'user', text: preview(run.task) },
    ...checkpoint.messages,
    ...(run.answer === null ? [] : [{ role: 'assistant' as const, text: preview(run.answer) }]),
  ]

  return {
    observedAt: run.observed_at.toISOString(),
    run: { id: run.id, task: preview(run.task), model: preview(run.model, 160), status: run.status,
      epoch: run.epoch, steps: run.steps, createdAt: run.created_at.toISOString(),
      mode: run.mode === 'agent' || run.mode === 'personal' ? run.mode : 'experiment', sessionId: run.session_id },
    database: backend === undefined || backend === 'lab' ? 'pglite' : 'postgresql',
    worker: { current, leaseUntil: run.lease_until?.toISOString() ?? null, attempts },
    sandbox: sandbox ?? null,
    redis,
    storage: {
      backend: backend === 'oss' ? 'oss' : backend === 'cloud' || backend === 's3' ? 's3' : 'local',
      pointers: { active, base: key(run.initial_snapshot), session: key(run.session_snapshot, run.head_run ?? undefined) },
      registry, status: checkpoint.status, checkedAt: checkpoint.checkedAt,
      files: checkpoint.files, fileCount: checkpoint.fileCount,
    },
    dispatches, events, messages, omittedMessages: checkpoint.omittedMessages,
    truncated: {
      events: run.events.length > limits.events, attempts: run.attempts.length > limits.attempts,
      steps: run.dispatches.length > limits.steps, objects: run.objects.length > limits.objects,
    },
  }
}
