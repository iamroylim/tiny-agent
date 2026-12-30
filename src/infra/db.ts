import { isDeepStrictEqual } from 'node:util'
import { projectFilesSchema, type ProjectFiles } from '../domains/project/files.ts'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Pool, PoolClient } from 'pg'
import { transaction } from './transaction.ts'
import { retrieve } from '../domains/memory/knowledge.ts'
import { span } from '../observability/trace.ts'
import { routeFor, type Route } from '../llm/router.ts'
import { Conflict, lineage, reserveSession, type SessionRef, type Base } from '../control/sessions.ts'
import { defaults, readSettings, type RuntimeSettings } from '../control/settings.ts'
import type { VerificationReport } from '../core/runtime.ts'
import type { Edit } from './local-workspace.ts'
import { personalPrompt, type PersonalContext, type PersonalInput } from '../domains/personal/agent.ts'
import { freezePersonal } from '../domains/personal/calendar.ts'

export type Approval = Edit & { id: string, tool?: string }
export type DebugMode = 'normal' | 'step' | 'handoff' | 'inspect'
export type Job = {
  single_step?: boolean
  context: { mode?:'agent'|'exercise'|'personal', personal?:PersonalContext, fileHash?:string, debug?:DebugMode, prompt?: {version:number,text:string}, docs?: {id:number,title:string,text:string}[], route?: Route,
    base?: Base, runtime?: RuntimeSettings, permission?: 'ask' | 'read-only' }
  session_id: string | null, parent_run_id: string | null, base_revision: number | null
  id: string, task: string, model: string, memory: string, epoch: number, steps: number,
  snapshot: string | null, status: string, approval: Approval | null, decision: boolean | null, answer: string | null
  verification?: VerificationReport | null, published?: boolean, elapsed_ms?: number
  leaseDeadline?: number, leaseGuardMs?: number
}
export class LostLease extends Error {
  name = 'LostLease'
}
export { Conflict }

export async function migrate(db: Pool) {
  await transaction(db, async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(837701)')
    await tx.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
    await tx.query('INSERT INTO tiny_runtime_config(config) VALUES ($1) ON CONFLICT DO NOTHING', [defaults])
    // Revision zero has never been edited. Existing Runs keep their frozen tool set.
    await tx.query('UPDATE tiny_runtime_config SET config=$1 WHERE revision=0 AND config<>$1::jsonb',[defaults])
  })
}

export async function event(tx: PoolClient, id: string, kind: string, detail: string) {
  await tx.query('INSERT INTO tiny_events(run_id,kind,detail) VALUES ($1,$2,$3)', [id, kind, detail])
  if (['queued','claim','waiting','approval','paused','resumed','requeued','handoff','done','failed','cancelled','undone'].includes(kind)) {
    // A debug hold belongs to one lease only. Never carry a held frame into another attempt.
    if (['claim','waiting','paused','requeued','handoff','done','failed','cancelled'].includes(kind)) {
      await tx.query('DELETE FROM tiny_debug_controls WHERE run_id=$1',[id])
    }
    // Capture the committed state transition in the same transaction as the event.
    await tx.query(`INSERT INTO tiny_debug_frames(run_id,epoch,step,phase,status,snapshot,payload)
      SELECT id,epoch,steps,$2,status,snapshot,jsonb_build_object('decision',decision,'approvalId',approval->>'id')
      FROM tiny_runs WHERE id=$1`,[id,kind])
  }
}

export async function submit(db: Pool, key: string, task: string, model: string,
  session?: SessionRef, permission: 'ask' | 'read-only' = 'ask', runtimeRevision?: number, debug: DebugMode = 'normal',
  {mode = 'exercise', files, personal, now = Date.now()}: {
    mode?:Job['context']['mode'], files?:ProjectFiles, personal?:PersonalInput, now?:number
  } = {}) {
  if ((mode === 'personal') !== !!personal) throw new Conflict('个人助手需要独立的任务参数')
  if (personal) {
    const needsModel = personal.kind === 'chat'
    if (needsModel !== (model !== 'offline')) throw new Conflict('个人任务与模型不匹配')
    if (!needsModel && personal.kind !== 'lesson') permission = 'read-only'
  }
  if (mode === 'agent' && model === 'offline') throw new Conflict('Agent 需要生成模型')
  if (files && (mode !== 'agent' || session?.revision)) throw new Conflict('仅新建 Agent 会话可以导入文件')
  const fileHash = files && createHash('sha256').update(JSON.stringify(Object.entries(projectFilesSchema.parse(files))
    .sort(([a],[b]) => a < b ? -1 : 1))).digest('hex')
  function original(row: Job) {
    if ((row.context.mode ?? 'exercise') !== mode || !isDeepStrictEqual(row.context.personal?.input,personal)
      || row.context.fileHash !== fileHash || (row.context.debug ?? 'normal') !== debug || row.task !== task || row.model !== model || row.session_id !== (session?.id ?? null)
      || row.base_revision !== (session?.revision ?? null) || (row.context.permission ?? 'ask') !== permission
      || (runtimeRevision !== undefined && (row.context.runtime?.revision ?? 0) !== runtimeRevision)) {
      throw new Conflict('同一幂等键不能提交不同任务')
    }
    return row.id
  }
  const previous = 'SELECT * FROM tiny_runs WHERE inbox_key=$1'
  // A retry must work even when its original route has since been removed.
  const receipt = (await db.query(previous, [key])).rows[0]
  if (receipt) return original(receipt)
  const started = Date.now()
  const docs = personal ? [] : (await retrieve(db, task.slice(0,2000).toWellFormed())).map(({id,title,text}) => ({id,title,text}))
  const context = { mode, fileHash, debug, permission, route: routeFor(model, true) }
  const ms = Date.now() - started
  return transaction(db, async tx => {
    const current = session && await reserveSession(tx, session, mode === 'agent' ? files ?? {} : undefined, !!personal)
    if (current) {
      const duplicate = (await tx.query(previous, [key])).rows[0]
      if (duplicate) return original(duplicate)
      if (current.mode !== mode || (files && !isDeepStrictEqual(files,current.base.initialFiles))) {
        throw new Conflict('工作区不匹配，请新建会话')
      }
      if (current.active || current.revision !== session!.revision) throw new Conflict('会话已有任务或版本已更新，请刷新')
    }
    const runtime = await readSettings(tx, true)
    if (runtimeRevision !== undefined && runtime.revision !== runtimeRevision) {
      throw new Conflict('运行配置已更新，请刷新后重新提交')
    }
    const profile = personal && await freezePersonal(tx,personal,now)
    if (profile) {
      runtime.config = {...runtime.config, systemPrompt:personalPrompt, enabledTools:[], askTools:[]}
    }
    // Ranking (including embedding I/O) is outside the lock. Recheck the selected IDs,
    // note and project prompt in the same statement snapshot that creates the Run.
    const { rows } = await tx.query(`INSERT INTO tiny_runs(id,inbox_key,task,model,memory,context,session_id,parent_run_id,base_revision,single_step)
      SELECT $1,$2,$3,$4,COALESCE($11::text,(SELECT note FROM tiny_memory WHERE scope='project'),''),
        $5::jsonb || jsonb_build_object(
          'prompt',CASE WHEN $11::text IS NULL THEN (SELECT jsonb_build_object('version',version,'text',text) FROM tiny_project_prompts ORDER BY version DESC LIMIT 1) END,
          'docs',COALESCE((SELECT jsonb_agg(c.item ORDER BY c.ord)
            FROM jsonb_array_elements($10::jsonb) WITH ORDINALITY c(item,ord)
            JOIN tiny_knowledge_docs d ON d.id=(c.item->>'id')::int WHERE d.approved AND d.revoked_at IS NULL),'[]'::jsonb)),
        $6,$7,$8,$9
      ON CONFLICT(inbox_key) DO NOTHING RETURNING id,context`, [randomUUID(), key, task, model,
        { ...context, personal:profile, runtime, base:current?.base ?? (mode === 'agent' ? {history:[],initialFiles:files ?? {}} : undefined) },
        current?.id, current?.head, current?.revision, debug==='step',JSON.stringify(docs),
        profile ? `本轮时间 ${profile.now}，出行提前 ${profile.travelMinutes} 分钟。` : null])
    if (rows.length) {
      const {prompt,docs:frozen} = rows[0].context
      await span(tx, rows[0].id, { id:'retrieve', name:profile ? '个人偏好快照' : '上下文检索', kind:'retrieval', status:'ok',
        start:started, ms, input:task, output:{ promptVersion:prompt?.version, personal:profile, sources:frozen.map((d:{title:string})=>d.title), runtimeRevision:runtime.revision } })
      await event(tx, rows[0].id, 'queued', '已接收任务')
      return rows[0].id as string
    }
    return original((await tx.query(previous, [key])).rows[0])
  })
}

export async function dispatchDaily(db: Pool, now = Date.now()) {
  const {rows:[row]} = await db.query('SELECT next_at FROM tiny_personal_profile WHERE next_at<=$1',[new Date(now)])
  if (!row) return
  const due = row.next_at.toISOString()
  try {
    return await submit(db,'daily:'+due,'每日检查未来七天的日程','offline',undefined,'read-only',undefined,'normal',
      {mode:'personal',personal:{kind:'daily',due},now})
  } catch (e) {
    if (!(e instanceof Conflict)) throw e
  }
}

export function claim(db: Pool, worker: string, leaseMs: number) {
  return transaction(db, async tx => {
    const job = (await tx.query<Job>(`UPDATE tiny_runs SET status='running', epoch=epoch+1,
      lease_until=clock_timestamp()+$1*interval '1 millisecond'
      WHERE id=(SELECT id FROM tiny_runs WHERE status='queued'
        OR (status='running' AND lease_until <= clock_timestamp())
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [leaseMs])).rows[0]
    if (!job) return
    await tx.query("UPDATE tiny_attempts SET outcome='expired',ended_at=now() WHERE run_id=$1 AND outcome='running'", [job.id])
    await tx.query('INSERT INTO tiny_attempts(run_id,epoch,worker) VALUES ($1,$2,$3)', [job.id, job.epoch, worker])
    await event(tx, job.id, 'claim', worker + ' · epoch ' + job.epoch)
    const base = job.context.base
    if (job.session_id && job.parent_run_id && base) base.history = await lineage(tx,job.session_id,job.parent_run_id)
    job.leaseDeadline = Date.now() + leaseMs
    job.leaseGuardMs = Math.min(3000, Math.floor(leaseMs / 4))
    return job
  })
}

// Check the lease in the same short transaction as every publish, never across model or object I/O.
export async function owned<T>(db: Pool, job: Job, work: (tx: PoolClient) => Promise<T>) {
  return transaction(db, async tx => {
    const locked = await tx.query(`SELECT 1 FROM tiny_runs WHERE id=$1 AND epoch=$2
      AND status='running' AND lease_until>clock_timestamp() FOR UPDATE`, [job.id, job.epoch])
    if (!locked.rowCount) throw new LostLease()
    return work(tx)
  })
}

export async function renew(db: Pool, job: Job, leaseMs: number) {
  const row = await db.query(`UPDATE tiny_runs SET lease_until=clock_timestamp()+$3*interval '1 millisecond'
    WHERE id=$1 AND epoch=$2 AND status='running' AND lease_until>clock_timestamp()`, [job.id, job.epoch, leaseMs])
  if (!row.rowCount) throw new LostLease()
  job.leaseDeadline = Date.now() + leaseMs
}

export function requeue(db: Pool, job: Job) {
  return owned(db, job, async tx => {
    await tx.query("UPDATE tiny_runs SET status='queued',lease_until=NULL WHERE id=$1", [job.id])
    await tx.query("UPDATE tiny_attempts SET outcome='requeued',ended_at=now() WHERE run_id=$1 AND epoch=$2", [job.id, job.epoch])
    await event(tx, job.id, 'requeued', 'Worker 优雅停机，已释放租约等待接管')
  })
}

export function release(db: Pool, job: Job, status: 'done' | 'failed' | 'waiting', detail: string,
  approval?: Approval, publish = false, verification?: VerificationReport) {
  return owned(db, job, async tx => {
    let didPublish = false
    if (status === 'done' && job.session_id && publish) {
      const updated = await tx.query(`UPDATE tiny_sessions SET head_run_id=$2,revision=revision+1
        WHERE id=$1 AND revision=$3 AND head_run_id IS NOT DISTINCT FROM $4
        AND EXISTS (SELECT 1 FROM tiny_runs WHERE id=$2 AND session_id=$1 AND snapshot=$5)`,
        [job.session_id,job.id,job.base_revision,job.parent_run_id,job.snapshot])
      if (!updated.rowCount) throw new Conflict('工作区版本已变化')
      didPublish = true
      await event(tx, job.id, 'published', '会话已发布新版本')
    }
    await tx.query(`UPDATE tiny_runs SET status=$2,lease_until=NULL,approval=$3,decision=NULL,answer=$4,
      verification=COALESCE($5::jsonb,verification),published=published OR $6
      WHERE id=$1`, [job.id, status, approval ?? null, approval ? null : detail,
      verification ? JSON.stringify(verification) : null, didPublish])
    await tx.query('UPDATE tiny_attempts SET outcome=$3,ended_at=now() WHERE run_id=$1 AND epoch=$2', [job.id, job.epoch, status])
    await event(tx, job.id, status, approval ? '等待确认 ' + approval.path : status === 'done' ? '本轮已结束' : detail)
  })
}

export function action(db: Pool, id: string, choice?: { id: string, allow: boolean, snapshot?:string }) {
  return transaction(db, async tx => {
    const changed = choice
      ? await tx.query(`UPDATE tiny_runs SET decision=$3,status='queued'
          WHERE id=$1 AND status='waiting' AND approval->>'id'=$2 AND ($4::text IS NULL OR snapshot=$4) RETURNING epoch`, [id, choice.id, choice.allow,choice.snapshot])
      : await tx.query(`UPDATE tiny_runs SET status='cancelled',lease_until=NULL,approval=NULL,decision=NULL
          WHERE id=$1 AND status IN ('waiting','running','queued','paused') RETURNING epoch`, [id])
    if (!changed.rowCount) throw new Conflict('状态已变化，请刷新')
    if (choice?.snapshot) await event(tx,id,'flow.control.objects.read','审批前已读取检查点')
    if (!choice) await tx.query("UPDATE tiny_attempts SET outcome='cancelled',ended_at=now() WHERE run_id=$1 AND outcome='running'", [id])
    await event(tx, id, choice ? 'approval' : 'cancelled', choice ? choice.allow ? '本次批准' : '本次拒绝' : '任务已取消')
    return changed.rows[0]?.epoch as number | undefined
  })
}

export function interrupt(db: Pool, id: string, pause: boolean, epoch: number, step = false) {
  return transaction(db, async tx => {
    const result = pause
      ? await tx.query(`UPDATE tiny_runs SET status='paused',lease_until=NULL
          WHERE id=$1 AND epoch=$2 AND status IN ('queued','running','waiting')`,[id,epoch])
      : await tx.query(`UPDATE tiny_runs SET status=CASE WHEN approval IS NOT NULL AND decision IS NULL
          THEN 'waiting' ELSE 'queued' END,single_step=$3 WHERE id=$1 AND epoch=$2 AND status='paused'`,[id,epoch,step])
    if (!result.rowCount) throw new Conflict('任务状态已变化')
    if (pause) await tx.query(`UPDATE tiny_attempts SET outcome='paused',ended_at=now()
      WHERE run_id=$1 AND epoch=$2 AND outcome='running'`,[id,epoch])
    await event(tx,id,pause?'paused':'resumed',pause?'已打断，保留检查点':'继续原任务，保留预算和审批约束')
  })
}

export function undo(db: Pool, id: string, revision: number) {
  return transaction(db, async tx => {
    const {rows:[head]} = await tx.query(`SELECT * FROM tiny_sessions
      WHERE head_run_id=$1 AND revision=$2 AND NOT personal FOR UPDATE`, [id, revision])
    if (!head) throw new Conflict('只能撤销当前会话的最新一轮')
    const result = await tx.query(`UPDATE tiny_sessions s SET head_run_id=r.parent_run_id,revision=s.revision+1
      FROM tiny_runs r WHERE s.id=$1 AND r.id=s.head_run_id AND r.session_id=s.id AND r.status='done'
      AND NOT EXISTS (SELECT 1 FROM tiny_runs WHERE session_id=s.id AND status IN ('queued','running','waiting','paused'))`,[head.id])
    if (!result.rowCount) throw new Conflict('请先结束或取消当前任务')
    await event(tx,id,'undone','本轮已从会话撤销，原始记录保留')
  })
}
