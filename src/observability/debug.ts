import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import type { Pool } from 'pg'
import { z } from 'zod'
import { progress, type Run, type LoopPoint } from '../core/runtime.ts'
import { owned, Conflict, LostLease, type Job } from '../infra/db.ts'
import { sanitizer } from './inspection.ts'
import { effectiveSettings } from '../control/settings.ts'
import { transaction } from '../infra/transaction.ts'
import type { Services } from '../worker/runner.ts'

const points = ['reserve','recover','compare','pending','result','saved','stop'] as const satisfies readonly LoopPoint[]
type Phase = LoopPoint | 'request' | 'response' | 'context' | 'sandbox' | 'permission'
const command = z.strictObject({
  epoch:z.int().positive(), held:z.int().positive().nullable(),
  action:z.enum(['pause','step','continue','breakpoints']),
  points:z.array(z.enum(points)).max(points.length),
})

// Source code is public project material. No arbitrary file path is accepted from the browser.
const sources: Record<string, string> = {
  runtime: '../core/runtime.ts',
  context: '../core/context.ts',
  model: '../llm/model.ts',
  'cloud/db': '../infra/db.ts',
  'cloud/worker': '../worker/runner.ts',
}
export function debugSources() {
  return Object.fromEntries(Object.entries(sources).map(([key, file]) => [key, readFileSync(new URL(file, import.meta.url), 'utf8')]))
}

export async function debugCommand(db:Pool,id:string,input:unknown) {
  const {epoch,action,held,points}=command.parse(input)
  return transaction(db,async tx=>{
    const run=await tx.query(`SELECT 1 FROM tiny_runs WHERE id=$1 AND epoch=$2 AND status='running'
      AND lease_until>clock_timestamp() FOR UPDATE`,[id,epoch])
    if (!run.rowCount) throw new Conflict('执行权已变化，请刷新调试器。')
    const {rows:[prior]}=await tx.query(`SELECT held,expires_at>clock_timestamp() AS valid FROM tiny_debug_controls
      WHERE run_id=$1 AND epoch=$2 FOR UPDATE`,[id,epoch])
    if ((prior?.held??null)!==held || (held!==null&&!prior.valid) ||
        (action==='pause'&&held!==null) || (action==='step'&&held===null)) {
      throw new Conflict('暂停位置已变化，请刷新调试器。')
    }
    await tx.query(`INSERT INTO tiny_debug_controls(run_id,epoch,points,stepping)
      VALUES($1,$2,$3,$4) ON CONFLICT(run_id) DO UPDATE SET
      epoch=$2, points=$3, stepping=CASE WHEN $5 AND tiny_debug_controls.epoch=$2 THEN tiny_debug_controls.stepping ELSE $4 END,
      held=CASE WHEN $5 AND tiny_debug_controls.epoch=$2 THEN tiny_debug_controls.held END,
      expires_at=CASE WHEN $5 AND tiny_debug_controls.epoch=$2 THEN tiny_debug_controls.expires_at END`,
      [id,epoch,points,action==='step'||action==='pause',action==='breakpoints'])
    return {id,epoch}
  })
}

// Never wait with a DB connection borrowed. The normal lease heartbeat and cancellation
// path stay active, and closing the debugger cannot strand a worker indefinitely.
async function waitAt(db:Pool,job:Job,seq:number,signal?:AbortSignal) {
  for (;;) {
    await delay(200,undefined,{signal})
    const {rows:[state]}=await db.query(`SELECT d.held,d.expires_at<=clock_timestamp() AS expired
      FROM tiny_runs r LEFT JOIN tiny_debug_controls d ON d.run_id=r.id AND d.epoch=r.epoch
      WHERE r.id=$1 AND r.epoch=$2 AND r.status='running' AND r.lease_until>clock_timestamp()`,[job.id,job.epoch])
    if (!state) throw new LostLease()
    if (state.held!==seq) return
    if (state.expired) {
      await db.query('DELETE FROM tiny_debug_controls WHERE run_id=$1 AND epoch=$2 AND held=$3',[job.id,job.epoch,seq])
      return
    }
  }
}

export function recorder(db:Pool,job:Job,run:Run,signal?:AbortSignal) {
  let initial=job.context.debug==='inspect' && job.epoch===1
  const inbox=(job as Job & {inbox_key?:string}).inbox_key??''
  let lastCount=-1, evidence=progress(run.turns)
  return async function capture(phase:Phase,locals:Record<string,unknown>={}) {
    const safePoint=points.some(point=>point===phase)
    if(lastCount!==run.turns.length) {lastCount=run.turns.length; evidence=progress(run.turns)}
    let hold:number|undefined
    try {
      const safe=sanitizer(inbox,phase==='request'?96_000:36_000,16_384)
      const state=safe.walk({
        turns:run.turns.length, count:evidence.count, distinct:evidence.distinct,
        end:run.end ? { reason: run.end.reason, answer: run.end.answer } : null,
        pending:run.pending ? { id: run.pending.id, call: run.pending.call } : null,
        ...locals,
      })
      const payload=JSON.stringify({state,truncated:safe.truncated})
      hold=await owned(db,job,async tx=>{
        const {rows:[frame]}=await tx.query(`INSERT INTO tiny_debug_frames(run_id,epoch,step,phase,status,snapshot,payload)
          SELECT id,epoch,steps,$2,status,snapshot,$3 FROM tiny_runs WHERE id=$1 RETURNING seq`,[job.id,phase,payload])
        if (!safePoint) return
        if (initial) await tx.query(`INSERT INTO tiny_debug_controls(run_id,epoch,stepping)
          VALUES ($1,$2,true) ON CONFLICT (run_id) DO UPDATE SET stepping=true`,[job.id,job.epoch])
        const changed=await tx.query(`UPDATE tiny_debug_controls SET held=$3,stepping=false,
          expires_at=clock_timestamp()+interval '120 seconds'
          WHERE run_id=$1 AND epoch=$2 AND (stepping OR $4=ANY(points))`,[job.id,job.epoch,frame.seq,phase])
        if (changed.rowCount) return frame.seq as number
      })
      if (safePoint) initial=false
    } catch(error) {
      if(error instanceof LostLease) throw error
      // A missing observation cannot turn a completed tool action into a retry.
      console.error('Debug observation unavailable',job.id,phase)
      return
    }
    if(hold) await waitAt(db,job,hold,signal)
  }
}

export async function debugView({db,backend,bus}:Services,id:string,params:URLSearchParams) {
  const number=z.coerce.number().int().min(0).max(2147483647)
  const frame=number.parse(params.get('frame')??0)
  const after=number.parse(params.get('after')??0)
  if (frame) {
    const {rows:[entry]}=await db.query(`SELECT seq,epoch,step,phase,status,snapshot,at,payload FROM tiny_debug_frames
      WHERE run_id=$1 AND seq=$2`,[id,frame])
    return entry??null
  }
  const {rows:[run]}=await db.query(`SELECT r.id,r.session_id,r.status,r.epoch,r.steps,r.task,r.model,r.inbox_key,
      r.context->'runtime' AS runtime,r.context->>'permission' AS permission,r.context->>'mode' AS mode,
      d.points,d.stepping,d.held,d.expires_at,
      COALESCE(r.status='running' AND r.lease_until>clock_timestamp(),false) AS active
    FROM tiny_runs r LEFT JOIN tiny_debug_controls d ON d.run_id=r.id AND d.epoch=r.epoch
    WHERE r.id=$1`,[id])
  if(!run) return null
  const {maxSteps,repeatLimit,stallLimit,enabledTools,askTools,permission}=effectiveSettings({
    runtime:run.runtime,permission:run.permission,mode:run.mode,
  })
  const safe=sanitizer(run.inbox_key,32_000,4000)
  const {rows:frames}=await db.query(`SELECT seq,phase,status,epoch,step,at,snapshot,payload->'state'->'turns' AS turns
    FROM tiny_debug_frames WHERE run_id=$1 AND seq>$2 ORDER BY seq LIMIT 512`,[id,after])
  const {rows:attempts}=await db.query(`SELECT epoch,worker,started_at,ended_at,outcome,sandbox_id,sandbox_bound_at,sandbox_closed_at
    FROM tiny_attempts WHERE run_id=$1 ORDER BY epoch DESC LIMIT 64`,[id])
  const legacy=!after && !frames.length
  const events=legacy ? (await db.query('SELECT seq,kind,detail,at FROM tiny_events WHERE run_id=$1 ORDER BY seq LIMIT 512',[id])).rows : []
  return {
    run:{id,sessionId:run.session_id,model:safe.walk(run.model),task:safe.walk(run.task.slice(0,512)),
      status:run.status,epoch:run.epoch,steps:run.steps,active:run.active},
    settings:{maxSteps,repeatLimit,stallLimit,enabledTools,askTools,permission},
    frames,legacy,events:safe.walk(events),attempts:sanitizer(run.inbox_key,64_000,512).walk(attempts),
    control:{points:run.active?run.points??[]:[],held:run.active?run.held:null,expiresAt:run.active?run.expires_at:null,
      stepping:run.active&&!!run.stepping},
    backend:backend??'lab', redis:bus.ready,
  }
}
