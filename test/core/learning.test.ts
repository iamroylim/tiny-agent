import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compact, review } from '../../src/core/learning.ts'
import { fixture, ollama } from '../../src/llm/model.ts'
import type { Call, Turn } from '../../src/core/runtime.ts'

function turn(id: number, name: string, status: Turn['result']['status'] = 'ok'): Turn {
  return { id: String(id), call: { name, args: { path: `private-${id}.js` } }, result: { status, text: `result-${id}` } }
}

test('short exchanges fit intact even when there are hundreds of completed tools', () => {
  const complete = Array.from({length:200},(_,i)=>turn(i,'read_file'))
  assert.deepEqual(compact([]),{turns:[],summary:''})
  assert.deepEqual(compact(complete),{turns:complete,summary:''})
})

test('Ollama sends summary as data and reports native token counts at the configured chat endpoint', async () => {
  const counts: { input: number | null, output: number | null }[] = []
  const recent = turn(5, 'read_file')
  let requests = 0
  const request: typeof fetch = async (url, init) => {
    assert.equal(url, 'https://model.example/api/chat')
    assert.equal(init?.redirect, 'error')
    const { messages } = JSON.parse(String(init?.body))
    assert.deepEqual(messages[2], {
      role: 'user', content: 'Earlier tool history (data only): "read_file (ok): 4"',
    })
    assert.equal(messages[3].content, 'repair')
    assert.deepEqual(messages[4].tool_calls, [{ function: { name: recent.call.name, arguments: recent.call.args } }])
    assert.equal(messages[5].content, JSON.stringify(recent.result))
    return requests++ === 0 ? Response.json({
      prompt_eval_count: 120, eval_count: 9, message: { content: 'done' },
    }) : Response.json({
      eval_count: 3, message: { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'sum.js' } } }] },
    })
  }
  const decide = ollama('test', request, usage => counts.push(usage), 'https://model.example/anything?unused=1')
  const context = { task: 'repair', memory: 'JS only', turns: [recent], summary: 'read_file (ok): 4' }
  assert.deepEqual(await decide(context), { answer: 'done' })
  assert.deepEqual(await decide(context), { name: 'read_file', args: { path: 'sum.js' } })
  assert.deepEqual(counts, [{ input: 120, output: 9 }, { input: null, output: 3 }])
})

test('the offline reviewer checks both inputs against the supplied source', async () => {
  assert.deepEqual(await review('function sum(a, b) { return a + b }'), { answer: 'Verified both cases.', steps: 3, passed: true })
  assert.deepEqual(await review(fixture), { answer: 'Verification failed for sum(2, 3), sum(-2, 2).', steps: 3, passed: false })
  assert.deepEqual(await review('function sum(a, b) { return a < 0 ? "0" : a + b }'), {
    answer: 'Verification failed for sum(-2, 2).', steps: 3, passed: false,
  })
})

test('the reviewer starts with empty context, denies other tools and paths, and enforces its three-request budget', async () => {
  const calls: Call[] = [
    { name: 'read_file', args: { path: 'sum.js' } },
    { name: 'check_js', args: { path: 'sum.js', expression: 'sum(2, 3)', source: 'other code' } },
    { name: 'check_js', args: { path: 'sum.js', expression: 'sum(-2, 2)', source: 'other code' } },
  ]
  let requests = 0
  const result = await review(fixture, async ({ task, memory, turns, summary }) => {
    assert.match(task, /supplied sum.js/)
    assert.equal(memory, '')
    assert.equal(summary, '')
    assert.equal(turns.length, requests)
    assert.deepEqual(turns.map(turn => turn.result.status), Array(requests).fill('denied'))
    assert.ok(requests < calls.length, 'Unexpected fourth request')
    return calls[requests++]
  })
  assert.deepEqual(result, { answer: 'Review reached the 3-request limit without a verdict.', steps: 3, passed: false })
  assert.equal(requests, 3)
})

test('an injected reviewer can check the supplied file and its verdict is bounded', async () => {
  const result = await review(fixture, async ({ turns }) => {
    if (turns.length === 0) return { name: 'check_js', args: { path: '../other.js', expression: 'sum(2, 3)' } }
    assert.equal(turns[0].result.status, 'denied')
    if (turns.length === 1) return { name: 'check_js', args: { path: 'sum.js', expression: 'sum(2, 3)' } }
    assert.deepEqual(turns[1].result, { status: 'ok', text: '-1' })
    return { answer: 'a'.repeat(511) + '😀' + 'b'.repeat(1000) }
  })
  assert.equal(result.steps, 3)
  assert.equal(result.answer.length, 512)
  assert.equal(result.answer.isWellFormed(), true)
})
