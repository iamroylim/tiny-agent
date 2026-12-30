import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import type { Pool } from 'pg'
import { z } from 'zod'
import { detectStall, type LoopState, type LoopBreakpoint } from '../core/runtime.ts'
import type { StorageClients } from '../infra/bootstrap.ts'
import { withLease, Conflict, LeaseLostError, type LeasedRun } from '../infra/db.ts'
import { effectiveSettings } from '../infra/settings.ts'
import { transaction } from '../infra/transaction.ts'
import { sanitizer } from './inspection.ts'

const breakpoints = [
  'before-model', 'recover-pending-tool', 'check-repeat-call', 'pending-tool-saved',
  'tool-result-received', 'tool-result-saved', 'loop-ended',
] as const satisfies readonly LoopBreakpoint[]
type Phase = LoopBreakpoint | 'request' | 'response' | 'context' | 'sandbox' | 'permission'
const command = z.strictObject({
  leaseVersion: z.int().positive(),
  pausedFrameSeq: z.int().positive().nullable(),
  action: z.enum(['pause', 'step', 'continue', 'breakpoints']),
  breakpoints: z.array(z.enum(breakpoints)).max(breakpoints.length),
})

// Source code is public project material. No arbitrary file path is accepted from the browser.
const sources = {
  runtime: '../core/runtime.ts',
  context: '../core/context.ts',
  model: '../llm/model.ts',
  db: '../infra/db.ts',
  worker: '../worker/worker.ts',
}
export function debugSources() {
  return Object.fromEntries(Object.entries(sources).map(([key, file]) => [key, readFileSync(new URL(file, import.meta.url), 'utf8')]))
}

export async function debugCommand(db: Pool, id: string, input: unknown) {
  const { leaseVersion, action, pausedFrameSeq, breakpoints } = command.parse(input)
  return transaction(db, async tx => {
    const run = await tx.query(`SELECT 1 FROM runs WHERE id=$1 AND lease_version=$2 AND status='running'
      AND lease_expires_at>clock_timestamp() FOR UPDATE`, [id, leaseVersion])
    if (!run.rowCount) throw new Conflict('执行权已变化，请刷新调试器。')
    const { rows: [prior] } = await tx.query(`SELECT paused_frame_seq,expires_at>clock_timestamp() AS valid
      FROM debug_controls WHERE run_id=$1 AND lease_version=$2 FOR UPDATE`, [id, leaseVersion])
    if ((prior?.paused_frame_seq ?? null) !== pausedFrameSeq || (pausedFrameSeq !== null && !prior.valid) ||
        (action === 'pause' && pausedFrameSeq !== null) || (action === 'step' && pausedFrameSeq === null)) {
      throw new Conflict('暂停位置已变化，请刷新调试器。')
    }
    await tx.query(`INSERT INTO debug_controls(run_id,lease_version,breakpoints,pause_at_next_breakpoint)
      VALUES($1,$2,$3,$4) ON CONFLICT(run_id) DO UPDATE SET
      lease_version=$2, breakpoints=$3,
      pause_at_next_breakpoint=CASE WHEN $5 AND debug_controls.lease_version=$2 THEN debug_controls.pause_at_next_breakpoint ELSE $4 END,
      paused_frame_seq=CASE WHEN $5 AND debug_controls.lease_version=$2 THEN debug_controls.paused_frame_seq END,
      expires_at=CASE WHEN $5 AND debug_controls.lease_version=$2 THEN debug_controls.expires_at END`,
      [id, leaseVersion, breakpoints, action === 'step' || action === 'pause', action === 'breakpoints'])
    return { id, leaseVersion }
  })
}

// Never wait with a DB connection borrowed. The normal lease heartbeat and cancellation
// path stay active, and closing the debugger cannot strand a worker indefinitely.
async function waitAt(db: Pool, run: LeasedRun, seq: number, signal?: AbortSignal) {
  for (;;) {
    await delay(200, undefined, { signal })
    const { rows: [state] } = await db.query(`SELECT d.paused_frame_seq,d.expires_at<=clock_timestamp() AS expired
      FROM runs r LEFT JOIN debug_controls d ON d.run_id=r.id AND d.lease_version=r.lease_version
      WHERE r.id=$1 AND r.lease_version=$2 AND r.status='running' AND r.lease_expires_at>clock_timestamp()`,
      [run.id, run.lease_version])
    if (!state) throw new LeaseLostError()
    if (state.paused_frame_seq !== seq) return
    if (state.expired) {
      await db.query('DELETE FROM debug_controls WHERE run_id=$1 AND lease_version=$2 AND paused_frame_seq=$3',
        [run.id, run.lease_version, seq])
      return
    }
  }
}

export function recorder(db: Pool, run: LeasedRun, loopState: LoopState, signal?: AbortSignal) {
  let initial = run.frozen_inputs.debug === 'break-on-start' && run.lease_version === 1
  let lastCount = loopState.toolHistory.length
  let evidence = detectStall(loopState.toolHistory)
  return async function capture(phase: Phase, locals: Record<string, unknown> = {}) {
    const safePoint = breakpoints.some(point => point === phase)
    if (lastCount !== loopState.toolHistory.length) {
      lastCount = loopState.toolHistory.length
      evidence = detectStall(loopState.toolHistory)
    }
    let hold: number | undefined
    try {
      const safe = sanitizer(run.idempotency_key, phase === 'request' ? 96_000 : 36_000, 16_384)
      const { stopResult, pendingToolCall } = loopState
      const state = safe.walk({
        toolHistoryCount: lastCount,
        repeatedResults: evidence.repeatedResults,
        distinctResults: evidence.distinctResults,
        stopResult: stopResult ? { reason: stopResult.reason, answer: stopResult.answer } : null,
        pendingToolCall: pendingToolCall ? { id: pendingToolCall.id, call: pendingToolCall.call } : null,
        ...locals,
      })
      const payload = JSON.stringify({ state, truncated: safe.truncated })
      hold = await withLease(db, run, async tx => {
        const { rows: [frame] } = await tx.query(`INSERT INTO debug_frames(run_id,lease_version,step,phase,status,checkpoint_path,payload)
          SELECT id,lease_version,steps_used,$2,status,checkpoint_path,$3 FROM runs WHERE id=$1 RETURNING seq`,
          [run.id, phase, payload])
        if (!safePoint) return
        if (initial) await tx.query(`INSERT INTO debug_controls(run_id,lease_version,pause_at_next_breakpoint)
          VALUES ($1,$2,true) ON CONFLICT (run_id) DO UPDATE SET pause_at_next_breakpoint=true`, [run.id, run.lease_version])
        const changed = await tx.query(`UPDATE debug_controls SET paused_frame_seq=$3,pause_at_next_breakpoint=false,
          expires_at=clock_timestamp()+interval '120 seconds'
          WHERE run_id=$1 AND lease_version=$2 AND (pause_at_next_breakpoint OR $4=ANY(breakpoints))`,
          [run.id, run.lease_version, frame.seq, phase])
        if (changed.rowCount) return frame.seq as number
      })
      if (safePoint) initial = false
    } catch (error) {
      if (error instanceof LeaseLostError) throw error
      // A missing observation cannot turn a completed tool action into a retry.
      console.error('Debug observation unavailable', run.id, phase)
      return
    }
    if (hold) await waitAt(db, run, hold, signal)
  }
}

export async function debugView(storage: StorageClients, id: string, params: URLSearchParams) {
  const { db } = storage
  const number = z.coerce.number().int().min(0).max(2147483647)
  const frame = number.parse(params.get('frame') ?? 0)
  const after = number.parse(params.get('after') ?? 0)
  if (frame) {
    const { rows: [entry] } = await db.query(`SELECT seq,lease_version,step,phase,status,checkpoint_path,at,payload
      FROM debug_frames WHERE run_id=$1 AND seq=$2`, [id, frame])
    return entry ?? null
  }
  const { rows: [run] } = await db.query(`SELECT r.id,r.session_id,r.status,r.lease_version,r.steps_used,r.task,r.model,r.idempotency_key,
      r.frozen_inputs->'runtime' AS runtime,r.frozen_inputs->>'permission' AS permission,
      r.frozen_inputs->>'workspaceMode' AS workspace_mode,
      d.breakpoints,d.pause_at_next_breakpoint,d.paused_frame_seq,d.expires_at,
      COALESCE(r.status='running' AND r.lease_expires_at>clock_timestamp(),false) AS active
    FROM runs r LEFT JOIN debug_controls d ON d.run_id=r.id AND d.lease_version=r.lease_version
    WHERE r.id=$1`, [id])
  if (!run) return null
  const { maxSteps, repeatLimit, stallLimit, enabledTools, askTools, permission } = effectiveSettings({
    runtime: run.runtime, permission: run.permission, workspaceMode: run.workspace_mode,
  })
  const safe = sanitizer(run.idempotency_key, 32_000, 4000)
  const { rows: frames } = await db.query(`SELECT seq,phase,status,lease_version,step,at,checkpoint_path,
      payload->'state'->'toolHistoryCount' AS tool_history_count
    FROM debug_frames WHERE run_id=$1 AND seq>$2 ORDER BY seq LIMIT 512`, [id, after])
  const { rows: leases } = await db.query(`SELECT lease_version,worker,started_at,ended_at,outcome,sandbox_id,sandbox_bound_at,sandbox_closed_at
    FROM run_leases WHERE run_id=$1 ORDER BY lease_version DESC LIMIT 64`, [id])
  const legacy = !after && !frames.length
  const events = legacy ? (await db.query('SELECT seq,kind,detail,at FROM run_events WHERE run_id=$1 ORDER BY seq LIMIT 512', [id])).rows : []
  return {
    run: { id, sessionId: run.session_id, model: safe.walk(run.model), task: safe.walk(run.task.slice(0, 512)),
      status: run.status, leaseVersion: run.lease_version, stepsUsed: run.steps_used, active: run.active },
    settings: { maxSteps, repeatLimit, stallLimit, enabledTools, askTools, permission },
    frames, legacy, events: safe.walk(events), leases: sanitizer(run.idempotency_key, 64_000, 512).walk(leases),
    control: {
      breakpoints: run.active ? run.breakpoints ?? [] : [],
      pausedFrameSeq: run.active ? run.paused_frame_seq : null,
      expiresAt: run.active ? run.expires_at : null,
      pauseAtNextBreakpoint: run.active && !!run.pause_at_next_breakpoint,
    },
    database: storage.database, storageBackend: storage.storageBackend, redis: storage.eventBus.ready,
  }
}
