import { randomUUID } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { Pool, PoolClient } from 'pg'
import { appendRunEvent, LeaseLostError, withLease, type LeasedRun } from './db.ts'
import { withAbort, type ObjectStore } from './object-store.ts'
import type { PreparedModelInput } from '../core/context.ts'
import type { SessionBase } from './sessions.ts'
import { projectFilesSchema, type ProjectFiles } from '../domains/project/files.ts'
import { sampleFiles } from '../llm/model.ts'
import type { LoopState } from '../core/runtime.ts'

export type Checkpoint = { loopState: LoopState, files: ProjectFiles }

export class StorageUnavailable extends Error {}

export function resolveObjectTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 50) return Math.floor(override)
  const raw = process.env.TINY_OBJECT_TIMEOUT_MS
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 50) return Math.floor(n)
  }
  return 15_000
}

async function abortableDelay(ms: number, signal?: AbortSignal) {
  if (!signal) {
    await new Promise(resolve => setTimeout(resolve, ms))
    return
  }
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function transfer<T>(io: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  const limit = resolveObjectTimeoutMs(timeoutMs)
  const attempt = async () => {
    signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(limit)
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      return await withAbort(io(active), active)
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (deadline.aborted) throw new StorageUnavailable('object timeout')
      throw error
    }
  }
  try {
    return await attempt()
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    if (error instanceof StorageUnavailable) throw error
    await abortableDelay(120, signal)
    try {
      return await attempt()
    } catch (retryError) {
      if (signal?.aborted) throw signal.reason
      throw new StorageUnavailable(retryError instanceof Error ? retryError.message : 'unavailable')
    }
  }
}

export async function readCheckpoint(
  objectStore: ObjectStore, objectPath: string, signal?: AbortSignal, timeoutMs?: number,
): Promise<Checkpoint> {
  const bytes = await transfer(active => objectStore.get(objectPath, active), signal, timeoutMs)
  return JSON.parse(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }).toString())
}

export async function readSessionFiles(
  objectStore: ObjectStore, base?: SessionBase, signal?: AbortSignal, timeoutMs?: number,
): Promise<ProjectFiles> {
  signal?.throwIfAborted()
  if (!base) return { ...sampleFiles }
  if (!base.checkpointPath) {
    if (!base.initialFiles || base.conversationHistory.length) throw new Error('Missing session base.')
    return projectFilesSchema.parse(base.initialFiles)
  }
  const checkpoint = await readCheckpoint(objectStore, base.checkpointPath, signal, timeoutMs)
  if (checkpoint.loopState.id !== (base.headRunId ?? base.conversationHistory.at(-1)?.id)
    || checkpoint.loopState.stopResult?.reason !== 'done') {
    throw new Error('Invalid session head.')
  }
  return projectFilesSchema.parse(checkpoint.files)
}

export async function commitCheckpoint(
  db: Pool,
  objectStore: ObjectStore,
  run: LeasedRun,
  value: Checkpoint,
  committed?: (tx: PoolClient) => Promise<void>,
  signal?: AbortSignal,
  timeoutMs?: number,
  measureElapsedMs?: () => number,
) {
  signal?.throwIfAborted()
  // Abort before object I/O if local lease headroom is too tight; PG withLease() remains authoritative.
  if (run.leaseDeadlineMs !== undefined && run.leaseDeadlineMs - Date.now() < (run.leaseGuardMs ?? 3000)) {
    throw new LeaseLostError()
  }
  const putStarted = Date.now()
  const objectPath = 'checkpoints/' + run.id + '/' + run.lease_version + '/' + randomUUID() + '.json.gz'
  const { stepsUsed, pendingToolCall } = value.loopState
  await db.query('INSERT INTO stored_objects(object_path,run_id,lease_version) VALUES ($1,$2,$3)', [objectPath, run.id, run.lease_version])
  // A timed-out PUT may have succeeded. Retrying uses a fresh path on the next lease.
  const content = Buffer.from(JSON.stringify(value))
  if (content.byteLength > 16 * 1024 * 1024) throw new Error('Checkpoint too large.')
  const limit = resolveObjectTimeoutMs(timeoutMs)
  const deadline = AbortSignal.timeout(limit)
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    await withAbort(objectStore.put(objectPath, gzipSync(content), active), active)
  } catch {
    if (signal?.aborted) throw signal.reason
    throw new StorageUnavailable('unavailable')
  }
  signal?.throwIfAborted()
  const baseElapsed = Math.max(0, Math.round(value.loopState.budgetUsage?.elapsedMs ?? 0))
  // Measure elapsed active time after the checkpoint upload completes so slow uploads count against maxWallMs.
  const persistedElapsedMs = measureElapsedMs
    ? Math.max(baseElapsed, Math.round(measureElapsedMs()))
    : baseElapsed + Math.max(0, Date.now() - putStarted)
  await withLease(db, run, async tx => {
    await tx.query(`UPDATE runs SET checkpoint_path=$2,steps_used=$3,elapsed_ms=GREATEST(elapsed_ms,$5),
      approval_allowed=CASE WHEN $4 THEN approval_allowed END,
      approval_request=CASE WHEN $4 THEN approval_request END WHERE id=$1`,
      [run.id, objectPath, stepsUsed, !!pendingToolCall, persistedElapsedMs])
    await appendRunEvent(tx, run.id, 'flow.worker.objects.write', '已上传检查点并切换版本指针')
    await committed?.(tx)
    if (stepsUsed > run.steps_used) {
      await tx.query('INSERT INTO model_calls(run_id,step) VALUES ($1,$2)', [run.id, stepsUsed])
      await appendRunEvent(tx, run.id, 'step_reserved', '第 ' + stepsUsed + ' 次决策步已计入预算')
    }
  })
  run.steps_used = stepsUsed
  run.checkpoint_path = objectPath
  run.elapsed_ms = Math.max(run.elapsed_ms ?? 0, persistedElapsedMs)
}

// Inspector payloads are observations, not recovery checkpoints. A failed upload
// may lose the preview but must not change which operation is approved.
export async function saveModelInput(
  db: Pool,
  objectStore: ObjectStore,
  run: LeasedRun,
  step: number,
  { messages, tools, report }: Pick<PreparedModelInput, 'messages' | 'tools' | 'report'>,
  signal?: AbortSignal,
  timeoutMs?: number,
) {
  signal?.throwIfAborted()
  const raw = Buffer.from(JSON.stringify({ messages, tools }))
  const body = gzipSync(raw)
  const large = raw.length > 32 * 1024
  let objectPath: string | null = null
  if (large) {
    objectPath = 'model-inputs/' + run.id + '/' + run.lease_version + '/' + randomUUID() + '.json.gz'
    await db.query('INSERT INTO stored_objects(object_path,run_id,lease_version) VALUES ($1,$2,$3)', [objectPath, run.id, run.lease_version])
    const limit = resolveObjectTimeoutMs(timeoutMs)
    const deadline = AbortSignal.timeout(limit)
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline
    try { await withAbort(objectStore.put(objectPath, body, active), active) } catch {
      if (signal?.aborted) throw signal.reason
      objectPath = null
    }
  }
  await withLease(db, run, async tx => {
    const row = await tx.query(`UPDATE model_calls SET budget_report=$3,model_input_gzip=$4,model_input_path=$5
      WHERE run_id=$1 AND step=$2 AND outcome='pending'`, [run.id, step, report, large ? null : body, objectPath])
    if (!row.rowCount) throw new Error('Missing model call record for context.')
    if (large && !objectPath) await appendRunEvent(tx, run.id, 'observation_missing', '未存入本步模型输入，预算记录已保留')
  })
}

export async function readModelInput(
  objectStore: ObjectStore,
  row: { model_input_path: string | null, model_input_gzip: Buffer | null },
  signal?: AbortSignal,
) {
  const data = row.model_input_path ? await transfer(active => objectStore.get(row.model_input_path!, active), signal) : row.model_input_gzip
  if (!data) return
  return JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 * 1024 }).toString())
}

// A live writer may still be uploading. Never sweep its lease_version or the committed pointer.
export async function deleteOrphanObjects(db: Pool, objectStore: ObjectStore) {
  const { rows } = await db.query(`SELECT o.object_path FROM stored_objects o JOIN runs r ON r.id=o.run_id
    WHERE o.object_path IS DISTINCT FROM r.checkpoint_path AND (r.status<>'running' OR o.lease_version<>r.lease_version)
      AND NOT EXISTS (SELECT 1 FROM model_calls m WHERE m.model_input_path=o.object_path)
    AND o.created_at<now()-interval '1 hour' LIMIT 32`)
  for (const row of rows) {
    await objectStore.remove(row.object_path)
    await db.query('DELETE FROM stored_objects WHERE object_path=$1', [row.object_path])
  }
  return rows.length
}
