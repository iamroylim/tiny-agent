import type { Pool, PoolClient } from 'pg'
import { readModelJson } from '../../llm/model.ts'
import { transaction } from '../../infra/transaction.ts'
import { Conflict } from '../../control/sessions.ts'
import { isFilePath } from '../project/path.js'

export type Evidence = { runId: string, spanId: string }
type EmbeddingConfig = { model: string, url: string, space: string }
type MemoryEntry = {
  id: number, title: string, text: string, approved: boolean, revision: number,
  supersedes:number|null, revokedAt: Date | null, captured: boolean, provenance: Evidence[], indexed: boolean,
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
export function extractTerms(text: string): string[] {
  const words = new Set<string>()
  for (const word of segmenter.segment(text.normalize('NFKC').toLowerCase())) {
    if (word.isWordLike) words.add(word.segment)
  }
  return [...words]
}

export async function initLongMemory(tx: PoolClient): Promise<void> {
  await tx.query(`ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS memory_key text UNIQUE;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 0;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS supersedes_id int REFERENCES tiny_knowledge_docs(id);
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS supersedes_revision int;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS embedding_space text;
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS embedding real[];
    ALTER TABLE tiny_knowledge_docs ADD COLUMN IF NOT EXISTS search_terms text[];
    CREATE INDEX IF NOT EXISTS tiny_knowledge_terms_gin ON tiny_knowledge_docs USING GIN (search_terms);
    CREATE INDEX IF NOT EXISTS tiny_knowledge_terms_null_idx ON tiny_knowledge_docs (id) WHERE search_terms IS NULL;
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
const allowedCheckKinds = new Set(['test', 'typecheck', 'syntax'])
export const evidenceColumn = `COALESCE((SELECT jsonb_agg(jsonb_build_object('runId',e.run_id,'spanId',e.span_id)
    ORDER BY e.run_id,e.span_id) FROM (
      SELECT run_id,span_id FROM tiny_memory_evidence WHERE doc_id=d.id ORDER BY run_id,span_id LIMIT 8
    ) e),'[]'::jsonb) AS provenance`

type CapturedCandidate = { key: string, title: string, text: string, span: string, terms: string[] }

function recordCandidate(captured: Map<string, CapturedCandidate>, key: string, title: string, text: string, span: string) {
  if (captured.has(key) || captured.size >= 4) return
  captured.set(key, { key, title: title.slice(0, 160), text: text.slice(0, 4000), span, terms: extractTerms(`${title}\n${text}`) })
}

export async function captureMemory(db: Pool, runId: string, modifiedPaths?: string[]): Promise<void> {
  await transaction(db, async tx => {
    const { rows: [meta] } = await tx.query<{
      mode: string | null, status: string, epoch: number, published: boolean,
      verification: { status?: string, reviewSpanId?: string, checks?: Array<{ name?: string, passed?: boolean }> } | null
    }>(`
      SELECT r.context->>'mode' AS mode, r.status, r.epoch, r.published, r.verification
      FROM tiny_runs r
      WHERE r.id=$1 AND r.status='done'
        AND NOT EXISTS (SELECT 1 FROM tiny_events WHERE run_id=r.id AND kind='undone')`, [runId])
    if (!meta) return

    const captured = new Map<string, CapturedCandidate>()

    if (meta.mode === 'agent') {
      if (meta.verification?.status !== 'passed' || !meta.published) return
      const persistedReviewSpanId = typeof meta.verification.reviewSpanId === 'string' && meta.verification.reviewSpanId
        ? meta.verification.reviewSpanId
        : null
      // Use the authoritative final verification record (and its persisted reviewSpanId across epochs).
      const { rows: spans } = await tx.query<{ id: string, kind: string, name: string, input: Record<string, unknown> | null, output: unknown }>(`
        SELECT s.id, s.kind, s.name, s.input, s.output
        FROM tiny_spans s
        WHERE s.trace_id=$1 AND s.status='ok'
          AND ((s.kind='review' AND ($2::text IS NULL OR s.id=$2))
            OR (s.kind='tool' AND s.name IN ('run_project_check','edit_file','write_file','delete_file','rename_file')))
        ORDER BY (s.kind='review') DESC, s.started_at DESC, s.id LIMIT 64`, [runId, persistedReviewSpanId])

      const editedPaths = new Set<string>(
        (modifiedPaths ?? []).filter(p => isFilePath(p)),
      )
      let reviewSpanId = spans.find(s => s.kind === 'review')?.id
      const verifiedKinds = new Set<string>()

      for (const check of meta.verification.checks ?? []) {
        if (check.passed && typeof check.name === 'string' && allowedCheckKinds.has(check.name)) {
          verifiedKinds.add(check.name)
        }
      }

      for (const s of spans) {
        if (s.kind === 'review') {
          reviewSpanId ??= s.id
          continue
        }
        if (s.name === 'run_project_check') {
          const kind = typeof s.input?.kind === 'string' && allowedCheckKinds.has(s.input.kind) ? s.input.kind : undefined
          let targets: string[] = []
          if (typeof s.output === 'string') {
            try {
              const parsed = JSON.parse(s.output) as { targets?: unknown, passed?: unknown }
              if (parsed.passed === true && Array.isArray(parsed.targets)) {
                targets = parsed.targets.filter((p): p is string => typeof p === 'string' && isFilePath(p)).sort()
              }
            } catch { /* Ignore non-JSON outputs. */ }
          }
          if (kind && targets.length) {
            verifiedKinds.add(kind)
            const listed = targets.slice(0, 6).join(', ')
            recordCandidate(
              captured,
              `project:check:${kind}:${targets.slice(0, 6).join(',')}`,
              `项目验证 (${kind}) · ${targets[0]}`,
              `使用 run_project_check (${kind}) 验证 ${listed} 可在隔离环境中确认正确性。`,
              s.id,
            )
          }
        } else if (!modifiedPaths) {
          const candidatePath = typeof s.input?.path === 'string' ? s.input.path
            : typeof s.input?.to === 'string' ? s.input.to : undefined
          if (candidatePath && isFilePath(candidatePath)) editedPaths.add(candidatePath)
        }
      }

      if (reviewSpanId && editedPaths.size && verifiedKinds.size) {
        const sortedPaths = [...editedPaths].sort().slice(0, 6)
        const sortedKinds = [...verifiedKinds].sort()
        recordCandidate(
          captured,
          `project:verified:${sortedPaths.join(',')}:${sortedKinds.join(',')}`,
          `已验证修改 · ${sortedPaths.slice(0, 2).join(', ')}`,
          `修改 ${sortedPaths.join(', ')} 后应执行 ${sortedKinds.join('、')} 隔离验证确认通过。`,
          reviewSpanId,
        )
      }
    } else {
      const { rows } = await tx.query<{ id: string, assertions: unknown }>(`SELECT s.id,
          CASE WHEN s.kind='review' THEN s.input ELSE s.input->'expression' END AS assertions
        FROM tiny_runs r JOIN tiny_spans s ON s.trace_id=r.id AND s.parent='a'||r.epoch
        WHERE r.id=$1 AND r.status='done' AND s.status='ok'
          AND NOT EXISTS (SELECT 1 FROM tiny_spans v WHERE v.trace_id=r.id AND v.parent=s.parent
            AND v.kind='review' AND v.status<>'ok')
          AND ((s.kind='review' AND s.output->'passed'='true'::jsonb AND jsonb_typeof(s.input)='array')
            OR (s.kind='tool' AND s.name='check_js' AND s.input->>'path'='sum.js' AND s.output='"true"'::jsonb))
        ORDER BY (s.kind='review') DESC,s.started_at DESC,s.id LIMIT 8`, [runId])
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
          const detail = Number(left) !== 0 && Number(left) === -Number(right) && Number(expected) === 0 ? '覆盖正负数相消的加法边界。' : ''
          recordCandidate(
            captured,
            key,
            `sum.js 回归用例 · ${call}`,
            `验证 sum.js 的加法行为时，使用断言 ${call} === ${expected}。${detail}`,
            id,
          )
        }
      }
    }

    if (!captured.size) return
    const candidates = JSON.stringify([...captured.values()])
    // Acquire uniqueness locks in the same order across concurrent Runs.
    await tx.query(`INSERT INTO tiny_knowledge_docs(title,text,memory_key,search_terms)
      SELECT title,text,key,terms FROM jsonb_to_recordset($1::jsonb) AS c(key text,title text,text text,terms text[])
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
  const {rows:[current]} = await db.query<{title:string}>(`SELECT title FROM tiny_knowledge_docs
    WHERE id=$1 AND revision=$2 AND approved AND revoked_at IS NULL AND text<>$3`,[id,revision,text])
  if (!current) throw new Conflict('原记忆已变化或正文没有修改')
  const terms = extractTerms(`${current.title}\n${text}`)
  const {rows} = await db.query(`INSERT INTO tiny_knowledge_docs(title,text,supersedes_id,supersedes_revision,search_terms)
    SELECT title,$3,id,revision,$4::text[] FROM tiny_knowledge_docs
    WHERE id=$1 AND revision=$2 AND approved AND revoked_at IS NULL AND text<>$3 RETURNING id`,[id,revision,text,terms])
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
