import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runLoop, startRun, type Journal } from '../../src/core/runtime.ts'
import { openStore } from '../../src/infra/local-store.ts'
import { toolRunner } from '../../src/core/tools.ts'

const unexpected = (): never => assert.fail('Unexpected call')
const journal: Journal = { save() {}, trace() {} }

test('L1 stops before the third identical call regardless of key order', async () => {
  const state = startRun('repeat', 'test')
  let effects = 0
  const end = await runLoop(state, async () => ({
    name: 'inspect', args: state.steps % 2 ? { a: 1, b: 2 } : { b: 2, a: 1 },
  }), async () => ({ status: 'ok', text: String(++effects) }), journal)
  assert.equal(end.reason, 'repeat')
  assert.equal(effects, 2)
})

test('L2 catches alternating requests when no new evidence arrives', async () => {
  const state = startRun('toggle', 'test')
  const end = await runLoop(state, async () => ({
    name: 'read', args: { file: state.steps % 2 },
  }), async call => ({ status: 'ok', text: 'content ' + call.args.file }), journal)
  assert.equal(end.reason, 'stalled')
  assert.equal(state.turns.length, 5)
})

test('L3 stops even with new facts, while preserving complete call/result pairs', async () => {
  const state = startRun('budget', 'test')
  const end = await runLoop(state, async context => {
    assert.equal(context.turns.length, state.steps - 1)
    assert.ok(context.turns.every(t => t.id && t.call && t.result))
    return { name: 'read', args: { index: state.steps } }
  }, async () => ({ status: 'ok', text: String(state.steps) }), journal)
  assert.equal(end.reason, 'budget')
  assert.equal(state.turns.length, 12)
  assert.equal(state.steps, 12)
})

test('a failed model request still consumes its step', async () => {
  const state = startRun('budget', 'test')
  state.steps = 11
  let saved = structuredClone(state)
  await assert.rejects(runLoop(state, async () => { throw new Error('offline') }, unexpected,
    { ...journal, save(s) { saved = structuredClone(s) } }), /offline/)
  assert.equal((await runLoop(saved, unexpected, unexpected, journal)).reason, 'budget')
})

test('real process exit after an edit leaves a recoverable pending call and no stale lock', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tiny-crash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'file.js')
  writeFileSync(file, 'let x = 1')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { startRun, runLoop } from './src/core/runtime.ts'
    import { workspace } from './src/infra/local-workspace.ts'
    import { openStore } from './src/infra/local-store.ts'
    const root = process.argv[1]
    const state = startRun('private task', 'test')
    state.id = 'crash-test'
    const args = { path: 'file.js', before: '1', after: '2' }
    await runLoop(state, async () => ({ name: 'edit_file', args }), async () => {
      await workspace(root).edit(args, async () => true)
      process.exit(17)
    }, openStore(root, root))
  `, dir], { encoding: 'utf8', timeout: 5000 })
  assert.equal(child.status, 17, child.stderr)
  const store = openStore(dir, dir)
  t.after(() => store.close())
  const recovered = store.load('crash-test')
  assert.equal(recovered.steps, 1)
  assert.equal(recovered.pending?.id, 'crash-test/1')
  assert.equal(readFileSync(file, 'utf8'), 'let x = 2')
  const end = await runLoop(recovered, async ({ turns }) => {
    assert.equal(turns[0].id, 'crash-test/1')
    assert.equal(turns[0].result.status, 'interrupted')
    return { answer: 'inspect before proceeding' }
  }, unexpected, store)
  assert.equal(recovered.steps, 2)
  assert.equal(store.load('crash-test').pending, undefined)
  assert.deepEqual(await runLoop(store.load('crash-test'), unexpected, unexpected, store), end)
  assert.doesNotMatch(JSON.stringify(store.events(recovered.id)), /private task|file\.js|let x/)
})

test('notes and runs are scoped by project, writers are exclusive and forget clears future memory', t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-memory-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = openStore(root, root)
  a.remember('Prefer TS')
  assert.throws(() => openStore(root, root), /locked/)
  a.close()
  const reopened = openStore(root, root)
  t.after(() => reopened.close())
  assert.equal(reopened.memory(), 'Prefer TS')
  const other = openStore(mkdtempSync(join(root, 'second-')), root)
  t.after(() => other.close())
  assert.equal(other.memory(), '')
  reopened.remember('')
  assert.equal(reopened.memory(), '')
})

test('final answer survives interruption between the last checkpoint and trace', async () => {
  const run = { ...startRun('finish', 'offline'), steps: 11 }
  let saved = run
  await assert.rejects(runLoop(run, async () => ({answer:'done'}), unexpected, {
    save(state) { saved = structuredClone(state) },
    trace() { throw new Error('offline') },
  }), /offline/)
  assert.equal(saved.steps, 12)
  assert.deepEqual(await runLoop(saved, unexpected, unexpected, journal), {reason:'done', answer:'done'})
})

test('L2 counts actual file versions even when edits and checks have identical receipts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-loop-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const path = 'sum.js'
  const execute = toolRunner(root, async () => true)
  const run = startRun('verify each edit', 'test')
  const variants = ['a - b', 'a + b', 'Number(a) + b', 'Number(a) + Number(b)']
  writeFileSync(join(root,path), 'function sum(a,b) { return a - b }')
  const end = await runLoop(run, async context => {
    assert.ok(context.turns.every(turn => !('editDigest' in turn.result)))
    if (run.steps === 7) return { answer:'verified' }
    if (run.steps % 2 === 0) return { name:'check_js', args:{ path, expression:'sum(1,2) === 3' } }
    const i = (run.steps - 1) / 2
    return { name:'edit_file', args:{ path, before:variants[i], after:variants[i+1] } }
  }, execute, journal)
  assert.equal(end.reason, 'done')
  assert.equal(run.turns.length, 6)
  assert.equal(new Set(run.turns.map(t => t.result.editDigest).filter(Boolean)).size, 3)
  assert.ok(run.turns.every(t => t.result.status === 'ok'))
  assert.deepEqual(run.turns.filter(t => t.call.name === 'check_js').map(t => t.result.text), ['true','true','true'])
})

test('L2 still stops edits cycling between two previously seen versions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-toggle-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const path = 'count.js'
  writeFileSync(join(root,path), 'let n = 1')
  const run = startRun('toggle', 'test')
  const end = await runLoop(run, async () => {
    const [before,after] = run.steps % 2 ? ['1','2'] : ['2','1']
    return { name:'edit_file', args:{ path, before, after } }
  }, toolRunner(root,async () => true), journal)
  assert.ok(run.turns.every(t => t.result.status === 'ok'))
  assert.equal(end.reason, 'stalled')
  assert.equal(run.turns.length, 5)
})

test('L1 and L2 stop at their configured thresholds independently', async () => {
  const limits = { maxSteps:12, repeatLimit:4, stallLimit:2 }
  const repeated = startRun('repeat','offline')
  const end = await runLoop(repeated,async () => ({name:'read',args:{}}),
    async () => ({status:'ok',text:String(repeated.steps)}),journal,false,limits)
  assert.equal(end.reason,'repeat')
  assert.equal(repeated.turns.length,3)
  const stuck = startRun('stuck','offline')
  const result = await runLoop(stuck,async () => ({name:'read',args:{i:stuck.steps}}),
    async () => ({status:'ok',text:'unchanged'}),journal,false,limits)
  assert.equal(result.reason,'stalled')
  assert.equal(stuck.turns.length,3)
})
