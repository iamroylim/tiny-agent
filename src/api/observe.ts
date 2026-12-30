import { readFileSync } from 'node:fs'
import type { Pool } from 'pg'
import { z } from 'zod'
import { recordScore, traceDetail, traceList } from '../observability/trace.ts'
import { addDoc, addPrompt, approveDoc, library, retrieve, retrieveMemory } from '../domains/memory/knowledge.ts'
import { indexMemory, memoryEntries, proposeCorrection, reviewMemory } from '../domains/memory/long-memory.ts'
import { evaluate, InvalidSuite } from '../observability/evals.ts'

const rating = z.strictObject({ value: z.number().min(0).max(1), comment: z.string().max(500) })
const suite = z.strictObject({ config: z.string().min(1).max(12000) })
const memoryChange = z.strictObject({ id: z.int32().positive(), revision: z.int32().min(0) })
const search = z.strictObject({ query: z.string().max(2000) })
const sample = readFileSync(new URL('../../eval/suite.yaml', import.meta.url), 'utf8')
let evaluating = false

export async function handleObserveRoute(db: Pool, path: string, model: string, post?: () => Promise<unknown>) {
  if (!post && path === '/traces') return traceList(db)
  const trace = path.match(/^\/traces\/([^/]+)(\/score)?$/)
  if (trace) {
    const id = z.uuid().parse(trace[1])
    if (!post && !trace[2]) return traceDetail(db, id)
    if (post && trace[2]) {
      const { value, comment } = rating.parse(await post())
      if (await recordScore(db, id, 'human', value, comment)) return { value, comment }
    }
  }
  if (!post && path === '/library') return library(db)
  if (post && path === '/library/prompts') return { version: await addPrompt(db, z.object({ text: z.string() }).parse(await post()).text) }
  if (post && path === '/library/docs') {
    const { title, text } = z.object({ title: z.string(), text: z.string() }).parse(await post())
    return { id: await addDoc(db, title, text) }
  }
  if (post && path === '/library/approve') {
    const { id } = z.object({ id: z.int().positive() }).parse(await post())
    return { approved: await approveDoc(db, id) }
  }
  if (post && path === '/library/retrieve') return retrieve(db, z.object({ query: z.string().max(2000) }).parse(await post()).query, true)
  if (!post && path === '/library/memory') return memoryEntries(db)
  if (post && path === '/library/memory/search') return retrieveMemory(db, search.parse(await post()).query)
  if (post && path === '/library/memory/correct') {
    const { id, revision, text } = memoryChange.extend({
      text: z.string().trim().min(1).max(4000).refine(s => s.isWellFormed() && !s.includes('\0')),
    }).parse(await post())
    return proposeCorrection(db, id, revision, text)
  }
  if (post && path === '/library/memory/index') {
    z.strictObject({}).parse(await post())
    return indexMemory(db)
  }
  if (post && (path === '/library/memory/approve' || path === '/library/memory/revoke')) {
    const { id, revision } = memoryChange.parse(await post())
    return reviewMemory(db, id, revision, path.endsWith('/approve') ? 'approve' : 'revoke')
  }
  if (path === '/batches') {
    if (!post) {
      const { rows } = await db.query(`SELECT b.id,b.created_at,count(*)::int AS total,
        count(*) FILTER(WHERE (c.grade->>'pass')::boolean)::int AS passed
        FROM eval_batches b JOIN eval_results c ON b.id=c.batch_id GROUP BY b.id ORDER BY b.created_at DESC LIMIT 20`)
      return { sample, batches: rows }
    }
    const { config } = suite.parse(await post())
    if (evaluating) throw new InvalidSuite('评测正在运行，请稍候')
    evaluating = true
    try { return { id: await evaluate(db, config, model) } } finally { evaluating = false }
  }
  if (!post && path.startsWith('/batches/')) {
    const id = z.uuid().parse(path.slice(9))
    const batch = (await db.query('SELECT * FROM eval_batches WHERE id=$1', [id])).rows[0]
    if (batch) {
      return {
        ...batch,
        cells: (await db.query('SELECT * FROM eval_results WHERE batch_id=$1 ORDER BY created_at,test,label', [id])).rows,
      }
    }
  }
}
