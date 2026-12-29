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
  put(key: string, data: Buffer): Promise<void>
  get(key: string): Promise<Uint8Array>
  remove(key: string): Promise<void>
  close(): void
}

export function files(dir: string): Objects {
  return {
    async put(key, data) {
      const path = join(dir, key)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, data, { flag: 'wx', mode: 0o600 })
    },
    get: key => readFile(join(dir, key)),
    remove: key => rm(join(dir, key), { force: true }),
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
    async put(Key, Body) {
      await s3.send(new sdk.PutObjectCommand({ Bucket, Key, Body, IfNoneMatch: '*' }))
    },
    async get(Key) {
      const response = await s3.send(new sdk.GetObjectCommand({ Bucket, Key }))
      return response.Body!.transformToByteArray()
    },
    async remove(Key) { await s3.send(new sdk.DeleteObjectCommand({ Bucket, Key })) },
    close() { s3.destroy() },
  }
}

export class StorageUnavailable extends Error {}

async function transfer<T>(io: () => Promise<T>): Promise<T> {
  try { return await io() } catch {
    await new Promise(resolve => setTimeout(resolve, 120))
    try { return await io() } catch { throw new StorageUnavailable() }
  }
}

export async function readSnapshot(objects: Objects, key: string): Promise<Snapshot> {
  return JSON.parse(gunzipSync(await transfer(() => objects.get(key)), { maxOutputLength: 16*1024*1024 }).toString())
}

export async function baseFiles(objects: Objects, base?: Base): Promise<ProjectFiles> {
  if (!base?.key) return projectFilesSchema.parse(base?.initialFiles)
  const state = await readSnapshot(objects,base.key)
  if (state.run.id !== base.headId || state.run.end?.reason !== 'done') throw new Error('Invalid session head.')
  return projectFilesSchema.parse(state.files)
}

export async function baseSource(objects: Objects, base?: Base) {
  if (!base) return fixture
  if (base.key) {
    const state = await readSnapshot(objects, base.key)
    if (state.run.id !== (base.headId ?? base.history.at(-1)?.id) || state.run.end?.reason !== 'done') throw new Error('Invalid session head.')
    return state.source
  }
  if (base.initial === undefined || base.history.length) throw new Error('Missing session base.')
  return base.initial
}

export async function publish(db: Pool, objects: Objects, job: Job, value: Snapshot,
  committed?: (tx:PoolClient)=>Promise<void>) {
  // Abort before object I/O if local lease headroom is too tight; PG owned() remains authoritative.
  if (job.leaseDeadline !== undefined && job.leaseDeadline - Date.now() < (job.leaseGuardMs ?? 3000)) {
    throw new LostLease()
  }
  const key = 'state/' + job.id + '/' + job.epoch + '/' + randomUUID() + '.json.gz'
  const { steps, pending } = value.run
  await db.query('INSERT INTO tiny_objects(key,run_id,epoch) VALUES ($1,$2,$3)', [key, job.id, job.epoch])
  // A timed-out PUT may have succeeded. Retrying uses a fresh key on the next claim.
  const content = Buffer.from(JSON.stringify(value))
  if (content.byteLength>16*1024*1024) throw new Error('Checkpoint too large.')
  try { await objects.put(key, gzipSync(content)) }
  catch { throw new StorageUnavailable('unavailable') }
  await owned(db, job, async tx => {
    await tx.query(`UPDATE tiny_runs SET snapshot=$2,steps=$3,
      decision=CASE WHEN $4 THEN decision END,approval=CASE WHEN $4 THEN approval END WHERE id=$1`,
      [job.id, key, steps, !!pending])
    await event(tx, job.id, 'flow.worker.objects.write', '已上传检查点并切换版本指针')
    await committed?.(tx)
    if (steps > job.steps) {
      await tx.query('INSERT INTO tiny_dispatches(run_id,step) VALUES ($1,$2)', [job.id, steps])
      await event(tx, job.id, 'dispatch', '第 ' + steps + ' 次模型决策已计入预算')
    }
  })
  job.steps = steps
  job.snapshot = key
}

// Inspector payloads are observations, not recovery checkpoints. A failed upload
// may lose the preview but must not change which operation is approved.
export async function recordContext(db:Pool, objects:Objects, job:Job, step:number,
  {messages,tools,report}: Pick<Prepared,'messages'|'tools'|'report'>) {
  const raw = Buffer.from(JSON.stringify({messages,tools}))
  const body = gzipSync(raw)
  const large = raw.length>32*1024
  let key:string|null = null
  if (large) {
    key = 'state/'+job.id+'/'+job.epoch+'/context-'+randomUUID()+'.json.gz'
    await db.query('INSERT INTO tiny_objects(key,run_id,epoch) VALUES ($1,$2,$3)',[key,job.id,job.epoch])
    try { await objects.put(key,body) } catch { key = null }
  }
  await owned(db,job,async tx=>{
    const row=await tx.query(`UPDATE tiny_dispatches SET context_report=$3,context_payload=$4,context_key=$5
      WHERE run_id=$1 AND step=$2 AND outcome='pending'`,[job.id,step,report,large?null:body,key])
    if (!row.rowCount) throw new Error('Missing dispatch for context.')
    if (large && !key) await event(tx,job.id,'observation_missing','未存入本步模型输入，预算记录已保留')
  })
}
export async function readContext(objects:Objects, row:{context_key:string|null,context_payload:Buffer|null}) {
  const data = row.context_key ? await transfer(()=>objects.get(row.context_key!)) : row.context_payload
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
