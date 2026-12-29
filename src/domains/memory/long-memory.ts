import type { Pool, PoolClient } from 'pg'
import { readModelJson } from '../../llm/model.ts'
import { transaction } from '../../infra/transaction.ts'
import { Conflict } from '../../control/sessions.ts'

export type Evidence = { runId: string, spanId: string }
type EmbeddingConfig = { model: string, url: string, space: string }
type MemoryEntry = {
  id: number, title: string, text: string, approved: boolean, revision: number,
  supersedes:number|null, revokedAt: Date | null, captured: boolean, provenance: Evidence[], indexed: boolean,
}

export async function initLongMemory(tx: PoolClient): Promise<void> {
  await tx.query(`ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS memory_key text UNIQUE;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 0;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS supersedes_id int REFERENCES tiny_knowledge_docs(id);
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS supersedes_revision int;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS embedding_space text;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS embedding real[];
    CREATE TABLE IF NOT EXISTS tiny_memory_evidence (
      doc_id int NOT NULL REFERENCES tiny_knowledge_docs(id),
      run_id uuid NOT NULL,
      span_id text NOT NULL,
      PRIMARY KEY (doc_id,run_id,span_id),
      FOREIGN KEY (run_id,span_id) REFERENCES tiny_spans(trace_id,id)
    )`)
}

export const activeMemory = 'd.approved AND d.revoked_at IS NULL'
const numericAssertion = /^\s*sum\(\s*(-?(?:0|[1-9]\d{0,5}))\s*,\s*(-?(?:0|[1-9]\d{0,5}))\s*\)\s*===\s*(-?(?:0|[1-9]\d{0,6}))\s*$/u
export const evidenceColumn = `COALESCE((SELECT jsonb_agg(jsonb_build_object('runId',e.run_id,'spanId',e.span_id)
    ORDER BY e.run_id,e.span_id) FROM (
      SELECT run_id,span_id FROM tiny_memory_evidence WHERE doc_id=d.id ORDER BY run_id,span_id LIMIT 8
    ) e),'[]'::jsonb) AS provenance`

export async function captureMemory(db: Pool, runId: string): Promise<void> {
  await transaction(db, async tx => {
    const { rows } = await tx.query<{ id: string, assertions: unknown }>(`SELECT s.id,
        CASE WHEN s.kind='review' THEN s.input ELSE s.input->'expression' END AS assertions
      FROM tiny_runs r JOIN tiny_spans s ON s.trace_id=r.id AND s.parent='a'||r.epoch
      WHERE r.id=$1 AND r.status='done' AND s.status='ok'
        AND NOT EXISTS (SELECT 1 FROM tiny_events WHERE run_id=r.id AND kind='undone')
        AND NOT EXISTS (SELECT 1 FROM tiny_spans v WHERE v.trace_id=r.id AND v.parent=s.parent
          AND v.kind='review' AND v.status<>'ok')
        AND ((s.kind='review' AND s.output->'passed'='true'::jsonb AND jsonb_typeof(s.input)='array')
          OR (s.kind='tool' AND s.name='check_js' AND s.input->>'path'='sum.js' AND s.output='"true"'::jsonb))
      ORDER BY (s.kind='review') DESC,s.started_at DESC,s.id LIMIT 8`, [runId])
    const captured = new Map<string,{ key: string, title: string, text: string, span: string }>()
    for (const { id, assertions } of rows) {
      const expressions = Array.isArray(assertions) ? assertions : typeof assertions === 'string' ? assertions.split('&&') : []
      const checks = expressions.map(expression => typeof expression === 'string' &&
        expression.match(numericAssertion))
      // Copy only verified numeric cases. Run text, tool output, and approval payloads stay in the Run.
      if (checks.some(check => !check)) continue
      for (const check of checks) {
        if (!check || captured.size >= 4) break
        const [,left,right,expected] = check
        const call = `sum(${left}, ${right})`
        const key = `sum.js:${call} === ${expected}`
        if (captured.has(key)) continue
        const detail = Number(left) !== 0 && Number(left) === -Number(right) && Number(expected) === 0 ? '覆盖正负数相消的加法边界。' : ''
        captured.set(key,{key,title:`sum.js 回归用例 · ${call}`,
          text:`验证 sum.js 的加法行为时，使用断言 ${call} === ${expected}。${detail}`,span:id})
      }
    }
    if (!captured.size) return
    const candidates = JSON.stringify([...captured.values()])
    // Acquire uniqueness locks in the same order across concurrent Runs.
    await tx.query(`INSERT INTO tiny_knowledge_docs(title,text,memory_key)
      SELECT title,text,key FROM jsonb_to_recordset($1::jsonb) AS c(key text,title text,text text)
      ORDER BY key ON CONFLICT(memory_key) DO NOTHING`, [candidates])
    await tx.query(`INSERT INTO tiny_memory_evidence(doc_id,run_id,span_id)
      SELECT d.id,$2,c.span FROM jsonb_to_recordset($1::jsonb) AS c(key text,span text)
      JOIN tiny_knowledge_docs d ON d.memory_key=c.key ON CONFLICT DO NOTHING`, [candidates,runId])
  })
}

export function embeddingConfig(): EmbeddingConfig | undefined {
  const model = process.env.TINY_MEMORY_EMBED_MODEL?.trim()
  if (!model) return
  const url = URL.parse(process.env.TINY_MEMORY_OLLAMA_URL || 'http://127.0.0.1:11434')
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return
  url.pathname = url.pathname.replace(/\/$/, '') + '/api/embed'
  return { model, url:url.href, space:JSON.stringify([url.href,model]) }
}

export async function embed(config: EmbeddingConfig, input: string[], truncate = false): Promise<number[][] | undefined> {
  try {
    const response = await fetch(config.url, {
      method:'POST', headers:{ 'content-type':'application/json' }, redirect:'error',
      body:JSON.stringify({ model:config.model, input, truncate }), signal:AbortSignal.timeout(3000),
    })
    if (!response.ok) return
    const body = await readModelJson(response) as { embeddings?: unknown } | undefined
    const embeddings = body?.embeddings
    if (!Array.isArray(embeddings) || embeddings.length !== input.length) return
    const vectors: number[][] = []
    for (const vector of embeddings) {
      if (!Array.isArray(vector) || !vector.length || vector.length > 4096 ||
          !vector.every(value => typeof value === 'number' && Number.isFinite(value)) ||
          (vectors.length && vectors[0].length !== vector.length)) return
      const norm = Math.hypot(...vector)
      if (!norm || !Number.isFinite(norm)) return
      vectors.push(vector.map(value => Math.fround(value / norm)))
    }
    return vectors
  } catch { return }
}

export async function indexMemory(db: Pool, id?: number) {
  const config = embeddingConfig()
  if (!config) return { indexed:0, status:'disabled' as const }
  const { rows } = await db.query<{ id: number, title: string, text: string }>(`SELECT d.id,d.title,d.text
    FROM tiny_knowledge_docs d WHERE ${activeMemory} AND (d.embedding IS NULL OR d.embedding_space IS DISTINCT FROM $1)
      AND ($2::int IS NULL OR d.id=$2) ORDER BY d.id LIMIT 8`, [config.space,id])
  if (!rows.length) return { indexed:0, status:'ready' as const }
  const vectors = await embed(config, rows.map(({ title,text }) => `${title}\n${text}`),true)
  if (!vectors) return { indexed:0, status:'unavailable' as const }
  const result = await db.query(`UPDATE tiny_knowledge_docs d SET embedding_space=$1,embedding=v.embedding
    FROM (SELECT (item->>'id')::int AS id, ARRAY(SELECT value::real
      FROM jsonb_array_elements_text(item->'vector')) AS embedding FROM jsonb_array_elements($2::jsonb) item) v
    WHERE d.id=v.id AND ${activeMemory}`, [config.space, JSON.stringify(rows.map(({id}, i) => ({id,vector:vectors[i]})))])
  return { indexed:result.rowCount ?? 0, status:'ready' as const }
}

export async function memoryEntries(db: Pool) {
  const config = embeddingConfig()
  const { rows } = await db.query<MemoryEntry>(`SELECT d.id,d.title,d.text,d.approved,d.revision,d.revoked_at AS "revokedAt",
    d.supersedes_id AS supersedes,d.memory_key IS NOT NULL AS captured,${evidenceColumn},
    (d.embedding IS NOT NULL AND d.embedding_space IS NOT DISTINCT FROM $1) AS indexed
    FROM tiny_knowledge_docs d ORDER BY (NOT d.approved AND d.revoked_at IS NULL) DESC,d.id DESC LIMIT 100`, [config?.space])
  return { entries:rows, embeddingModel:config?.model ?? null }
}

export async function proposeCorrection(db:Pool, id:number, revision:number, text:string) {
  const {rows} = await db.query(`INSERT INTO tiny_knowledge_docs(title,text,supersedes_id,supersedes_revision)
    SELECT title,$3,id,revision FROM tiny_knowledge_docs
    WHERE id=$1 AND revision=$2 AND approved AND revoked_at IS NULL AND text<>$3 RETURNING id`,[id,revision,text])
  if (!rows.length) throw new Conflict('原记忆已变化或正文没有修改')
  return {id:rows[0].id}
}

export async function reviewMemory(db: Pool, id: number, revision: number, action: 'approve' | 'revoke') {
  const approve = action === 'approve'
  const version = await transaction(db, async tx=>{
    const {rows:[row]} = await tx.query(`UPDATE tiny_knowledge_docs
      SET approved=$3,revision=revision+1,revoked_at=CASE WHEN $3 THEN NULL ELSE now() END,embedding=NULL,embedding_space=NULL
      WHERE id=$1 AND revision=$2 AND revoked_at IS NULL AND (NOT $3 OR NOT approved)
      RETURNING revision,supersedes_id,supersedes_revision`, [id,revision,approve])
    if (!row) throw new Conflict('记忆状态已变化，请刷新后重新操作')
    if (approve && row.supersedes_id) {
      const old = await tx.query(`UPDATE tiny_knowledge_docs SET approved=false,revision=revision+1,revoked_at=now(),
        embedding=NULL,embedding_space=NULL WHERE id=$1 AND revision=$2 AND approved AND revoked_at IS NULL`,
        [row.supersedes_id,row.supersedes_revision])
      if (!old.rowCount) throw new Conflict('原记忆已撤回或被另一份更正替换')
    }
    return row.revision
  })
  return { revision:version, ...(approve ? await indexMemory(db,id) : {}) }
}
