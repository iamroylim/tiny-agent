import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockModel, sampleSumCode } from '../src/llm/model.ts'
import { toolRunner } from '../src/core/tools.ts'
import { createLoopState, runAgentLoop } from '../src/core/runtime.ts'
import { openStore } from '../src/cli/sqlite-store.ts'

for (const approved of [true, false]) {
  test(approved ? 'repair: reproduce, approve, edit and verify' : 'refusal: reproduce and leave the file unchanged', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tiny-eval-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'sum.js')
    writeFileSync(file, sampleSumCode)
    const store = openStore(dir, dir)
    t.after(() => store.close())
    const run = createLoopState('Fix sum.', 'mock')
    let asks = 0
    const execute = toolRunner(dir, async () => { asks++; return approved })
    const end = await runAgentLoop(run, {
      askModel: mockModel,
      executeTool: execute,
      commitCheckpoint: s => store.save(s),
      recordTrace: (id, e) => store.trace(id, e),
    })
    const turns = store.load(run.id).toolHistory
    assert.equal(end.reason, 'done')
    assert.equal(asks, 1)
    assert.deepEqual(turns.map(t => t.call.name), [
      'load_skill', 'read_file', 'check_js', 'edit_file', ...(approved ? ['check_js'] : []),
    ])
    assert.deepEqual(turns[2].result, { status: 'ok', text: '-1' })
    assert.equal(turns[3].result.status, approved ? 'ok' : 'denied')
    assert.equal(readFileSync(file, 'utf8'), approved ? 'function sum(a, b) { return a + b }\n' : sampleSumCode)
    if (approved) assert.deepEqual(turns[4].result, { status: 'ok', text: 'true' })
    assert.deepEqual(store.events(run.id).filter(e => e.type === 'tool').map(e => e.callId), turns.map(t => t.id))
  })
}

test('four different passing checks are four facts, not a stalled loop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tiny-evidence-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'sum.js'), 'function sum(a, b) { return a + b }')
  const store = openStore(dir, dir)
  t.after(() => store.close())
  const run = createLoopState('Check four inputs.', 'mock')
  const end = await runAgentLoop(run, {
    askModel: async ({ toolHistory }) => toolHistory.length === 4
      ? { answer: 'done' }
      : { name: 'check_js', args: { path: 'sum.js', expression: `sum(${toolHistory.length}, 0) === ${toolHistory.length}` } },
    executeTool: toolRunner(dir, async () => false),
    commitCheckpoint: s => store.save(s),
    recordTrace: (id, e) => store.trace(id, e),
  })
  assert.deepEqual(run.toolHistory.map(t => t.result.text), ['true', 'true', 'true', 'true'])
  assert.equal(end.reason, 'done')
})
