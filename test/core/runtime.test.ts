import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoopState, runAgentLoop, type LoopHooks } from '../../src/core/runtime.ts'
import { openStore } from '../../src/cli/sqlite-store.ts'
import { toolRunner } from '../../src/core/tools.ts'

const unexpected = (): never => assert.fail('Unexpected call')
const noopJournal: Pick<LoopHooks, 'commitCheckpoint' | 'recordTrace'> = { commitCheckpoint() {}, recordTrace() {} }

test('L1 stops before the third identical call regardless of key order', async () => {
  const state = createLoopState('repeat', 'test')
  let effects = 0
  const end = await runAgentLoop(state, {
    ...noopJournal,
    askModel: async () => ({
      name: 'inspect', args: state.stepsUsed % 2 ? { a: 1, b: 2 } : { b: 2, a: 1 },
    }),
    executeTool: async () => ({ status: 'ok', text: String(++effects) }),
  })
  assert.equal(end.reason, 'repeat')
  assert.equal(effects, 2)
})

test('L2 catches alternating requests when no new evidence arrives', async () => {
  const state = createLoopState('toggle', 'test')
  const end = await runAgentLoop(state, {
    ...noopJournal,
    askModel: async () => ({
      name: 'read', args: { file: state.stepsUsed % 2 },
    }),
    executeTool: async call => ({ status: 'ok', text: 'content ' + call.args.file }),
  })
  assert.equal(end.reason, 'stalled')
  assert.equal(state.toolHistory.length, 5)
})

test('L3 stops even with new facts, while preserving complete call/result pairs', async () => {
  const state = createLoopState('budget', 'test')
  const end = await runAgentLoop(state, {
    ...noopJournal,
    askModel: async context => {
      assert.equal(context.toolHistory.length, state.stepsUsed - 1)
      assert.ok(context.toolHistory.every(t => t.id && t.call && t.result))
      return { name: 'read', args: { index: state.stepsUsed } }
    },
    executeTool: async () => ({ status: 'ok', text: String(state.stepsUsed) }),
  })
  assert.equal(end.reason, 'budget')
  assert.equal(state.toolHistory.length, 12)
  assert.equal(state.stepsUsed, 12)
})

test('a failed model request still consumes its step', async () => {
  const state = createLoopState('budget', 'test')
  state.stepsUsed = 11
  let saved = structuredClone(state)
  await assert.rejects(runAgentLoop(state, {
    ...noopJournal,
    askModel: async () => { throw new Error('offline') },
    executeTool: unexpected,
    commitCheckpoint(s) { saved = structuredClone(s) },
  }), /offline/)
  assert.equal((await runAgentLoop(saved, { ...noopJournal, askModel: unexpected, executeTool: unexpected })).reason, 'budget')
})

test('real process exit after an edit leaves a recoverable pending call and no stale lock', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tiny-crash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'file.js')
  writeFileSync(file, 'let x = 1')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createLoopState, runAgentLoop } from './src/core/runtime.ts'
    import { workspace } from './src/cli/workspace.ts'
    import { openStore } from './src/cli/sqlite-store.ts'
    const root = process.argv[1]
    const state = createLoopState('private task', 'test')
    state.id = 'crash-test'
    const args = { path: 'file.js', before: '1', after: '2' }
    const store = openStore(root, root)
    await runAgentLoop(state, {
      askModel: async () => ({ name: 'edit_file', args }),
      executeTool: async () => {
        await workspace(root).edit(args, async () => true)
        process.exit(17)
      },
      commitCheckpoint: s => store.save(s),
      recordTrace: (id, e) => store.trace(id, e),
    })
  `, dir], { encoding: 'utf8', timeout: 5000 })
  assert.equal(child.status, 17, child.stderr)
  const store = openStore(dir, dir)
  t.after(() => store.close())
  const storeJournal = { commitCheckpoint: (s: typeof recovered) => store.save(s), recordTrace: (id: string, e: Parameters<typeof store.trace>[1]) => store.trace(id, e) }
  const recovered = store.load('crash-test')
  assert.equal(recovered.stepsUsed, 1)
  assert.equal(recovered.pendingToolCall?.id, 'crash-test/1')
  assert.equal(readFileSync(file, 'utf8'), 'let x = 2')
  const end = await runAgentLoop(recovered, {
    ...storeJournal,
    askModel: async ({ toolHistory }) => {
      assert.equal(toolHistory[0].id, 'crash-test/1')
      assert.equal(toolHistory[0].result.status, 'interrupted')
      return { answer: 'inspect before proceeding' }
    },
    executeTool: unexpected,
  })
  assert.equal(recovered.stepsUsed, 2)
  assert.equal(store.load('crash-test').pendingToolCall, undefined)
  assert.deepEqual(await runAgentLoop(store.load('crash-test'), { ...storeJournal, askModel: unexpected, executeTool: unexpected }), end)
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
  const run = { ...createLoopState('finish', 'mock'), stepsUsed: 11 }
  let saved = run
  await assert.rejects(runAgentLoop(run, {
    askModel: async () => ({ answer: 'done' }),
    executeTool: unexpected,
    commitCheckpoint(state) { saved = structuredClone(state) },
    recordTrace() { throw new Error('offline') },
  }), /offline/)
  assert.equal(saved.stepsUsed, 12)
  assert.deepEqual(await runAgentLoop(saved, { ...noopJournal, askModel: unexpected, executeTool: unexpected }), { reason: 'done', answer: 'done' })
})

test('L2 counts actual file versions even when edits and checks have identical receipts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-loop-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = 'sum.js'
  const execute = toolRunner(root, async () => true)
  const run = createLoopState('verify each edit', 'test')
  const variants = ['a - b', 'a + b', 'Number(a) + b', 'Number(a) + Number(b)']
  writeFileSync(join(root, path), 'function sum(a,b) { return a - b }')
  const end = await runAgentLoop(run, {
    ...noopJournal,
    askModel: async context => {
      assert.ok(context.toolHistory.every(turn => !('editDigest' in turn.result)))
      if (run.stepsUsed === 7) return { answer: 'verified' }
      if (run.stepsUsed % 2 === 0) return { name: 'check_js', args: { path, expression: 'sum(1,2) === 3' } }
      const i = (run.stepsUsed - 1) / 2
      return { name: 'edit_file', args: { path, before: variants[i], after: variants[i + 1] } }
    },
    executeTool: execute,
  })
  assert.equal(end.reason, 'done')
  assert.equal(run.toolHistory.length, 6)
  assert.equal(new Set(run.toolHistory.map(t => t.result.editDigest).filter(Boolean)).size, 3)
  assert.ok(run.toolHistory.every(t => t.result.status === 'ok'))
  assert.deepEqual(run.toolHistory.filter(t => t.call.name === 'check_js').map(t => t.result.text), ['true', 'true', 'true'])
})

test('L2 still stops edits cycling between two previously seen versions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tiny-toggle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = 'count.js'
  writeFileSync(join(root, path), 'let n = 1')
  const run = createLoopState('toggle', 'test')
  const end = await runAgentLoop(run, {
    ...noopJournal,
    askModel: async () => {
      const [before, after] = run.stepsUsed % 2 ? ['1', '2'] : ['2', '1']
      return { name: 'edit_file', args: { path, before, after } }
    },
    executeTool: toolRunner(root, async () => true),
  })
  assert.ok(run.toolHistory.every(t => t.result.status === 'ok'))
  assert.equal(end.reason, 'stalled')
  assert.equal(run.toolHistory.length, 5)
})

test('L1 and L2 stop at their configured thresholds independently', async () => {
  const limits = { maxSteps: 12, repeatLimit: 4, stallLimit: 2 }
  const repeated = createLoopState('repeat', 'mock')
  const end = await runAgentLoop(repeated, {
    ...noopJournal,
    askModel: async () => ({ name: 'read', args: {} }),
    executeTool: async () => ({ status: 'ok', text: String(repeated.stepsUsed) }),
  }, { limits })
  assert.equal(end.reason, 'repeat')
  assert.equal(repeated.toolHistory.length, 3)
  const stuck = createLoopState('stuck', 'mock')
  const result = await runAgentLoop(stuck, {
    ...noopJournal,
    askModel: async () => ({ name: 'read', args: { i: stuck.stepsUsed } }),
    executeTool: async () => ({ status: 'ok', text: 'unchanged' }),
  }, { limits })
  assert.equal(result.reason, 'stalled')
  assert.equal(stuck.toolHistory.length, 3)
})

test('L2 tracks write_file editDigest and distinct search_files queries while still catching cycles', async () => {
  const writing = createLoopState('write four revisions', 'test')
  const writeEnd = await runAgentLoop(writing, {
    ...noopJournal,
    askModel: async () => writing.stepsUsed === 5
      ? { answer: 'written' }
      : { name: 'write_file', args: { path: 'notes.md', content: 'rev ' + writing.stepsUsed } },
    executeTool: async call => ({
      status: 'ok',
      text: 'Updated notes.md.',
      editDigest: 'digest-' + String(call.args.content),
    }),
  })
  assert.equal(writeEnd.reason, 'done')
  assert.equal(writing.toolHistory.length, 4)

  const cycling = createLoopState('cycle write_file', 'test')
  const cycleEnd = await runAgentLoop(cycling, {
    ...noopJournal,
    askModel: async () => ({
      name: 'write_file', args: { path: 'notes.md', content: cycling.stepsUsed % 2 ? 'A' : 'B' },
    }),
    executeTool: async call => ({
      status: 'ok',
      text: 'Updated notes.md.',
      editDigest: 'digest-' + String(call.args.content),
    }),
  })
  assert.equal(cycleEnd.reason, 'stalled')
  assert.equal(cycling.toolHistory.length, 5)

  const searching = createLoopState('search four terms', 'test')
  const searchEnd = await runAgentLoop(searching, {
    ...noopJournal,
    askModel: async () => searching.stepsUsed === 5
      ? { answer: 'searched' }
      : { name: 'search_files', args: { query: 'term-' + searching.stepsUsed } },
    executeTool: async () => ({ status: 'ok', text: 'No matches.' }),
  })
  assert.equal(searchEnd.reason, 'done')
  assert.equal(searching.toolHistory.length, 4)

  const searchLoop = createLoopState('toggle searches', 'test')
  const searchLoopEnd = await runAgentLoop(searchLoop, {
    ...noopJournal,
    askModel: async () => ({
      name: 'search_files', args: { query: searchLoop.stepsUsed % 2 ? 'alpha' : 'beta' },
    }),
    executeTool: async () => ({ status: 'ok', text: 'No matches.' }),
  })
  assert.equal(searchLoopEnd.reason, 'stalled')
  assert.equal(searchLoop.toolHistory.length, 5)

  // Repeated run_project_check calls with changing timing strings on an unchanged workspace must stall.
  const checkLoop = createLoopState('repeat project check', 'test')
  const checkLoopEnd = await runAgentLoop(checkLoop, {
    ...noopJournal,
    askModel: async () => ({
      name: 'run_project_check', args: { kind: 'test' },
    }),
    executeTool: async () => ({
      status: 'ok',
      text: JSON.stringify({
        kind: 'test',
        passed: true,
        exitCode: 0,
        targets: ['test/math.test.ts'],
        ms: 100 + checkLoop.stepsUsed * 17,
        stdout: `✔ add (0.${checkLoop.stepsUsed}12ms)\nℹ tests 1\nℹ pass 1\nℹ duration_ms ${40 + checkLoop.stepsUsed}.5`,
        stderr: '',
      }),
    }),
  }, { limits: { maxSteps: 12, repeatLimit: 10, stallLimit: 3 } })
  assert.equal(checkLoopEnd.reason, 'stalled')
  assert.equal(checkLoop.toolHistory.length, 4)
})
