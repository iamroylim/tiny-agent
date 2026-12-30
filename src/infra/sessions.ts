import type { Pool, PoolClient } from 'pg'
import type { ConversationExchange } from '../core/context.ts'
import type { ProjectFiles } from '../domains/project/files.ts'
import { sampleFiles } from '../llm/model.ts'

export class Conflict extends Error {}
export type SessionRef = { id: string, revision: number }
export type SessionBase = {
  headRunId?: string
  checkpointPath?: string
  initialFiles?: ProjectFiles
  conversationHistory: ConversationExchange[]
}

// Follow published parents, never creation time. Undo leaves an auditable sibling branch.
export async function loadConversationHistory(db: Pool | PoolClient, sessionId: string, headRunId: string): Promise<ConversationExchange[]> {
  const result = await db.query<ConversationExchange>(`WITH RECURSIVE chain AS (
    SELECT id,task,answer,parent_run_id,0 AS depth FROM runs
      WHERE id=$1 AND session_id=$2 AND status='done'
    UNION ALL
    SELECT r.id,r.task,r.answer,r.parent_run_id,c.depth+1
      FROM runs r JOIN chain c ON r.id=c.parent_run_id
      WHERE r.session_id=$2 AND r.status='done'
  ) SELECT id,task,answer FROM chain ORDER BY depth DESC`, [headRunId, sessionId])
  if (!result.rows.length) throw new Conflict('会话历史不可用')
  return result.rows
}

export async function sessionView(db: Pool | PoolClient, id: string, includeHistory = true) {
  const { rows: [s] } = await db.query(`SELECT s.*,r.checkpoint_path,
    (SELECT id FROM runs WHERE session_id=s.id AND status IN ('queued','running','waiting','paused')) AS active
    FROM sessions s LEFT JOIN runs r ON r.id=s.head_run_id AND r.session_id=s.id AND r.status='done'
    WHERE s.id=$1`, [id])
  if (!s || (s.head_run_id && !s.checkpoint_path)) throw new Conflict('会话版本不可用')
  const conversationHistory = s.head_run_id && includeHistory ? await loadConversationHistory(db, id, s.head_run_id) : []
  const base: SessionBase = s.head_run_id
    ? { headRunId: s.head_run_id, checkpointPath: s.checkpoint_path, conversationHistory }
    : { initialFiles: s.initial_files, conversationHistory }
  return {
    id,
    workspaceMode: s.workspace_mode as 'demo' | 'project',
    revision: s.revision as number,
    active: s.active as string | null,
    headRunId: s.head_run_id as string | null,
    base,
  }
}

export async function lockSessionForSubmission(
  tx: PoolClient,
  ref: SessionRef,
  workspaceMode: 'demo' | 'project' = 'demo',
  files?: ProjectFiles,
) {
  if (ref.revision === 0) await tx.query(
    'INSERT INTO sessions(id,workspace_mode,initial_files) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [ref.id, workspaceMode, workspaceMode === 'project' ? (files ?? {}) : sampleFiles],
  )
  // Read the head and active run in a fresh statement after a concurrent lock holder commits.
  await tx.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [ref.id])
  return sessionView(tx, ref.id, false)
}
