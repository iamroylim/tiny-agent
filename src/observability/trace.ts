import type { Pool, PoolClient } from 'pg'

type Observation = {
  id: string, parent?: string, name: string, kind: string, status: string, start: number, ms: number,
  input: unknown, output: unknown, tokens?: number,
}

export async function recordSpan(tx: PoolClient, trace: string, s: Observation) {
  const json = (data:unknown) => {
    const encoded = JSON.stringify(data,(_,value)=>typeof value === 'string'
      ? value.toWellFormed().replaceAll('\0','�') : value)
    if (!encoded || Buffer.byteLength(encoded)<=65536) return encoded
    return JSON.stringify({truncated:true,bytes:Buffer.byteLength(encoded),preview:encoded.slice(0,8192).toWellFormed()})
  }
  // A malformed optional span must not roll back the authoritative state transition.
  await tx.query('SAVEPOINT observation')
  try {
    await tx.query(`INSERT INTO trace_spans(trace_id,id,parent,kind,name,status,started_at,ms,input,output,tokens)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [trace, s.id, s.parent, s.kind, s.name, s.status, new Date(s.start), Math.max(0, Math.round(s.ms)),
        json(s.input), json(s.output), s.tokens])
  } catch {
    await tx.query('ROLLBACK TO SAVEPOINT observation')
    await tx.query(`INSERT INTO run_events(run_id,kind,detail) SELECT id,'observation_missing','可选观测写入失败'
      FROM runs WHERE id=$1`,[trace])
  } finally {
    await tx.query('RELEASE SAVEPOINT observation')
  }
}

export async function recordScore(db: Pool | PoolClient, trace: string, name: string, value: number, comment: string) {
  const result = await db.query(`INSERT INTO trace_scores(trace_id,name,value,comment)
    SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM runs WHERE id=$1)
       OR EXISTS(SELECT 1 FROM eval_results WHERE id=$1)
    ON CONFLICT(trace_id,name) DO UPDATE SET value=$3,comment=$4`, [trace, name, value, comment])
  return !!result.rowCount
}

const traces = `SELECT id, task, model, status, answer, created_at, 'agent' AS source, NULL::uuid AS batch FROM runs
  UNION ALL SELECT id, prompt, provider, CASE WHEN (grade->>'pass')::boolean THEN 'done' ELSE 'failed' END,
    output, created_at, 'eval', batch_id AS batch FROM eval_results`

export async function traceList(db: Pool) {
  return (await db.query(`SELECT id,task,model,status,created_at,source,
    (SELECT count(*)::int FROM trace_spans WHERE trace_id=t.id) AS spans,
    (SELECT sum(tokens)::int FROM trace_spans WHERE trace_id=t.id) AS tokens,
    (SELECT sum(ms)::int FROM trace_spans WHERE trace_id=t.id) AS active_ms,
    (SELECT json_object_agg(name,value) FROM trace_scores WHERE trace_id=t.id) AS scores
    FROM (${traces}) t ORDER BY created_at DESC LIMIT 100`)).rows
}

export async function traceDetail(db: Pool, id: string) {
  const trace = (await db.query(`SELECT * FROM (${traces}) t WHERE id=$1`, [id])).rows[0]
  if (!trace) return
  const scores = (await db.query('SELECT name,value,comment FROM trace_scores WHERE trace_id=$1 ORDER BY name', [id])).rows
  const spans = (await db.query(`SELECT id,parent,name,kind,status,started_at,ms,input,output,tokens
    FROM trace_spans WHERE trace_id=$1 ORDER BY started_at,id`, [id])).rows
  const leases = (await db.query('SELECT * FROM run_leases WHERE run_id=$1 ORDER BY lease_version', [id])).rows
  const transitions = (await db.query<{kind:string,at:Date}>(`SELECT kind,at FROM run_events
    WHERE run_id=$1 AND kind IN ('waiting','paused','resumed','approval','cancelled') ORDER BY seq`, [id])).rows
  // A manual pause suspends the approval clock. Resuming may still require the same decision.
  const waits: { kind:'pause' | 'approval', from_at:Date, to_at:Date | null }[] = []
  let needsApproval = false
  for (const { kind, at } of transitions) {
    const last = waits.at(-1)
    if (last && !last.to_at) last.to_at = at
    if (kind === 'waiting') needsApproval = true
    if (kind === 'approval' || kind === 'cancelled') needsApproval = false
    if (kind === 'paused' || needsApproval) {
      waits.push({ kind:kind === 'paused' ? 'pause' : 'approval', from_at:at, to_at:null })
    }
  }
  const start = (at: Date) => Math.max(0, at.getTime() - trace.created_at.getTime())
  const duration = (from: Date, to: Date | null) => Math.max(0, (to?.getTime() ?? Date.now()) - from.getTime())
  return { ...trace, scores, spans: [
    ...leases.map(a => ({ id: 'lease-' + a.lease_version, parent: null, name: 'Worker · lease v' + a.lease_version,
      kind: 'agent', status: a.outcome, start: start(a.started_at), ms: duration(a.started_at, a.ended_at),
      input: { worker: a.worker, leaseVersion: a.lease_version, sandboxId: a.sandbox_id, boundAt: a.sandbox_bound_at,
        closedAt: a.sandbox_closed_at }, output: a.outcome, tokens: null })),
    ...waits.map((w, i) => ({ id: 'wait' + i, parent: null, kind: w.kind,
      name: w.kind === 'pause' ? '用户打断' : '等待审批',
      status: w.to_at ? 'closed' : w.kind === 'pause' ? 'paused' : 'waiting',
      start: start(w.from_at), ms: duration(w.from_at, w.to_at),
      input: w.kind === 'pause' ? 'pause' : 'tool approval', output: w.to_at ? '已结束' : '等待用户', tokens: null })),
    ...spans.map(({ started_at, ...row }) => ({ ...row, start: start(started_at) })),
  ] }
}
