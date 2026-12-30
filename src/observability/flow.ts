import { readCheckpoint } from '../infra/checkpoints.ts'
import type { StorageClients } from '../infra/bootstrap.ts'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const objectPattern = /^(?:checkpoints|model-inputs)\/([0-9a-f-]{36})\/\d+\/([0-9a-f-]{36})\.json\.gz$/i
const limits = { events: 120, leases: 40, steps: 100, objects: 80, messages: 60, files: 80 }

type Lease = {
  lease_version: number, worker: string, started_at: string, ended_at: string | null, outcome: string
  sandbox_id: string | null, sandbox_bound_at: string | null, sandbox_closed_at: string | null
}
type RunEvent = { seq: number, kind: string, detail: string, at: string }
type ModelCall = {
  step: number, outcome: string, input_tokens: number | null, output_tokens: number | null,
  cached_tokens: number | null, reasoning_tokens: number | null,
  model_input_path: string | null, inline_context: boolean
}
type ObjectRow = { object_path: string, lease_version: number, created_at: string }
type RunRow = {
  id: string, task: string, model: string, status: string, lease_version: number, steps_used: number, answer: string | null
  created_at: Date, observed_at: Date, lease_expires_at: Date | null, owns_lease: boolean
  workspace_mode: string | null, base_checkpoint_path: string | null, checkpoint_path: string | null
  session_id: string | null, head_run: string | null, session_checkpoint_path: string | null
  leases: Lease[], steps: ModelCall[], events: RunEvent[], objects: ObjectRow[]
}

const apiWrites = new Set(['queued', 'approval', 'cancelled', 'resumed', 'undone', 'flow.api.objects.read'])
const workerWrites = new Set(['claim', 'step_reserved', 'model', 'tool', 'stop', 'waiting', 'session_head_advanced',
  'requeued', 'done', 'failed', 'handoff', 'storage', 'shell', 'review', 'flow.worker.objects.read', 'flow.worker.objects.write'])
const extraEvents = new Map([
  ['flow.worker.objects.read', 'Worker 读取了已提交的检查点'],
  ['flow.worker.objects.write', 'Worker 上传了检查点并提交了指针'],
  ['flow.api.objects.read', 'API 读取了对象'],
])

function actor(kind: string) {
  if (apiWrites.has(kind)) return 'api'
  if (workerWrites.has(kind)) return 'worker'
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

function objectPath(value: string | null, run?: string) {
  if (!value) return null
  const match = objectPattern.exec(value)
  return match && uuid.test(match[1]) && uuid.test(match[2]) && (!run || match[1] === run) ? value : null
}

type Message = { role: 'user' | 'assistant' | 'tool', text: string, name?: string, status?: string }
type Checkpoint = { status: 'read' | 'unavailable' | 'absent', checkedAt: string | null,
  messages: Message[], fileCount: number, files: string[], omittedMessages: number }

const emptyCheckpoint: Checkpoint = {
  status: 'absent', checkedAt: null, messages: [], fileCount: 0, files: [], omittedMessages: 0,
}

async function inspectCheckpoint(storage: StorageClients, pointer: string, id: string, stepsUsed: number): Promise<Checkpoint> {
  try {
    const { loopState, files } = await readCheckpoint(storage.objectStore, pointer)
    if (loopState?.id !== id || loopState.stepsUsed !== stepsUsed) throw new Error('Checkpoint mismatch')
    const paths = Object.keys(files).sort()
    const recent = loopState.toolHistory.slice(-(limits.messages / 2)).flatMap(({ call, result }): Message[] => {
      const name = preview(call.name, 120)
      return [{ role: 'assistant', text: '调用 ' + name, name },
        { role: 'tool', text: preview(result.text), name, status: preview(result.status, 40) }]
    })
    return { status: 'read', checkedAt: new Date().toISOString(), messages: recent, fileCount: paths.length,
      files: paths.slice(0, limits.files).map(path => preview(path, 500)),
      omittedMessages: loopState.toolHistory.length * 2 - recent.length }
  } catch {
    return { ...emptyCheckpoint, status: 'unavailable', checkedAt: new Date().toISOString() }
  }
}

type CheckpointRead = { pointer: string, promise: Promise<Checkpoint> }
const checkpointReads = new WeakMap<StorageClients['objectStore'], Map<string, CheckpointRead>>()
function checkpointView(storage: StorageClients, run: RunRow) {
  if (!run.checkpoint_path) return Promise.resolve(emptyCheckpoint)
  const pointer = objectPath(run.checkpoint_path, run.id)
  if (!pointer?.startsWith('checkpoints/')) return Promise.resolve({ ...emptyCheckpoint, status: 'unavailable' as const })
  let cache = checkpointReads.get(storage.objectStore)
  if (!cache) checkpointReads.set(storage.objectStore, cache = new Map())
  const prior = cache.get(run.id)
  if (prior?.pointer === pointer) return prior.promise
  const promise = inspectCheckpoint(storage, pointer, run.id, run.steps_used)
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

export async function flowView(storage: StorageClients, id: string) {
  if (!uuid.test(id)) return null
  // One statement gives PG evidence a consistent snapshot while external I/O stays outside it.
  const { rows: [run] } = await storage.db.query<RunRow>(`
    SELECT r.id, r.task, r.model, r.status, r.lease_version, r.steps_used, r.answer, r.created_at, r.lease_expires_at,
      statement_timestamp() AS observed_at,
      COALESCE(r.status='running' AND r.lease_expires_at>statement_timestamp(), false) AS owns_lease,
      r.frozen_inputs->>'workspaceMode' AS workspace_mode, r.frozen_inputs#>>'{base,checkpointPath}' AS base_checkpoint_path,
      r.checkpoint_path, r.session_id, s.head_run_id AS head_run, h.checkpoint_path AS session_checkpoint_path,
      ARRAY(SELECT row_to_json(a) FROM (
        SELECT lease_version, worker, started_at, ended_at, outcome, sandbox_id, sandbox_bound_at, sandbox_closed_at
        FROM run_leases WHERE run_id=r.id ORDER BY lease_version DESC LIMIT ${limits.leases + 1}
      ) a) AS leases,
      ARRAY(SELECT row_to_json(d) FROM (
        SELECT step, outcome, input_tokens, output_tokens, cached_tokens, reasoning_tokens, model_input_path, model_input_gzip IS NOT NULL AS inline_context
        FROM model_calls WHERE run_id=r.id ORDER BY step DESC LIMIT ${limits.steps + 1}
      ) d) AS steps,
      ARRAY(SELECT row_to_json(e) FROM (
        SELECT seq, kind, detail, at FROM run_events WHERE run_id=r.id ORDER BY seq DESC LIMIT ${limits.events + 1}
      ) e) AS events,
      ARRAY(SELECT row_to_json(o) FROM (
        SELECT object_path, lease_version, created_at FROM stored_objects WHERE run_id=r.id
        ORDER BY (object_path IS NOT DISTINCT FROM r.checkpoint_path) DESC, created_at DESC, object_path LIMIT ${limits.objects + 1}
      ) o) AS objects
    FROM runs r
    LEFT JOIN sessions s ON s.id=r.session_id
    LEFT JOIN runs h ON h.id=s.head_run_id AND h.session_id=s.id
    WHERE r.id=$1`, [id])
  if (!run) return null

  const [checkpoint, redis] = await Promise.all([checkpointView(storage, run), storage.eventBus.readSignals(run.id)])
  const leases = run.leases.slice(0, limits.leases).map(lease => ({
    ...lease,
    worker: preview(lease.worker, 160),
  }))
  const current = run.owns_lease
    ? leases.find(lease => lease.lease_version === run.lease_version && lease.outcome === 'running' && !lease.ended_at) ?? null
    : null
  const sandboxLease = current ?? leases.find(lease => lease.sandbox_id)
  const sandbox = sandboxLease && {
    id: sandboxLease.sandbox_id, leaseVersion: sandboxLease.lease_version, boundAt: sandboxLease.sandbox_bound_at,
    closedAt: sandboxLease.sandbox_closed_at,
    status: !sandboxLease.sandbox_id ? 'unbound' : sandboxLease.sandbox_closed_at ? 'closed'
      : sandboxLease === current ? 'bound' : 'cleanup-unconfirmed',
  }
  const events = run.events.slice(0, limits.events).reverse().map(({seq, kind, detail, at}) => {
    const known = actor(kind) || ['paused', 'observation_missing'].includes(kind)
    return {
      seq, kind: known ? kind : 'other', at, actor: actor(kind),
      detail: extraEvents.get(kind) ?? (known && kind !== 'review' ? preview(detail, 320) : ''),
    }
  })
  const steps = run.steps.slice(0, limits.steps).reverse().map(row => ({
    step: row.step, outcome: preview(row.outcome, 50), input: row.input_tokens, output: row.output_tokens,
    cached: row.cached_tokens, reasoning: row.reasoning_tokens,
    modelInputPath: objectPath(row.model_input_path, run.id), context: row.model_input_path ? 'object' : row.inline_context ? 'pg' : 'missing',
  }))
  const active = objectPath(run.checkpoint_path, run.id)
  const contexts = new Map(steps.flatMap(d => d.modelInputPath ? [[d.modelInputPath, d.step]] : []))
  const registry = run.objects.slice(0, limits.objects).flatMap(row => {
    const object = objectPath(row.object_path, run.id)
    return object ? [{
      objectPath: object, leaseVersion: row.lease_version, registeredAt: row.created_at,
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
      leaseVersion: run.lease_version, stepsUsed: run.steps_used, createdAt: run.created_at.toISOString(),
      workspaceMode: run.workspace_mode === 'project' ? 'project' : 'demo', sessionId: run.session_id },
    database: storage.database,
    worker: { current, leaseExpiresAt: run.lease_expires_at?.toISOString() ?? null, leases },
    sandbox: sandbox ?? null,
    redis,
    storage: {
      backend: storage.storageBackend,
      pointers: { active, base: objectPath(run.base_checkpoint_path), session: objectPath(run.session_checkpoint_path, run.head_run ?? undefined) },
      registry, status: checkpoint.status, checkedAt: checkpoint.checkedAt,
      files: checkpoint.files, fileCount: checkpoint.fileCount,
    },
    steps, events, messages, omittedMessages: checkpoint.omittedMessages,
    truncated: {
      events: run.events.length > limits.events, leases: run.leases.length > limits.leases,
      steps: run.steps.length > limits.steps, objects: run.objects.length > limits.objects,
    },
  }
}
