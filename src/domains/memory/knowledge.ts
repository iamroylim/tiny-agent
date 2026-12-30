import { counter } from '../../core/context.ts'
import type { Pool } from 'pg'
import { z } from 'zod'
import { transaction } from '../../infra/transaction.ts'
import { activeMemory, embed, embeddingConfig, evidenceColumn, extractTerms, indexMemory, initLongMemory, type Evidence } from './long-memory.ts'

type Prompt = { version: number, text: string }
type Doc = { id: number, title: string, text: string, approved: boolean }
type Source = Omit<Doc, 'approved'> & { score: number }
type RecallRow = Omit<Source, 'score'> & { cosine: number | null, keyword_matches: number, provenance: Evidence[] }
type RecallHit = Source & { cosine: number | null, keywordMatches: number, provenance: Evidence[] }
type Recall = {
  mode: 'keyword' | 'hybrid', vectorBackend: 'array' | 'pgvector' | null,
  reason: 'disabled' | 'unavailable' | 'unindexed' | 'incompatible' | 'empty' | null,
  sources: RecallHit[], bytes: number, estimatedTokens: number,
}

const lock = 'SELECT pg_advisory_xact_lock(837702)'
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const content = (max: number) => z.string().max(max).refine(text =>
  text.trim().length > 0 && text.isWellFormed() && !text.includes('\0'), '请输入有效文本')
const promptText = content(2000)
const docTitle = content(160)
const docText = content(4000)
const queryText = z.string().max(2000)
const maxBytes = 3600
const maxEstimatedTokens = 1100
const snippetLength = 600
const rankWindow = 20
const candidateLimit = 120

export async function initKnowledge(db: Pool): Promise<void> {
  await transaction(db, async tx => {
    await tx.query(lock)
    await tx.query(`CREATE TABLE IF NOT EXISTS tiny_project_prompts (
      version int PRIMARY KEY,
      text text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tiny_knowledge_docs (
      id serial PRIMARY KEY,
      title text NOT NULL,
      text text NOT NULL,
      approved boolean NOT NULL DEFAULT false
    )`)
    await tx.query(`INSERT INTO tiny_project_prompts(version,text) VALUES (1,$1)
      ON CONFLICT(version) DO NOTHING`, ['先复现，再申请修改，最后验证。'])
    await initLongMemory(tx)
  })
}

export async function library(db: Pool): Promise<{ prompts: Prompt[], docs: Doc[] }> {
  const [prompts, docs] = await Promise.all([
    db.query<Prompt>('SELECT version,text FROM tiny_project_prompts ORDER BY version DESC'),
    db.query<Doc>(`SELECT id,title,text,approved FROM tiny_knowledge_docs
      WHERE memory_key IS NULL AND supersedes_id IS NULL AND revoked_at IS NULL ORDER BY id DESC`),
  ])
  return { prompts: prompts.rows, docs: docs.rows }
}

export async function addPrompt(db: Pool, text: string): Promise<number> {
  const value = promptText.parse(text)
  return transaction(db, async tx => {
    // Serialize version assignment across callers before reading the current maximum.
    await tx.query(lock)
    const { rows } = await tx.query<{ version: number }>(`INSERT INTO tiny_project_prompts(version,text)
      SELECT MAX(version)+1,$1 FROM tiny_project_prompts RETURNING version`, [value])
    return rows[0].version
  })
}

export async function addDoc(db: Pool, title: string, text: string): Promise<number> {
  const validTitle = docTitle.parse(title)
  const validText = docText.parse(text)
  const searchTerms = extractTerms(`${validTitle}\n${validText}`)
  const { rows } = await db.query<{ id: number }>(`INSERT INTO tiny_knowledge_docs(title,text,search_terms)
    VALUES ($1,$2,$3::text[]) RETURNING id`, [validTitle, validText, searchTerms])
  return rows[0].id
}

export async function approveDoc(db: Pool, id: number): Promise<boolean> {
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) return false
  const result = await db.query(`UPDATE tiny_knowledge_docs SET approved=true,
    revision=revision+CASE WHEN approved THEN 0 ELSE 1 END WHERE id=$1 AND memory_key IS NULL AND supersedes_id IS NULL AND revoked_at IS NULL`, [id])
  if (result.rowCount) await indexMemory(db,id)
  return result.rowCount === 1
}

function terms(text: string): Set<string> {
  return new Set(extractTerms(text))
}

const pgvectorCosine = '1-(d.embedding::vector <=> $3::real[]::vector)'
const arrayCosine = `(SELECT sum(x::double precision*y) /
  NULLIF(sqrt(sum(x::double precision*x)*sum(y::double precision*y)),0)
  FROM unnest(d.embedding,$3::real[]) pairs(x,y))`

async function backfillMissingTerms(db: Pool): Promise<void> {
  // Complete any pending legacy rows in bounded batches so the indexed GIN query never misses them.
  for (;;) {
    const { rows } = await db.query<{ id: number, title: string, text: string }>(`
      SELECT id, title, text FROM tiny_knowledge_docs
      WHERE search_terms IS NULL AND ${activeMemory.replaceAll('d.', '')} ORDER BY id LIMIT 256`)
    if (!rows.length) return
    const payload = JSON.stringify(rows.map(row => ({
      id: row.id,
      terms: extractTerms(`${row.title}\n${row.text}`),
    })))
    await db.query(`UPDATE tiny_knowledge_docs d SET search_terms=v.terms
      FROM jsonb_to_recordset($1::jsonb) AS v(id int, terms text[])
      WHERE d.id=v.id AND d.search_terms IS NULL`, [payload])
    if (rows.length < 256) return
  }
}

function snippet(text: string, match: number, length: number) {
  if (text.length <= length) return text
  const start = Math.min(Math.max(0,match - Math.min(96,Math.floor(length / 4))),text.length - length + 2)
  const first = start && /[\uDC00-\uDFFF]/u.test(text[start]) ? start - 1 : start
  const end = first + length - Number(first > 0)
  if (end >= text.length) return (first ? '…' : '') + text.slice(first)
  const last = /[\uDC00-\uDFFF]/u.test(text[end - 1]) ? end - 2 : end - 1
  return (first ? '…' : '') + text.slice(first,last) + '…'
}

function contextSize(sources: Source[]) {
  const json = JSON.stringify(sources.map(({ id,title,text }) => ({id,title,text})))
  const bytes = Buffer.byteLength(json)
  return { bytes, estimatedTokens:counter('o200k_base')(json) }
}

export async function retrieveMemory(db: Pool, query: string, manualOnly = false): Promise<Recall> {
  const value = queryText.parse(query).trim()
  const keywords = terms(value)
  const recall: Recall = { mode:'keyword', vectorBackend:null, reason:'empty', sources:[], ...contextSize([]) }
  if (!keywords.size) return recall

  await backfillMissingTerms(db)
  const keywordArray = [...keywords]
  const manualFilter = manualOnly ? ' AND d.memory_key IS NULL' : ''

  const config = manualOnly ? undefined : embeddingConfig()
  recall.reason = config ? 'unindexed' : 'disabled'
  let vector: number[] | undefined
  let pgvector = false
  if (config) {
    const { rows:[caps] } = await db.query<{ indexed: boolean, pgvector: boolean }>(`SELECT
      EXISTS (SELECT 1 FROM tiny_knowledge_docs d WHERE ${activeMemory}${manualFilter} AND d.embedding_space=$1 AND d.embedding IS NOT NULL) AS indexed,
      (to_regtype('vector') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_extension WHERE extname='vector')) AS pgvector`, [config.space])
    if (caps.indexed) {
      vector = (await embed(config,[value]))?.[0]
      pgvector = caps.pgvector
      recall.reason = vector ? 'incompatible' : 'unavailable'
    }
  }

  // Push lexical (GIN array overlap) and semantic candidate selection down into PostgreSQL.
  // Read the active set after embedding I/O so a withdrawal during that call is respected.
  let rows: RecallRow[]
  if (vector) {
    const { rows: [compat] } = await db.query<{ compatible: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM tiny_knowledge_docs d
      WHERE ${activeMemory}${manualFilter} AND d.embedding_space=$1 AND cardinality(d.embedding)=cardinality($2::real[])
    ) AS compatible`, [config!.space, vector])
    if (compat.compatible) {
      recall.mode = 'hybrid'
      recall.vectorBackend = pgvector ? 'pgvector' : 'array'
      recall.reason = null
    }
    const cosineExpr = pgvector ? pgvectorCosine : arrayCosine
    const cosineCase = `CASE WHEN d.embedding_space=$2 AND d.embedding IS NOT NULL AND cardinality(d.embedding)=cardinality($3::real[]) THEN ${cosineExpr} END`
    const kwCount = '(SELECT count(*)::int FROM unnest(d.search_terms) t WHERE t = ANY($1::text[]))'
    const result = await db.query<RecallRow>(`
      WITH lexical AS (
        SELECT d.id, ${kwCount} AS keyword_matches
        FROM tiny_knowledge_docs d
        WHERE ${activeMemory}${manualFilter} AND d.search_terms && $1::text[]
        ORDER BY keyword_matches DESC, d.id ASC
        LIMIT ${candidateLimit}
      ),
      semantic AS (
        SELECT d.id, ${cosineCase} AS cosine
        FROM tiny_knowledge_docs d
        WHERE ${activeMemory}${manualFilter}
          AND d.embedding_space=$2 AND d.embedding IS NOT NULL
          AND ${cosineCase} >= 0.45
        ORDER BY cosine DESC, d.id ASC
        LIMIT ${candidateLimit}
      ),
      combined AS (
        SELECT id FROM lexical UNION SELECT id FROM semantic
      )
      SELECT d.id, d.title, d.text, ${evidenceColumn},
        COALESCE(l.keyword_matches, ${kwCount}, 0) AS keyword_matches,
        COALESCE(s.cosine, ${cosineCase}) AS cosine
      FROM combined c
      JOIN tiny_knowledge_docs d ON d.id=c.id
      LEFT JOIN lexical l ON l.id=c.id
      LEFT JOIN semantic s ON s.id=c.id
      WHERE ${activeMemory}${manualFilter}`, [keywordArray, config!.space, vector])
    rows = result.rows
  } else {
    const kwCount = '(SELECT count(*)::int FROM unnest(d.search_terms) t WHERE t = ANY($1::text[]))'
    const result = await db.query<RecallRow>(`
      SELECT d.id, d.title, d.text, ${evidenceColumn},
        ${kwCount} AS keyword_matches,
        NULL::double precision AS cosine
      FROM tiny_knowledge_docs d
      WHERE ${activeMemory}${manualFilter} AND d.search_terms && $1::text[]
      ORDER BY keyword_matches DESC, d.id ASC
      LIMIT ${candidateLimit}`, [keywordArray])
    rows = result.rows
  }

  const unique = new Map<string,RecallHit>()
  for (const row of rows) {
    const keywordMatches = Number(row.keyword_matches) || 0
    const key = row.text.normalize('NFC').trim().replace(/\s+/gu,' ')
    const hit: RecallHit = { id: row.id, title: row.title, text: row.text, cosine: row.cosine, provenance: row.provenance, keywordMatches, score: 0 }
    const other = unique.get(key)
    if (other) {
      const leading = keywordMatches > other.keywordMatches || (keywordMatches === other.keywordMatches && row.id < other.id)
        ? hit : other
      const evidence = new Map([...other.provenance,...hit.provenance].map(source => [`${source.runId}/${source.spanId}`,source]))
      leading.provenance = [...evidence.values()].slice(0,8)
      leading.cosine = Math.max(hit.cosine ?? -Infinity,other.cosine ?? -Infinity)
      if (!Number.isFinite(leading.cosine)) leading.cosine = null
      unique.set(key,leading)
    } else unique.set(key,hit)
  }
  const candidates = [...unique.values()]
  const lexical = candidates.filter(hit => hit.keywordMatches)
    .sort((a,b) => b.keywordMatches - a.keywordMatches || a.id - b.id)
  const semantic = candidates.filter(hit => hit.cosine !== null && hit.cosine >= 0.45)
    .sort((a,b) => b.cosine! - a.cosine! || a.id - b.id)
  for (const [rank,hit] of lexical.slice(0,rankWindow).entries()) {
    hit.score = recall.mode === 'hybrid' ? 1 / (60 + rank + 1) : hit.keywordMatches
  }
  for (const [rank,hit] of semantic.slice(0,rankWindow).entries()) hit.score += 1 / (60 + rank + 1)

  for (const hit of candidates.filter(hit => hit.score).sort((a,b) => b.score - a.score || a.id - b.id)) {
    let match = 0
    for (const word of segmenter.segment(hit.text)) {
      if (!word.isWordLike || ![...terms(word.segment)].some(term => keywords.has(term))) continue
      match = word.index
      break
    }
    for (let length = snippetLength; length >= 64; length = Math.floor(length / 2)) {
      const source = { ...hit, text:snippet(hit.text,match,length) }
      const size = contextSize([...recall.sources,source])
      if (size.bytes > maxBytes || size.estimatedTokens > maxEstimatedTokens) continue
      recall.sources.push(source)
      Object.assign(recall,size)
      break
    }
    if (recall.sources.length === 3) break
  }
  return recall
}

export async function retrieve(db: Pool, query: string, manualOnly = false): Promise<Source[]> {
  return (await retrieveMemory(db,query,manualOnly)).sources.map(({id,title,text,score}) => ({id,title,text,score}))
}
