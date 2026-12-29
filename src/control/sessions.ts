import type { Pool, PoolClient } from 'pg'
import type { ProjectFiles } from '../domains/project/files.ts'
import { fixture } from '../llm/model.ts'

export class Conflict extends Error {}
export type SessionRef = { id:string, revision:number }
export type Message = { id:string, task:string, answer:string }
export type Base = { headId?:string, key?:string, initial?:string, initialFiles?:ProjectFiles, history: Message[] }

// Follow published parents, never creation time. Undo leaves an auditable sibling branch.
export async function lineage(db: Pool | PoolClient, session: string, head: string): Promise<Message[]> {
  const result = await db.query<Message>(`WITH RECURSIVE chain AS (
    SELECT id,task,answer,parent_run_id,0 AS depth FROM tiny_runs
      WHERE id=$1 AND session_id=$2 AND status='done'
    UNION ALL
    SELECT r.id,r.task,r.answer,r.parent_run_id,c.depth+1
      FROM tiny_runs r JOIN chain c ON r.id=c.parent_run_id
      WHERE r.session_id=$2 AND r.status='done'
  ) SELECT id,task,answer FROM chain ORDER BY depth DESC`,[head,session])
  if (!result.rows.length) throw new Conflict('会话历史不可用')
  return result.rows
}

export async function sessionView(db: Pool | PoolClient, id: string, includeHistory = true) {
  const { rows: [s] } = await db.query(`SELECT s.*,r.snapshot,
    (SELECT id FROM tiny_runs WHERE session_id=s.id AND status IN ('queued','running','waiting','paused')) AS active
    FROM tiny_sessions s LEFT JOIN tiny_runs r ON r.id=s.head_run_id AND r.session_id=s.id AND r.status='done'
    WHERE s.id=$1`, [id])
  if (!s || (s.head_run_id && !s.snapshot)) throw new Conflict('会话版本不可用')
  const history = s.head_run_id && includeHistory ? await lineage(db,id,s.head_run_id) : []
  const base: Base = s.head_run_id ? {headId:s.head_run_id,key:s.snapshot,history} : {initial:s.initial_source,initialFiles:s.project_files ?? undefined,history}
  return { id, mode:s.personal ? 'personal' : s.project_files == null ? 'exercise' : 'agent', revision:s.revision as number, active:s.active as string | null, head:s.head_run_id as string | null, base }
}

export async function reserveSession(tx: PoolClient, ref: SessionRef, files?:ProjectFiles, personal=false) {
  if (ref.revision === 0) await tx.query(
    'INSERT INTO tiny_sessions(id,initial_source,project_files,personal) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [ref.id,files || personal ? '' : fixture,files ?? null,personal])
  // Read the head and active run in a fresh statement after a concurrent lock holder commits.
  await tx.query('SELECT id FROM tiny_sessions WHERE id=$1 FOR UPDATE', [ref.id])
  return sessionView(tx, ref.id, false)
}
