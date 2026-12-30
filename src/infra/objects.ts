import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { Pool, PoolClient } from 'pg'
import { event, LostLease, owned, type Job } from './db.ts'
import type { Prepared } from '../core/context.ts'
import type { Base } from '../control/sessions.ts'
import { projectFilesSchema, type ProjectFiles } from '../domains/project/files.ts'
import { fixture } from '../llm/model.ts'
import type { Run } from '../core/runtime.ts'

export type Snapshot = { run: Run, source: string, files?: ProjectFiles }
export type Objects = {
  put(key: string, data: Buffer, signal?: AbortSignal): Promise<void>
  get(key: string, signal?: AbortSignal): Promise<Uint8Array>
  remove(key: string, signal?: AbortSignal): Promise<void>
  close(): void
}

export function resolveObjectTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 50) return Math.floor(override)
  const raw = process.env.TINY_OBJECT_TIMEOUT_MS
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 50) return Math.floor(n)
  }
  return 15_000
}

export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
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

export function files(dir: string): Objects {
  return {
    async put(key, data, signal) {
      signal?.throwIfAborted()
      const path = join(dir, key)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, data, { flag: 'wx', mode: 0o600, signal })
    },
    get: (key, signal) => readFile(join(dir, key), { signal }),
    remove: (key, signal) => withAbort(rm(join(dir, key), { force: true }), signal),
    close() {},
  }
}

export async function bucket(endpoint: string, name: string, accessKeyId: string, secretAccessKey: string): Promise<Objects> {
  const sdk = await import('@aws-sdk/client-s3')
  const s3 = new sdk.S3Client({
    endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 2, requestChecksumCalculation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 2000, requestTimeout: 10000, throwOnRequestTimeout: true },
  })
  const Bucket = name
  return {
    async put(Key, Body, signal) {
      await s3.send(new sdk.PutObjectCommand({ Bucket, Key, Body, IfNoneMatch: '*' }), signal ? { abortSignal: signal } : undefined)
    },
    async get(Key, signal) {
      const response = await s3.send(new sdk.GetObjectCommand({ Bucket, Key }), signal ? { abortSignal: signal } : undefined)
      return withAbort(response.Body!.transformToByteArray(), signal)
    },
    async remove(Key, signal) {
      await s3.send(new sdk.DeleteObjectCommand({ Bucket, Key }), signal ? { abortSignal: signal } : undefined)
    },
    close() { s3.destroy() },
  }
}

export class StorageUnavailable extends Error {}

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

export async function readSnapshot(objects: Objects, key: string, signal?: AbortSignal, timeoutMs?: number): Promise<Snapshot> {
  const bytes = await transfer(active => objects.get(key, active), signal, timeoutMs)
  return JSON.parse(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }).toString())
}

export async function baseFiles(objects: Objects, base?: Base, signal?: AbortSignal, timeoutMs?: number): Promise<ProjectFiles> {
  if (!base?.key) return projectFilesSchema.parse(base?.initialFiles)
  const state = await readSnapshot(objects, base.key, signal, timeoutMs)
  if (state.run.id !== base.headId || state.run.end?.reason !== 'done') throw new Error('Invalid session head.')
  return projectFilesSchema.parse(state.files)
}

export async function baseSource(objects: Objects, base?: Base, signal?: AbortSignal, timeoutMs?: number) {
  if (!base) return fixture
  if (base.key) {
    const state = await readSnapshot(objects, base.key, signal, timeoutMs)
    if (state.run.id !== (base.headId ?? base.history.at(-1)?.id) || state.run.end?.reason !== 'done') throw new Error('Invalid session head.')
    return state.source
  }
  if (base.initial === undefined || base.history.length) throw new Error('Missing session base.')
  return base.initial
}

export async function publish(db: Pool, objects: Objects, job: Job, value: Snapshot,
  committed?: (tx:PoolClient)=>Promise<void>, signal?: AbortSignal, timeoutMs?: number,
  measureElapsedMs?: () => number) {
  signal?.throwIfAborted()
  // Abort before object I/O if local lease headroom is too tight; PG owned() remains authoritative.
  if (job.leaseDeadline !== undefined && job.leaseDeadline - Date.now() < (job.leaseGuardMs ?? 3000)) {
    throw new LostLease()
  }
  const putStarted = Date.now()
  const key = 'state/' + job.id + '/' + job.epoch + '/' + randomUUID() + '.json.gz'
  const { steps, pending } = value.run
  await db.query('INSERT INTO tiny_objects(key,run_id,epoch) VALUES ($1,$2,$3)', [key, job.id, job.epoch])
  // A timed-out PUT may have succeeded. Retrying uses a fresh key on the next claim.
  const content = Buffer.from(JSON.stringify(value))
  if (content.byteLength>16*1024*1024) throw new Error('Checkpoint too large.')
  const limit = resolveObjectTimeoutMs(timeoutMs)
  const deadline = AbortSignal.timeout(limit)
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    await withAbort(objects.put(key, gzipSync(content), active), active)
  } catch {
    if (signal?.aborted) throw signal.reason
    throw new StorageUnavailable('unavailable')
  }
  signal?.throwIfAborted()
  const baseElapsed = Math.max(0, Math.round(value.run.budget?.elapsedMs ?? 0))
  // Measure elapsed active time after the checkpoint upload completes so slow uploads count against maxWallMs.
  const persistedElapsedMs = measureElapsedMs
    ? Math.max(baseElapsed, Math.round(measureElapsedMs()))
    : baseElapsed + Math.max(0, Date.now() - putStarted)
  await owned(db, job, async tx => {
    await tx.query(`UPDATE tiny_runs SET snapshot=$2,steps=$3,elapsed_ms=GREATEST(elapsed_ms,$5),
      decision=CASE WHEN $4 THEN decision END,approval=CASE WHEN $4 THEN approval END WHERE id=$1`,
      [job.id, key, steps, !!pending, persistedElapsedMs])
    await event(tx, job.id, 'flow.worker.objects.write', '已上传检查点并切换版本指针')
    await committed?.(tx)
    if (steps > job.steps) {
      await tx.query('INSERT INTO tiny_dispatches(run_id,step) VALUES ($1,$2)', [job.id, steps])
      await event(tx, job.id, 'dispatch', '第 ' + steps + ' 次模型决策已计入预算')
    }
  })
  job.steps = steps
  job.snapshot = key
  job.elapsed_ms = Math.max(job.elapsed_ms ?? 0, persistedElapsedMs)
}

// Inspector payloads are observations, not recovery checkpoints. A failed upload
// may lose the preview but must not change which operation is approved.
export async function recordContext(db:Pool, objects:Objects, job:Job, step:number,
  {messages,tools,report}: Pick<Prepared,'messages'|'tools'|'report'>, signal?: AbortSignal, timeoutMs?: number) {
  const raw = Buffer.from(JSON.stringify({messages,tools}))
  const body = gzipSync(raw)
  const large = raw.length>32*1024
  let key:string|null = null
  if (large) {
    key = 'state/'+job.id+'/'+job.epoch+'/context-'+randomUUID()+'.json.gz'
    await db.query('INSERT INTO tiny_objects(key,run_id,epoch) VALUES ($1,$2,$3)',[key,job.id,job.epoch])
    const limit = resolveObjectTimeoutMs(timeoutMs)
    const deadline = AbortSignal.timeout(limit)
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline
    try { await withAbort(objects.put(key,body,active), active) } catch {
      if (signal?.aborted) throw signal.reason
      key = null
    }
  }
  await owned(db,job,async tx=>{
    const row=await tx.query(`UPDATE tiny_dispatches SET context_report=$3,context_payload=$4,context_key=$5
      WHERE run_id=$1 AND step=$2 AND outcome='pending'`,[job.id,step,report,large?null:body,key])
    if (!row.rowCount) throw new Error('Missing dispatch for context.')
    if (large && !key) await event(tx,job.id,'observation_missing','未存入本步模型输入，预算记录已保留')
  })
}
export async function readContext(objects:Objects, row:{context_key:string|null,context_payload:Buffer|null}, signal?: AbortSignal) {
  const data = row.context_key ? await transfer(active => objects.get(row.context_key!, active), signal) : row.context_payload
  if (!data) return
  return JSON.parse(gunzipSync(data,{maxOutputLength:32*1024*1024}).toString())
}

// A live writer may still be uploading. Never sweep its epoch or the committed pointer.
export async function collect(db: Pool, objects: Objects) {
  const { rows } = await db.query(`SELECT o.key FROM tiny_objects o JOIN tiny_runs r ON r.id=o.run_id
    WHERE o.key IS DISTINCT FROM r.snapshot AND (r.status<>'running' OR o.epoch<>r.epoch)
      AND NOT EXISTS (SELECT 1 FROM tiny_dispatches d WHERE d.context_key=o.key)
    AND o.created_at<now()-interval '1 hour' LIMIT 32`)
  for (const row of rows) {
    await objects.remove(row.key)
    await db.query('DELETE FROM tiny_objects WHERE key=$1', [row.key])
  }
  return rows.length
}
