import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { addDoc, addPrompt, approveDoc, initKnowledge, library, retrieve } from '../../src/domains/memory/knowledge.ts'
import { connectLocalStorage } from '../../src/infra/bootstrap.ts'

let services: Awaited<ReturnType<typeof connectLocalStorage>>
let dir: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiny-knowledge-'))
  services = await connectLocalStorage(dir)
  await initKnowledge(services.db)
})
after(async () => {
  try { await services?.close() } finally { await rm(dir, { recursive: true, force: true }) }
})

test('initialization keeps the default prompt and appending preserves earlier versions', async () => {
  const { db } = services
  const initial = { version: 1, text: '先复现，再申请修改，最后验证。' }
  assert.deepEqual(await library(db), { prompts: [initial], docs: [] })

  const texts = ['先记录日志。', '最后运行测试。']
  const versions = await Promise.all(texts.map(text => addPrompt(db, text)))
  assert.deepEqual(versions.toSorted((a, b) => a - b), [2, 3])
  await Promise.all([initKnowledge(db), initKnowledge(db)])
  const { prompts } = await library(db)
  assert.deepEqual(prompts.map(prompt => prompt.version), [3, 2, 1])
  assert.deepEqual(prompts.find(prompt => prompt.version === 1), initial)
  for (const [index, version] of versions.entries()) {
    assert.deepEqual(prompts.find(prompt => prompt.version === version), { version, text: texts[index] })
  }
})

test('approved sources are ranked by unique Chinese and English terms, with at most three results', async () => {
  const { db } = services
  const title = '连接池排查'
  const text = "  PostgreSQL timeout. <script>throw 'kept as text'</script>\n"
  const best = await addDoc(db, title, text)
  const query = '连接池 POSTGRESQL timeout timeout'
  assert.deepEqual(await retrieve(db, query), [])
  assert.deepEqual((await library(db)).docs[0], { id: best, title, text, approved: false })
  assert.equal(await approveDoc(db, 999999), false)
  assert.equal(await approveDoc(db, best), true)
  assert.equal(await approveDoc(db, best), true)

  const second = await addDoc(db, 'PostgreSQL', 'Fix a timeout.')
  const third = await addDoc(db, '测试', 'Timeout timeout timeout.')
  const fourth = await addDoc(db, 'timeout', '检查服务。')
  const unmatched = await addDoc(db, 'Unrelated', 'Other notes.')
  for (const id of [second, third, fourth, unmatched]) assert.equal(await approveDoc(db, id), true)
  await addDoc(db, 'PostgreSQL 连接池', 'timeout')

  assert.deepEqual(await retrieve(db, query), [
    { id: best, title, text, score: 4 },
    { id: second, title: 'PostgreSQL', text: 'Fix a timeout.', score: 2 },
    { id: third, title: '测试', text: 'Timeout timeout timeout.', score: 1 },
  ])
  assert.equal((await library(db)).docs.find(doc => doc.id === best)?.approved, true)
  assert.deepEqual(await retrieve(db, 'missing'), [])
  assert.deepEqual(await retrieve(db, ' … '), [])
})

test('empty, oversized and invalid storage text is rejected before writing', async () => {
  const { db } = services
  const before = await library(db)
  await assert.rejects(addPrompt(db, ' '.repeat(3)))
  await assert.rejects(addPrompt(db, '字'.repeat(2001)))
  await assert.rejects(addDoc(db, '字'.repeat(161), 'document'))
  await assert.rejects(addDoc(db, 'title', '字'.repeat(4001)))
  await assert.rejects(addDoc(db, 'title', 'text\0'))
  await assert.rejects(retrieve(db, '字'.repeat(2001)))
  assert.deepEqual(await library(db), before)
})
