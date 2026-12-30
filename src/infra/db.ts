import { isDeepStrictEqual } from 'node:util'
import { projectFilesSchema, type ProjectFiles } from '../domains/project/files.ts'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Pool, PoolClient } from 'pg'
import { transaction } from './transaction.ts'
import { retrieve } from '../domains/memory/knowledge.ts'
import { recordSpan } from '../observability/trace.ts'
import { resolveModelRoute, type ModelRoute } from '../llm/router.ts'
import { Conflict, loadConversationHistory, lockSessionForSubmission, type SessionRef, type SessionBase } from './sessions.ts'
import { defaults, readSettings, type RuntimeSettings } from './settings.ts'
import { sampleFiles } from '../llm/model.ts'
import type { VerificationReport } from '../core/runtime.ts'
import type { Edit } from '../cli/workspace.ts'

export type ApprovalRequest = Edit & { id: string, tool?: string }
export type WorkspaceMode = 'project' | 'demo'
export type DebugMode = 'off' | 'pause-after-tool' | 'expire-first-lease' | 'break-on-start'

export type FrozenInputs = {
  workspaceMode?: WorkspaceMode
  fileHash?: string
  debug?: DebugMode
  prompt?: { version: number, text: string }
  retrievedDocs?: { id: number, title: string, text: string }[]
  route?: ModelRoute
  base?: SessionBase
  runtime?: RuntimeSettings
  permission?: 'ask' | 'read-only'
}

export type RunRow = {
  id: string
  idempotency_key: string
  task: string
  model: string
  shared_note: string
  status: string
  lease_version: number
  lease_expires_at: string | null
  checkpoint_path: string | null
  steps_used: number
  approval_request: ApprovalRequest | null
  approval_allowed: boolean | null
  answer: string | null
  verification?: VerificationReport | null
  published?: boolean
  elapsed_ms?: number
  session_id: string | null
  parent_run_id: string | null
  base_revision: number | null
  frozen_inputs: FrozenInputs
  pause_after_tool: boolean
}

export type LeasedRun = RunRow & {
  leaseDeadlineMs?: number
  leaseGuardMs?: number
}

export class LeaseLostError extends Error {
  name = 'LeaseLostError'
}

export { Conflict }

export async function migrate(db: Pool) {
  await transaction(db, async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(837701)')
    await tx.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
    await tx.query('INSERT INTO runtime_config(config) VALUES ($1) ON CONFLICT DO NOTHING', [defaults])
    // Revision zero has never been edited. Existing Runs keep their frozen tool set.
    await tx.query('UPDATE runtime_config SET config=$1 WHERE revision=0 AND config<>$1::jsonb', [defaults])
  })
}

export async function appendRunEvent(tx: PoolClient, id: string, kind: string, detail: string) {
  await tx.query('INSERT INTO run_events(run_id,kind,detail) VALUES ($1,$2,$3)', [id, kind, detail])
  if (['queued', 'claim', 'waiting', 'approval', 'paused', 'resumed', 'requeued', 'handoff', 'done', 'failed', 'cancelled', 'undone'].includes(kind)) {
    // A debug hold belongs to one lease only. Never carry a paused frame into another lease.
    if (['claim', 'waiting', 'paused', 'requeued', 'handoff', 'done', 'failed', 'cancelled'].includes(kind)) {
      await tx.query('DELETE FROM debug_controls WHERE run_id=$1', [id])
    }
    // Capture the committed state transition in the same transaction as the event.
    await tx.query(`INSERT INTO debug_frames(run_id,lease_version,step,phase,status,checkpoint_path,payload)
      SELECT id,lease_version,steps_used,$2,status,checkpoint_path,
        jsonb_build_object('approvalAllowed',approval_allowed,'approvalId',approval_request->>'id')
      FROM runs WHERE id=$1`, [id, kind])
  }
}

export async function submitRun(
  db: Pool,
  idempotencyKey: string,
  task: string,
  model: string,
  session?: SessionRef,
  permission: 'ask' | 'read-only' = 'ask',
  runtimeRevision?: number,
  debug: DebugMode = 'off',
  { workspaceMode = 'demo', files }: { workspaceMode?: WorkspaceMode, files?: ProjectFiles } = {},
) {
  if (workspaceMode === 'project' && model === 'mock') throw new Conflict('项目对话需要生成模型')
  if (files && (workspaceMode !== 'project' || session?.revision)) throw new Conflict('仅新建项目会话可以导入文件')
  const fileHash = files && createHash('sha256').update(JSON.stringify(Object.entries(projectFilesSchema.parse(files))
    .sort(([a], [b]) => a < b ? -1 : 1))).digest('hex')

  function verifyDuplicateSubmission(row: RunRow) {
    if ((row.frozen_inputs.workspaceMode ?? 'demo') !== workspaceMode
      || row.frozen_inputs.fileHash !== fileHash
      || (row.frozen_inputs.debug ?? 'off') !== debug
      || row.task !== task
      || row.model !== model
      || row.session_id !== (session?.id ?? null)
      || row.base_revision !== (session?.revision ?? null)
      || (row.frozen_inputs.permission ?? 'ask') !== permission
      || (runtimeRevision !== undefined && (row.frozen_inputs.runtime?.revision ?? 0) !== runtimeRevision)) {
      throw new Conflict('同一幂等键不能提交不同任务')
    }
    return row.id
  }

  const lookupSql = 'SELECT * FROM runs WHERE idempotency_key=$1'
  // A retry must work even when its original route has since been removed.
  const existing = (await db.query<RunRow>(lookupSql, [idempotencyKey])).rows[0]
  if (existing) return verifyDuplicateSubmission(existing)

  const started = Date.now()
  const retrievedDocs = (await retrieve(db, task.slice(0, 2000).toWellFormed())).map(({ id, title, text }) => ({ id, title, text }))
  const baseInputs: FrozenInputs = { workspaceMode, fileHash, debug, permission, route: resolveModelRoute(model, true) }
  const ms = Date.now() - started

  return transaction(db, async tx => {
    const current = session && await lockSessionForSubmission(tx, session, workspaceMode, workspaceMode === 'project' ? files ?? {} : undefined)
    if (current) {
      const duplicate = (await tx.query<RunRow>(lookupSql, [idempotencyKey])).rows[0]
      if (duplicate) return verifyDuplicateSubmission(duplicate)
      if (current.workspaceMode !== workspaceMode || (files && !isDeepStrictEqual(files, current.base.initialFiles))) {
        throw new Conflict('工作区不匹配，请新建会话')
      }
      if (current.active || current.revision !== session!.revision) throw new Conflict('会话已有任务或版本已更新，请刷新')
    }
    const runtime = await readSettings(tx, true)
    if (runtimeRevision !== undefined && runtime.revision !== runtimeRevision) {
      throw new Conflict('运行配置已更新，请刷新后重新提交')
    }
    // Ranking (including embedding I/O) is outside the lock. Recheck the selected IDs,
    // note and project prompt in the same statement snapshot that creates the Run.
    const { rows } = await tx.query(`INSERT INTO runs(id,idempotency_key,task,model,shared_note,frozen_inputs,session_id,parent_run_id,base_revision,pause_after_tool)
      SELECT $1,$2,$3,$4,COALESCE((SELECT note FROM shared_note WHERE scope='project'),''),
        $5::jsonb || jsonb_build_object(
          'prompt',(SELECT jsonb_build_object('version',version,'text',text) FROM project_prompts ORDER BY version DESC LIMIT 1),
          'retrievedDocs',COALESCE((SELECT jsonb_agg(c.item ORDER BY c.ord)
            FROM jsonb_array_elements($10::jsonb) WITH ORDINALITY c(item,ord)
            JOIN knowledge_docs d ON d.id=(c.item->>'id')::int WHERE d.approved AND d.revoked_at IS NULL),'[]'::jsonb)),
        $6,$7,$8,$9
      ON CONFLICT(idempotency_key) DO NOTHING RETURNING id,frozen_inputs`, [
      randomUUID(), idempotencyKey, task, model,
      {
        ...baseInputs,
        runtime,
        base: current?.base ?? {
          conversationHistory: [],
          initialFiles: workspaceMode === 'project' ? (files ?? {}) : { ...sampleFiles },
        },
      },
      current?.id, current?.headRunId, current?.revision, debug === 'pause-after-tool', JSON.stringify(retrievedDocs),
    ])
    if (rows.length) {
      const { prompt, retrievedDocs: frozenDocs } = rows[0].frozen_inputs
      await recordSpan(tx, rows[0].id, {
        id: 'retrieve', name: '上下文检索', kind: 'retrieval', status: 'ok',
        start: started, ms, input: task,
        output: { promptVersion: prompt?.version, retrievedDocs: frozenDocs.map((d: { title: string }) => d.title), runtimeRevision: runtime.revision },
      })
      await appendRunEvent(tx, rows[0].id, 'queued', '已接收任务')
      return rows[0].id as string
    }
    return verifyDuplicateSubmission((await tx.query<RunRow>(lookupSql, [idempotencyKey])).rows[0])
  })
}

export function claimNextRun(db: Pool, workerName: string, leaseMs: number) {
  return transaction(db, async tx => {
    const run = (await tx.query<LeasedRun>(`UPDATE runs SET status='running', lease_version=lease_version+1,
      lease_expires_at=clock_timestamp()+$1*interval '1 millisecond'
      WHERE id=(SELECT id FROM runs WHERE status='queued'
        OR (status='running' AND lease_expires_at <= clock_timestamp())
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [leaseMs])).rows[0]
    if (!run) return
    await tx.query("UPDATE run_leases SET outcome='expired',ended_at=now() WHERE run_id=$1 AND outcome='running'", [run.id])
    await tx.query('INSERT INTO run_leases(run_id,lease_version,worker) VALUES ($1,$2,$3)', [run.id, run.lease_version, workerName])
    await appendRunEvent(tx, run.id, 'claim', workerName + ' · lease v' + run.lease_version)
    const base = run.frozen_inputs.base
    if (run.session_id && run.parent_run_id && base) {
      base.conversationHistory = await loadConversationHistory(tx, run.session_id, run.parent_run_id)
    }
    run.leaseDeadlineMs = Date.now() + leaseMs
    run.leaseGuardMs = Math.min(3000, Math.floor(leaseMs / 4))
    return run
  })
}

// Check the lease in the same short transaction as every commit, never across model or object I/O.
export async function withLease<T>(db: Pool, run: LeasedRun, work: (tx: PoolClient) => Promise<T>) {
  return transaction(db, async tx => {
    const locked = await tx.query(`SELECT 1 FROM runs WHERE id=$1 AND lease_version=$2
      AND status='running' AND lease_expires_at>clock_timestamp() FOR UPDATE`, [run.id, run.lease_version])
    if (!locked.rowCount) throw new LeaseLostError()
    return work(tx)
  })
}

export async function renewLease(db: Pool, run: LeasedRun, leaseMs: number) {
  const row = await db.query(`UPDATE runs SET lease_expires_at=clock_timestamp()+$3*interval '1 millisecond'
    WHERE id=$1 AND lease_version=$2 AND status='running' AND lease_expires_at>clock_timestamp()`, [run.id, run.lease_version, leaseMs])
  if (!row.rowCount) throw new LeaseLostError()
  run.leaseDeadlineMs = Date.now() + leaseMs
}

export function requeueRun(db: Pool, run: LeasedRun) {
  return withLease(db, run, async tx => {
    await tx.query("UPDATE runs SET status='queued',lease_expires_at=NULL WHERE id=$1", [run.id])
    await tx.query("UPDATE run_leases SET outcome='requeued',ended_at=now() WHERE run_id=$1 AND lease_version=$2", [run.id, run.lease_version])
    await appendRunEvent(tx, run.id, 'requeued', 'Worker 优雅停机，已释放租约等待接管')
  })
}

export function pauseForApproval(db: Pool, run: LeasedRun, approvalRequest: ApprovalRequest) {
  return withLease(db, run, async tx => {
    await tx.query(`UPDATE runs SET status='waiting',lease_expires_at=NULL,approval_request=$2,approval_allowed=NULL,answer=NULL
      WHERE id=$1`, [run.id, approvalRequest])
    await tx.query("UPDATE run_leases SET outcome='waiting',ended_at=now() WHERE run_id=$1 AND lease_version=$2", [run.id, run.lease_version])
    await appendRunEvent(tx, run.id, 'waiting', '等待确认 ' + approvalRequest.path)
  })
}

export function finishLease(
  db: Pool,
  run: LeasedRun,
  status: 'done' | 'failed',
  detail: string,
  { advanceSessionHead = false, verification }: { advanceSessionHead?: boolean, verification?: VerificationReport } = {},
) {
  return withLease(db, run, async tx => {
    let didPublish = false
    if (status === 'done' && run.session_id && advanceSessionHead) {
      const updated = await tx.query(`UPDATE sessions SET head_run_id=$2,revision=revision+1
        WHERE id=$1 AND revision=$3 AND head_run_id IS NOT DISTINCT FROM $4
        AND EXISTS (SELECT 1 FROM runs WHERE id=$2 AND session_id=$1 AND checkpoint_path=$5)`,
        [run.session_id, run.id, run.base_revision, run.parent_run_id, run.checkpoint_path])
      if (!updated.rowCount) throw new Conflict('工作区版本已变化')
      didPublish = true
      await appendRunEvent(tx, run.id, 'session_head_advanced', '会话已发布新版本')
    }
    await tx.query(`UPDATE runs SET status=$2,lease_expires_at=NULL,approval_request=NULL,approval_allowed=NULL,answer=$3,
      verification=COALESCE($4::jsonb,verification),published=published OR $5
      WHERE id=$1`, [run.id, status, detail, verification ? JSON.stringify(verification) : null, didPublish])
    await tx.query('UPDATE run_leases SET outcome=$3,ended_at=now() WHERE run_id=$1 AND lease_version=$2', [run.id, run.lease_version, status])
    await appendRunEvent(tx, run.id, status, status === 'done' ? '本轮已结束' : detail)
  })
}

export function applyApproval(db: Pool, id: string, choice: { id: string, allow: boolean, checkpointPath?: string }) {
  return transaction(db, async tx => {
    const changed = await tx.query(`UPDATE runs SET approval_allowed=$3,status='queued'
      WHERE id=$1 AND status='waiting' AND approval_request->>'id'=$2 AND ($4::text IS NULL OR checkpoint_path=$4) RETURNING lease_version`,
      [id, choice.id, choice.allow, choice.checkpointPath ?? null])
    if (!changed.rowCount) throw new Conflict('状态已变化，请刷新')
    if (choice.checkpointPath) await appendRunEvent(tx, id, 'flow.api.objects.read', '审批前已读取检查点')
    await appendRunEvent(tx, id, 'approval', choice.allow ? '本次批准' : '本次拒绝')
    return changed.rows[0]?.lease_version as number | undefined
  })
}

export function cancelRun(db: Pool, id: string) {
  return transaction(db, async tx => {
    const changed = await tx.query(`UPDATE runs SET status='cancelled',lease_expires_at=NULL,approval_request=NULL,approval_allowed=NULL
      WHERE id=$1 AND status IN ('waiting','running','queued','paused') RETURNING lease_version`, [id])
    if (!changed.rowCount) throw new Conflict('状态已变化，请刷新')
    await tx.query("UPDATE run_leases SET outcome='cancelled',ended_at=now() WHERE run_id=$1 AND outcome='running'", [id])
    await appendRunEvent(tx, id, 'cancelled', '任务已取消')
    return changed.rows[0]?.lease_version as number | undefined
  })
}

export function pauseRun(db: Pool, id: string, leaseVersion: number) {
  return transaction(db, async tx => {
    const result = await tx.query(`UPDATE runs SET status='paused',lease_expires_at=NULL
      WHERE id=$1 AND lease_version=$2 AND status IN ('queued','running','waiting')`, [id, leaseVersion])
    if (!result.rowCount) throw new Conflict('任务状态已变化')
    await tx.query(`UPDATE run_leases SET outcome='paused',ended_at=now()
      WHERE run_id=$1 AND lease_version=$2 AND outcome='running'`, [id, leaseVersion])
    await appendRunEvent(tx, id, 'paused', '已打断，保留检查点')
  })
}

export function resumeRun(db: Pool, id: string, leaseVersion: number, { pauseAfterTool = false }: { pauseAfterTool?: boolean } = {}) {
  return transaction(db, async tx => {
    const result = await tx.query(`UPDATE runs SET status=CASE WHEN approval_request IS NOT NULL AND approval_allowed IS NULL
      THEN 'waiting' ELSE 'queued' END,pause_after_tool=$3 WHERE id=$1 AND lease_version=$2 AND status='paused'`,
      [id, leaseVersion, pauseAfterTool])
    if (!result.rowCount) throw new Conflict('任务状态已变化')
    await appendRunEvent(tx, id, 'resumed', '继续原任务，保留预算和审批约束')
  })
}

export function undoSessionHead(db: Pool, runId: string, revision: number) {
  return transaction(db, async tx => {
    const { rows: [head] } = await tx.query(`SELECT * FROM sessions
      WHERE head_run_id=$1 AND revision=$2 FOR UPDATE`, [runId, revision])
    if (!head) throw new Conflict('只能撤销当前会话的最新一轮')
    const result = await tx.query(`UPDATE sessions s SET head_run_id=r.parent_run_id,revision=s.revision+1
      FROM runs r WHERE s.id=$1 AND r.id=s.head_run_id AND r.session_id=s.id AND r.status='done'
      AND NOT EXISTS (SELECT 1 FROM runs WHERE session_id=s.id AND status IN ('queued','running','waiting','paused'))`, [head.id])
    if (!result.rowCount) throw new Conflict('请先结束或取消当前任务')
    await appendRunEvent(tx, runId, 'undone', '本轮已从会话撤销，原始记录保留')
  })
}
