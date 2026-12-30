import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test, type TestContext } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { Pool } from 'pg'
import { handleObserveRoute } from '../../src/api/observe.ts'
import { applyApproval, Conflict, migrate, submitRun } from '../../src/infra/db.ts'
import { addDoc, approveDoc, initKnowledge, retrieve, retrieveMemory } from '../../src/domains/memory/knowledge.ts'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'
import { captureMemory, indexMemory, memoryEntries, reviewMemory } from '../../src/domains/memory/long-memory.ts'

let labDir: string
let services: Awaited<ReturnType<typeof connectLocalStorage>>
const envNames = ['TINY_MEMORY_EMBED_MODEL', 'TINY_MEMORY_OLLAMA_URL'] as const
const originalEnv = envNames.map(name => process.env[name])
before(async () => {
  for (const name of envNames) delete process.env[name]
  labDir = await mkdtemp(join(tmpdir(), 'tiny-long-memory-'))
  services = await connectLocalStorage(labDir)
})
beforeEach(async () => {
  await services.db.query('TRUNCATE memory_evidence,knowledge_docs RESTART IDENTITY')
})
after(async () => {
  for (const [i,name] of envNames.entries()) {
    const value = originalEnv[i]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try { await services?.close() } finally { await rm(labDir,{recursive:true,force:true}) }
})

async function run(db: Pool, status = 'done', expr = 'sum(-2, 2) === 0') {
  const id = randomUUID()
  await db.query(`INSERT INTO runs(id,idempotency_key,task,model,shared_note,status,lease_version,answer)
    VALUES ($1::uuid,$1::text,'Raw run instructions','mock','', $2,2,'Raw answer')`, [id, status])
  await db.query(`INSERT INTO trace_spans(trace_id,id,parent,kind,name,status,started_at,ms,input,output)
    VALUES ($1,'lease-2/t3','lease-2','tool','check_js','ok',now(),0,jsonb_build_object('path','sum.js','expression',$2::text),'"true"')`, [id, expr])
  return id
}

function api(db: Pool, path: string, body?: unknown) {
  return handleObserveRoute(db, `/library/${path}`, 'mock', body === undefined ? undefined : async () => body)
}

async function ollama(t: TestContext, respond: (input: string[]) => number[][] | undefined | Promise<number[][] | undefined>) {
  const calls: string[][] = []
  const server = createServer(async (req,res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { model,input,truncate } = JSON.parse(Buffer.concat(chunks).toString())
    if (req.method !== 'POST' || req.url !== '/api/embed' || !model || !Array.isArray(input) ||
        truncate !== input.every(text => typeof text === 'string' && text.includes('\n'))) {
      res.writeHead(400).end()
      return
    }
    calls.push(input)
    const embeddings = await respond(input)
    if (!embeddings) {
      res.writeHead(503).end()
      return
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({model,embeddings}))
  })
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve))
  const address = server.address() as {port:number}
  t.after(async () => {
    for (const name of envNames) delete process.env[name]
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  process.env.TINY_MEMORY_EMBED_MODEL = 'test-model'
  process.env.TINY_MEMORY_OLLAMA_URL = `http://127.0.0.1:${address.port}`
  return calls
}

test('captures only verified finished Run evidence and enforces review revision and legacy boundaries', async () => {
  const {db} = services
  const one = await run(db)
  const two = await run(db,'done','sum( -2, 2 ) === 0')
  const ignored = [await run(db,'failed'),await run(db,'waiting'),await run(db,'done','[true][0]'),
    await run(db,'done','sum(-3, 3) === 0 && "untrusted"'),await run(db,'done','sum(-4, 4) === 0')]
  await db.query(`INSERT INTO trace_spans(trace_id,id,parent,kind,name,status,started_at,ms)
    VALUES ($1,'lease-2/review','lease-2','review','review','failed',now(),0)`, [ignored.at(-1)])
  await Promise.all([one,one,two,...ignored].map(id => captureMemory(db,id)))
  const {entries:[pending,...others]} = await memoryEntries(db)
  assert.equal(others.length,0)
  assert.equal(pending.approved,false)
  assert.equal(pending.revision,0)
  assert.deepEqual(pending.provenance.map(e => e.runId).sort(),[one,two].sort())
  assert.ok(pending.provenance.every(e => e.spanId === 'lease-2/t3'))
  assert.match(pending.text,/sum\(-2, 2\) === 0/)
  assert.deepEqual(await retrieve(db,'相消'),[])
  assert.deepEqual(await api(db,'approve',{ id:pending.id }),{approved:false})
  await assert.rejects(api(db,'memory/approve',{id:pending.id}))

  const edits = await Promise.allSettled([0,1].map(() => api(db,'memory/approve',{id:pending.id,revision:0})))
  assert.equal(edits.filter(edit => edit.status === 'fulfilled').length,1)
  assert.ok(edits.some(edit => edit.status === 'rejected' && edit.reason instanceof Conflict))
  assert.deepEqual((await retrieve(db,'相消')).map(source => source.id),[pending.id])
  assert.deepEqual(await api(db,'retrieve',{query:'相消'}),[])
  await assert.rejects(api(db,'memory/revoke',{id:pending.id,revision:0}),Conflict)

  const job = await submitRun(db,randomUUID(),'验证相消','mock')
  const approval = {id:'tool-call-1',path:'sum.js',before:'-',after:'+'}
  await db.query(`UPDATE runs SET status='waiting',approval_request=$2 WHERE id=$1`, [job,approval])
  await api(db,'memory/revoke',{id:pending.id,revision:1})
  await captureMemory(db,one)
  const {entries:[withdrawn]} = await memoryEntries(db)
  assert.equal(withdrawn.id,pending.id)
  assert.equal(withdrawn.approved,false)
  assert.ok(withdrawn.revokedAt)
  await assert.rejects(api(db,'memory/approve',{id:pending.id,revision:2}),Conflict)
  assert.deepEqual(await retrieve(db,'相消'),[])
  const next = await submitRun(db,randomUUID(),'验证相消','mock')
  const {rows} = await db.query('SELECT id,frozen_inputs,approval_request,approval_allowed FROM runs WHERE id IN ($1,$2)',[job,next])
  assert.deepEqual(rows.find(row => row.id === job)?.frozen_inputs.retrievedDocs.map((doc: {id:number}) => doc.id),[pending.id])
  assert.deepEqual(rows.find(row => row.id === job)?.approval_request,approval)
  assert.equal(rows.find(row => row.id === job)?.approval_allowed,null)
  assert.deepEqual(rows.find(row => row.id === next)?.frozen_inputs.retrievedDocs,[])
  await assert.rejects(applyApproval(db,job,{ id:String(pending.id),allow:true }),Conflict)
  await applyApproval(db,job,{ id:approval.id,allow:true })
})

test('copies the independent review evidence once and refuses to recapture a dismissed candidate', async () => {
  const {db} = services
  const id = await run(db)
  await db.query(`INSERT INTO trace_spans(trace_id,id,parent,kind,name,status,started_at,ms,input,output)
    VALUES ($1,'lease-2/review','lease-2','review','review','ok',now(),0,$2,$3)`,
  [id,JSON.stringify(['sum(2,3) === 5','sum(-2,2) === 0']),{passed:true}])
  await captureMemory(db,id)
  const {entries} = await memoryEntries(db)
  assert.equal(entries.length,2)
  assert.ok(entries.every(row => row.provenance.length === 1 && row.provenance[0].spanId === 'lease-2/review'))
  await reviewMemory(db,entries[0].id,0,'revoke')
  await captureMemory(db,id)
  assert.deepEqual((await memoryEntries(db)).entries.find(row => row.id === entries[0].id)?.revokedAt instanceof Date,true)
})

test('deduplicates before ranking and uses a UTF-8 safe snippet around a late keyword hit', async () => {
  const {db} = services
  const long = '💡工具。'.repeat(300)
  const text = long + '\n稀有相消边界。' + long
  for (let i = 0; i < 22; i++) await approveDoc(db,await addDoc(db,'回归 '+i,text))
  const other = await addDoc(db,'回归',`同类案例。稀有相消。${long}`)
  await approveDoc(db,other)
  const recall = await retrieveMemory(db,'稀有 相消 回归')
  assert.equal(recall.mode,'keyword')
  assert.deepEqual(recall.sources.map(hit => hit.id),[1,other])
  assert.ok(recall.sources.every(hit => hit.text.includes('相消') && hit.text.isWellFormed() && hit.text.length <= 600))
  assert.equal(recall.bytes,Buffer.byteLength(JSON.stringify(recall.sources.map(({id,title,text}) => ({id,title,text})))))
  assert.ok(recall.bytes <= 3600 && recall.estimatedTokens <= 1100)
})

async function checkHybrid(db: Pool, backend: 'array' | 'pgvector', t: TestContext) {
  let available = true
  let wrongDimension = false
  const calls = await ollama(t,input => available ? input.map(text => {
    if (text.includes('lexical only')) return [0,1,0]
    if (text.includes('Citrus')) return [0,0,1]
    if (text.includes('summer fruit') && wrongDimension) return [1,0]
    if (text.includes('long sour')) return [0.99,0.01,0]
    return [1,0,0]
  }) : undefined)

  const semantic = await addDoc(db,'Watermelon','A chilled vine crop.')
  const both = await addDoc(db,'Melon','A summer fruit. long sour.')
  const lexical = await addDoc(db,'Field note','A summer fruit. lexical only.')
  const unrelated = await addDoc(db,'Citrus','An unrelated entry.')
  const draft = await addDoc(db,'Pending','A summer fruit.')
  assert.equal((await retrieveMemory(db,'summer fruit')).reason,'unindexed')
  for (const id of [semantic,both,lexical,unrelated]) await approveDoc(db,id)
  const result = await retrieveMemory(db,'summer fruit')
  assert.equal(result.mode,'hybrid')
  assert.equal(result.vectorBackend,backend)
  assert.deepEqual(result.sources.map(source => source.id),[both,semantic,lexical])
  assert.equal(result.sources.find(source => source.id === semantic)?.keywordMatches,0)
  assert.equal(result.sources.find(source => source.id === semantic)?.cosine,1)
  const persisted = await db.query('SELECT id,cardinality(embedding) AS dimensions FROM knowledge_docs ORDER BY id')
  assert.equal(persisted.rows.find(row => row.id === draft)?.dimensions,null)
  assert.equal(persisted.rows.find(row => row.id === semantic)?.dimensions,3)
  assert.equal(calls.some(input => input.some(text => text.startsWith('Pending'))),false)

  wrongDimension = true
  assert.equal((await retrieveMemory(db,'summer fruit')).reason,'incompatible')
  wrongDimension = false
  available = false
  const downgraded = await retrieveMemory(db,'summer fruit')
  assert.equal(downgraded.mode,'keyword')
  assert.equal(downgraded.reason,'unavailable')
  assert.deepEqual(downgraded.sources.map(source => source.id),[both,lexical])
  process.env.TINY_MEMORY_EMBED_MODEL = 'replacement-model'
  assert.equal((await indexMemory(db)).status,'unavailable')
  available = true
  assert.equal((await indexMemory(db)).indexed,4)
  await reviewMemory(db,both,1,'revoke')
  assert.ok(!(await retrieveMemory(db,'summer fruit')).sources.some(source => source.id === both))
  assert.equal((await db.query('SELECT embedding FROM knowledge_docs WHERE id=$1',[both])).rows[0].embedding,null)
}

test('uses stored cosine embeddings on plain PGlite and exposes keyword degradation', async t => {
  await checkHybrid(services.db,'array',t)
})

test('withdrawal wins over unfinished vector recall and backfill', async t => {
  const {db} = services
  const indexed = await addDoc(db,'Alpha','Fixed terms for alpha.')
  const backfill = await addDoc(db,'Beta','Fixed terms for beta.')
  await approveDoc(db,backfill)
  let pauseBackfill = false
  const searchEntered = Promise.withResolvers<void>()
  const backfillEntered = Promise.withResolvers<void>()
  const continueEmbed = Promise.withResolvers<void>()
  await ollama(t,async input => {
    if (input[0] === 'alpha') {
      searchEntered.resolve()
      await continueEmbed.promise
    } else if (pauseBackfill) {
      backfillEntered.resolve()
      await continueEmbed.promise
    }
    return input.map(() => [1,0,0])
  })
  await approveDoc(db,indexed)
  pauseBackfill = true
  const search = retrieveMemory(db,'alpha')
  const index = indexMemory(db)
  try {
    await Promise.all([searchEntered.promise,backfillEntered.promise])
    await reviewMemory(db,indexed,1,'revoke')
    await reviewMemory(db,backfill,1,'revoke')
  } finally { continueEmbed.resolve() }
  assert.deepEqual((await search).sources,[])
  assert.equal((await index).indexed,0)
  const {rows} = await db.query('SELECT embedding FROM knowledge_docs ORDER BY id')
  assert.deepEqual(rows.map(row => row.embedding),[null,null])
})

test('uses the actual pgvector cosine operator when the PGlite extension is loaded', async t => {
  const plugin = '@electric-sql/pglite-pgvector'
  const {vector} = await import(plugin)
  const dir = await mkdtemp(join(tmpdir(),'tiny-pgv-'))
  const pg = await PGlite.create({extensions:{vector}})
  await pg.exec('CREATE EXTENSION vector')
  const server = new PGLiteSocketServer({db:pg,path:join(dir,'.s.PGSQL.5432')})
  await server.start()
  const db = new Pool({host:dir,port:5432,user:'postgres',database:'postgres',max:1,idleTimeoutMillis:0})
  t.after(async () => {
    await db.end()
    await server.stop()
    await pg.close()
    await rm(dir,{recursive:true,force:true})
  })
  await migrate(db)
  await initKnowledge(db)
  await checkHybrid(db,'pgvector',t)
})

test('DB-side GIN pushdown retrieves accurately over >256 legacy NULL rows and large doc sets', async () => {
  const { db } = services
  // Insert 280 legacy rows (>256 single batch limit) with search_terms IS NULL and target at row #280.
  const legacyBulk = Array.from({ length: 279 }, (_, i) => ({
    title: `Legacy noise ${i}`,
    text: `Old background row ${i}.`,
  }))
  await db.query(`INSERT INTO knowledge_docs(title, text, approved)
    SELECT title, text, true FROM jsonb_to_recordset($1::jsonb) AS r(title text, text text)`, [JSON.stringify(legacyBulk)])
  await db.query(`INSERT INTO knowledge_docs(title, text, approved)
    VALUES ('Legacy note #280', 'Unique needle phoenix token.', true)`)
  const legacyHit = await retrieveMemory(db, 'phoenix')
  assert.equal(legacyHit.sources.length, 1)
  assert.match(legacyHit.sources[0].text, /phoenix/)

  // Bulk insert 500 unrelated noise docs + 1 target doc and verify fast indexed retrieval.
  const bulk = Array.from({ length: 500 }, (_, i) => ({
    title: `Noise entry ${i}`,
    text: `Ordinary background record number ${i}.`,
    terms: ['noise', 'entry', String(i), 'ordinary', 'background', 'record', 'number'],
  }))
  await db.query(`INSERT INTO knowledge_docs(title, text, approved, search_terms)
    SELECT title, text, true, terms FROM jsonb_to_recordset($1::jsonb)
    AS r(title text, text text, terms text[])`, [JSON.stringify(bulk)])
  const target = await addDoc(db, '数据库连接池调优', '排查 PostgreSQL 连接泄漏与超时告警。')
  await approveDoc(db, target)
  const recall = await retrieveMemory(db, '连接泄漏 PostgreSQL')
  assert.equal(recall.sources.length, 1)
  assert.equal(recall.sources[0].id, target)
})
