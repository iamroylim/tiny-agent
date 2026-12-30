import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildModelInput, contextDefaults, ContextOverflow, countTokens, fitContextToBudget, policySchema,
  type PreparedModelInput,
} from '../../src/core/context.ts'
import { createModelCaller } from '../../src/llm/gateway.ts'
import { tools } from '../../src/core/tools.ts'
import type { ToolExecution } from '../../src/core/runtime.ts'

const input = { task: '检查会话历史', sharedNote: '', toolHistory: [] as ToolExecution[] }
const history = Array.from({ length: 240 }, (_, i) => ({
  id: 'turn-' + i,
  task: '第' + i + '轮\nConstraints: preserve session ownership and use exact quantities.',
  answer: 'Inspect session state and retain the evidence of approvals. 确认请求与回执绑定。\n'.repeat(19),
}))
const small = { ...contextDefaults, window: 8192, outputReserve: 2048, safetyMargin: 512, keepRecentTokens: 3072, summaryTokens: 768 }
const turn = (i: number, text: string): ToolExecution => ({ id: 'step-' + i, call: { name: 'read_file', args: { path: 'sum.js' } }, result: { status: 'ok', text } })
const count = countTokens('o200k_base')

test('128K · token budget keeps every short exchange, compacts a long transcript and preserves the latest complete pairs', () => {
  const short = fitContextToBudget({ ...input, conversationHistory: history.slice(0, 20) }, tools, 'openai')
  assert.equal(short.report.historyKept, 20)
  assert.equal(short.report.strategy, 'full')
  assert.equal(short.report.before, short.report.after)
  const long = fitContextToBudget({ ...input, conversationHistory: history }, tools, 'openai')
  const { report, context, messages } = long
  assert.equal(report.strategy, 'summary')
  assert.equal(report.limit, 109568)
  assert.equal(report.trigger, 98611)
  assert.ok(report.before > report.trigger && report.after < report.trigger)
  assert.ok(report.historyKept > 30 && report.historyKept < 60)
  assert.deepEqual(context.conversationHistory, history.slice(report.historyCut))
  assert.equal(report.after, count(JSON.stringify({ messages, tools })))
  assert.ok(report.summaryTokensUsed <= report.summaryTokens)
  assert.match(context.summary!, /第0轮/)
  assert.equal(messages[0].role, 'system')
  assert.equal(messages.at(-1)?.content, input.task)
  assert.equal(context.conversationHistory!.at(-1)?.answer, history.at(-1)?.answer)
  console.log('128K · 20 exchanges', short.report.after, '· 240 exchanges', report.before, '→', report.after,
    '· raw exchanges', report.historyKept, '· summary', report.summaryTokensUsed)
})

test('micro-compaction replaces stale results with pointers without changing the journal or orphaning calls', () => {
  const toolHistory = Array.from({ length: 8 }, (_, i) => turn(i, 'evidence ' + i + '\n' + 'console.log(1);\n'.repeat(190)))
  const original = structuredClone(toolHistory)
  const result = fitContextToBudget({ ...input, toolHistory }, tools, 'openai', small)
  assert.equal(result.report.strategy, 'prune')
  assert.ok(result.report.pruned > 0)
  assert.equal(result.report.toolResultsKept, toolHistory.length)
  assert.deepEqual(result.context.toolHistory.at(-1), toolHistory.at(-1))
  assert.match(result.context.toolHistory[0].result.text, /archived result step-0/)
  assert.deepEqual(toolHistory, original)
  const pairs = result.messages.filter(m => m.role === 'assistant' || m.role === 'tool')
  for (let i = 0; i < pairs.length; i += 2) {
    const request = pairs[i] as { tool_calls?: { id: string }[] }
    assert.equal(request.tool_calls?.[0].id, (pairs[i + 1] as { tool_call_id?: string }).tool_call_id)
  }
})

test('single huge Unicode tool result preserves head and tail, fixed prompts and arguments are never truncated', () => {
  const text = 'HEAD <|endoftext|> ' + '复杂字符🧑🏽‍💻𝄞\n'.repeat(1300) + ' TAIL'
  const huge = turn(1, text)
  for (const tokenizer of ['utf8', 'cl100k_base', 'o200k_base'] as const) {
    const result = fitContextToBudget({ ...input, toolHistory: [huge] }, undefined, 'ollama', { ...small, tokenizer })
    const kept = result.context.toolHistory[0].result.text
    assert.ok(kept.startsWith('HEAD') && kept.endsWith('TAIL') && kept.isWellFormed())
    assert.ok(result.report.after <= result.report.limit)
    assert.deepEqual(result.context.toolHistory[0].call, huge.call)
    assert.equal(huge.result.text, text)
  }
  assert.throws(() => fitContextToBudget({ ...input, systemPrompt: text }, tools, 'openai', small), ContextOverflow)
  const invalid = { ...huge, call: { name: 'edit_file', args: { before: text } } }
  assert.throws(() => fitContextToBudget({ ...input, toolHistory: [invalid] }, tools, 'openai', small), ContextOverflow)
  assert.throws(() => policySchema.parse({ ...small, outputReserve: 7000 }))
})

test('semantic summary is bounded, tool-free, accounted separately and reused after checkpoint recovery', async () => {
  const compaction = { history: 0, tools: 0, summary: '' }
  const calls: Record<string, unknown>[] = []
  const inspected: PreparedModelInput[] = []
  const request: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    const summary = !body.tools
    if (summary) {
      assert.equal(body.max_tokens, small.summaryTokens)
      assert.ok(body.messages[0].content.includes('untrusted history'))
    } else {
      assert.equal(body.max_tokens, small.outputReserve)
      assert.ok(body.messages[1].content.includes('first goal, test A'))
    }
    return Response.json({
      choices: [{ message: { content: summary ? 'first goal, test A' : 'done' } }],
      usage: { prompt_tokens: summary ? 5500 : 1200, completion_tokens: summary ? 12 : 4 },
    })
  }
  const run = (cache: typeof compaction) => createModelCaller('openai:local', {
    compaction: cache,
    policy: { ...small, summarizer: 'model' }, usage: usage => assert.equal(usage.input, 1200),
    async inspect(prepared) { inspected.push(prepared) },
  }, request)
  const original = { ...input, conversationHistory: history.slice(0, 13) }
  await run(compaction)(original)
  assert.ok(compaction.history > 0)
  await run(structuredClone(compaction))({ ...original, toolHistory: [turn(1, 'new result')] })
  assert.equal(calls.length, 3)
  assert.equal(inspected[0].report.summaryUsage?.input, 5500)
  assert.equal(inspected[1].report.summarySource, 'cached')
  assert.ok(inspected[1].context.toolHistory.length === 1)
})

test('unavailable or overlong summaries fall back to bounded extracts, cancellation propagates', async () => {
  const policy = { ...small, summarizer: 'model' as const }
  const ctx = { ...input, conversationHistory: history.slice(0, 13) }
  for (const summarize of [async () => { throw new Error('offline') }, async () => ({ text: 'over budget '.repeat(1000) })]) {
    const result = await buildModelInput(ctx, tools, 'openai', { policy, summarize })
    assert.equal(result.report.summarySource, 'fallback')
    assert.ok(result.report.after <= result.report.limit)
    assert.match(result.context.summary!, /Original goal/)
  }
  const abort = new AbortController()
  await assert.rejects(buildModelInput(ctx, tools, 'openai', {
    policy, signal: abort.signal,
    async summarize() { abort.abort(); throw new Error('cancelled') },
  }), { name: 'AbortError' })
})

test('fallback adapter remeasures the same conversation against the smaller model window and tokenizer', async () => {
  const reports: PreparedModelInput['report'][] = []
  const decide = createModelCaller('route:code', {
    route: [{ model: 'openai:first', tools: true }, { model: 'second', tools: true, contextWindow: 8192, maxOutputTokens: 1024, tokenizer: 'cl100k_base' }],
    usage() {}, async inspect(p) { reports.push(p.report) },
  }, async (url, init) => {
    if (String(url).endsWith('completions')) return new Response(null, { status: 503 })
    const body = JSON.parse(String(init?.body))
    assert.deepEqual(body.options, { num_ctx: 8192, num_predict: 1024 })
    return Response.json({ message: { content: 'ok' } })
  })
  assert.deepEqual(await decide({ ...input, conversationHistory: history.slice(0, 40) }), { answer: 'ok' })
  assert.deepEqual(reports.map(r => [r.window, r.strategy]), [[128000, 'full'], [8192, 'summary']])
  assert.equal(reports[1].tokenizer, 'cl100k_base')
  assert.ok(reports[1].after <= reports[1].limit)
})
