import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contextDefaults, fitContextToBudget } from '../../src/core/context.ts'
import { createLoopState, runAgentLoop, type ToolExecution } from '../../src/core/runtime.ts'
import { tools } from '../../src/core/tools.ts'
import { createModelCaller, type Usage } from '../../src/llm/gateway.ts'
import { modelReasoningLimit } from '../../src/llm/reasoning.ts'

const ctx = { task: 'Fix sum.', sharedNote: '', toolHistory: [] as ToolExecution[] }
const sseHeaders = { headers: { 'Content-Type': 'text/event-stream' } }
const sseEvent = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const sseDelta = (delta: object, finish_reason: string | null = null) =>
  sseEvent({ choices: [{ index: 0, delta, finish_reason }] })
const sseDone = 'data: [DONE]\n\n'

test('reasoning · OpenAI and Ollama separate native thinking, split leading <think> tags, and guard limits', async () => {
  const seenDelta: string[] = []
  const seenThought: string[] = []
  const usages: Usage[] = []

  // 1. OpenAI SSE: native reasoning_content routes ONLY to thinking(), captures reasoning_tokens, and forwards reasoning_effort.
  let sentBody: Record<string, unknown> | undefined
  const openaiDecide = createModelCaller('openai:deepseek-reasoner', {
    usage: u => usages.push(u),
    delta: c => seenDelta.push(c),
    thinking: c => seenThought.push(c),
    reasoningEffort: 'high',
  }, async (_url, init) => {
    sentBody = JSON.parse(String(init?.body))
    return new Response(
      sseDelta({ reasoning_content: 'step 1 ' })
      + sseDelta({ reasoning_content: 'step 2' })
      + sseDelta({ content: 'Answer mentions <think> literally.' })
      + sseDelta({}, 'stop')
      + sseEvent({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 28 } } })
      + sseDone,
      sseHeaders,
    )
  })
  const d1 = await openaiDecide(ctx)
  assert.equal(sentBody?.reasoning_effort, 'high')
  assert.equal(sentBody?.max_completion_tokens, contextDefaults.outputReserve)
  assert.equal('max_tokens' in (sentBody ?? {}), false)
  assert.deepEqual(d1, {
    answer: 'Answer mentions <think> literally.',
    reasoning: { text: 'step 1 step 2', provider: 'openai', model: 'deepseek-reasoner' },
  })
  assert.deepEqual(seenThought, ['step 1 ', 'step 2'])
  assert.deepEqual(seenDelta, ['Answer mentions <think> literally.'])
  assert.deepEqual(usages, [{ input: 100, output: 40, reasoning: 28 }])

  // o-series candidates use max_completion_tokens even without reasoningEffort; generic compatible models keep max_tokens.
  let o3Body: Record<string, unknown> | undefined
  await createModelCaller('openai:o3', { usage() {} }, async (_url, init) => {
    o3Body = JSON.parse(String(init?.body))
    return Response.json({ choices: [{ message: { content: 'ok' } }] })
  })(ctx)
  assert.equal(o3Body?.max_completion_tokens, contextDefaults.outputReserve)
  assert.equal('max_tokens' in (o3Body ?? {}), false)

  let compatBody: Record<string, unknown> | undefined
  await createModelCaller('openai:local', { usage() {} }, async (_url, init) => {
    compatBody = JSON.parse(String(init?.body))
    return Response.json({ choices: [{ message: { content: 'ok' } }] })
  })(ctx)
  assert.equal(compatBody?.max_tokens, contextDefaults.outputReserve)
  assert.equal('max_completion_tokens' in (compatBody ?? {}), false)

  // 2. Streaming <think>...</think> split mid-tag across chunks separates cleanly without leaking tags into answer.
  seenDelta.length = 0
  seenThought.length = 0
  const splitDecide = createModelCaller('openai:local', {
    usage() {},
    delta: c => seenDelta.push(c),
    thinking: c => seenThought.push(c),
  }, async () => new Response(
    sseDelta({ content: '  <th' })
    + sseDelta({ content: 'ink>check sum.js' })
    + sseDelta({ content: '</thi' })
    + sseDelta({ content: 'nk>\n\nFixed.' })
    + sseDelta({}, 'stop')
    + sseDone,
    sseHeaders,
  ))
  assert.deepEqual(await splitDecide(ctx), {
    answer: 'Fixed.',
    reasoning: { text: 'check sum.js', provider: 'openai', model: 'local' },
  })
  assert.equal(seenThought.join(''), 'check sum.js')
  assert.equal(seenDelta.join(''), 'Fixed.')

  // Separator newlines after </think> strip identically whether arriving in one frame or across frame boundaries.
  const sepOne = createModelCaller('openai:local', { usage() {} }, async () =>
    Response.json({ choices: [{ message: { content: '<think>plan</think>\r\n\nanswer' } }] }))
  const sepSplit = createModelCaller('openai:local', { usage() {}, delta() {} }, async () => new Response(
    sseDelta({ content: '<think>plan</think>' })
    + sseDelta({ content: '\r' })
    + sseDelta({ content: '\n\nanswer' })
    + sseDelta({}, 'stop') + sseDone,
    sseHeaders,
  ))
  assert.deepEqual(await sepOne(ctx), await sepSplit(ctx))
  assert.equal((await sepSplit(ctx) as { answer: string }).answer, 'answer')

  // 3. Literal <think> in prose or thinkTagMode:'off' is never stripped.
  const proseDecide = createModelCaller('openai:local', { usage() {}, thinkTagMode: 'auto' }, async () =>
    Response.json({ choices: [{ message: { content: 'Explain <think> tag usage.' } }] }))
  assert.deepEqual(await proseDecide(ctx), { answer: 'Explain <think> tag usage.' })

  const offDecide = createModelCaller('openai:local', { usage() {}, thinkTagMode: 'off' }, async () =>
    Response.json({ choices: [{ message: { content: '<think>keep literal</think> ok' } }] }))
  assert.deepEqual(await offDecide(ctx), { answer: '<think>keep literal</think> ok' })

  // Leading whitespace past the 64-char cap preserves <think> identically whether sent in one chunk or split.
  const padded = ' '.repeat(65) + '<think>literal</think> ok'
  const paddedOne = createModelCaller('openai:local', { usage() {} }, async () =>
    Response.json({ choices: [{ message: { content: padded } }] }))
  assert.deepEqual(await paddedOne(ctx), { answer: padded })
  const paddedSplit = createModelCaller('openai:local', { usage() {}, delta() {} }, async () => new Response(
    sseDelta({ content: ' '.repeat(65) }) + sseDelta({ content: '<think>literal</think> ok' }) + sseDelta({}, 'stop') + sseDone,
    sseHeaders,
  ))
  assert.deepEqual(await paddedSplit(ctx), { answer: padded })

  // 4. Unclosed <think> block fails closed as incomplete.
  const unclosedDecide = createModelCaller('openai:local', { usage() {} }, async () =>
    Response.json({ choices: [{ message: { content: '<think>cut off mid thought' } }] }))
  await assert.rejects(unclosedDecide(ctx), /not closed/)

  // 256 KiB tagged reasoning + short answer passes JSON fallback; >256 KiB UTF-8 native thought fails.
  const maxTagThought = 'a'.repeat(modelReasoningLimit)
  const fullTagJson = createModelCaller('openai:local', { usage() {} }, async () =>
    Response.json({ choices: [{ message: { content: `<think>${maxTagThought}</think>\nok` } }] }))
  assert.deepEqual(await fullTagJson(ctx), {
    answer: 'ok',
    reasoning: { text: maxTagThought, provider: 'openai', model: 'local' },
  })
  const utf8NativeOver = '思'.repeat(90_000) // 90,000 UTF-16 code units = 270,000 UTF-8 bytes > 262,144
  const overOpenAIJson = createModelCaller('openai:local', { usage() {} }, async () =>
    Response.json({ choices: [{ message: { content: 'ok', reasoning_content: utf8NativeOver } }] }))
  await assert.rejects(overOpenAIJson(ctx), /reasoning too large/)
  const overOllamaJson = createModelCaller('qwen3:8b', { usage() {} }, async () =>
    Response.json({ message: { content: 'ok', thinking: utf8NativeOver }, done: true }))
  await assert.rejects(overOllamaJson(ctx), /reasoning too large/)

  // 5. Ollama native thinking + think option + oversized reasoning guard.
  let ollamaBody: Record<string, unknown> | undefined
  const ollamaThought: string[] = []
  const ollamaDelta: string[] = []
  const ollamaDecide = createModelCaller('qwen3:8b', {
    usage() {},
    delta: c => ollamaDelta.push(c),
    thinking: c => ollamaThought.push(c),
    think: true,
  }, async (_url, init) => {
    ollamaBody = JSON.parse(String(init?.body))
    return new Response([
      JSON.stringify({ done: false, message: { thinking: 'plan A' } }),
      JSON.stringify({ done: false, message: { content: 'Done.' } }),
      JSON.stringify({ done: true, prompt_eval_count: 10, eval_count: 5 }),
    ].join('\n') + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } })
  })
  assert.deepEqual(await ollamaDecide(ctx), {
    answer: 'Done.',
    reasoning: { text: 'plan A', provider: 'ollama', model: 'qwen3:8b' },
  })
  assert.equal(ollamaBody?.think, true)
  assert.deepEqual(ollamaThought, ['plan A'])
  assert.deepEqual(ollamaDelta, ['Done.'])

  const hugeDecide = createModelCaller('openai:local', { usage() {}, delta() {} }, async () => new Response(
    sseDelta({ reasoning_content: 'x'.repeat(modelReasoningLimit) })
    + sseDelta({ reasoning_content: 'y' })
    + sseDelta({ content: 'ok' })
    + sseDelta({}, 'stop') + sseDone,
    sseHeaders,
  ))
  await assert.rejects(hugeDecide(ctx), /reasoning too large/)

  // Exact 256 KiB UTF-8 reasoning with a surrogate pair split across two frames must not overcount by +2 bytes.
  const baseEmojis = '😀'.repeat(modelReasoningLimit / 4 - 1) // 262,140 UTF-8 bytes
  const splitPairOpenAI = createModelCaller('openai:local', { usage() {}, delta() {} }, async () => new Response(
    sseDelta({ reasoning_content: baseEmojis + '\uD83D' })
    + sseDelta({ reasoning_content: '\uDE00' })
    + sseDelta({ content: 'ok' })
    + sseDelta({}, 'stop') + sseDone,
    sseHeaders,
  ))
  const pairRes = await splitPairOpenAI(ctx)
  assert.equal('answer' in pairRes && pairRes.answer, 'ok')
  assert.equal(Buffer.byteLength(pairRes.reasoning?.text ?? '', 'utf8'), modelReasoningLimit)
  const splitPairOllama = createModelCaller('qwen3:8b', { usage() {}, delta() {} }, async () => new Response([
    JSON.stringify({ done: false, message: { thinking: baseEmojis + '\uD83D' } }),
    JSON.stringify({ done: false, message: { thinking: '\uDE00' } }),
    JSON.stringify({ done: false, message: { content: 'ok' } }),
    JSON.stringify({ done: true }),
  ].join('\n') + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } }))
  const ollamaPairRes = await splitPairOllama(ctx)
  assert.equal(Buffer.byteLength(ollamaPairRes.reasoning?.text ?? '', 'utf8'), modelReasoningLimit)
})

test('reasoning · runAgentLoop persists ReasoningBlock in snapshot while keeping ToolCall, signature, and progress isolated', async () => {
  const run = createLoopState('Fix sum.', 'openai:deepseek-reasoner')
  const executedCalls: unknown[] = []
  let step = 0
  const end = await runAgentLoop(run, {
    askModel: async () => {
      step++
      if (step === 1) {
        return {
          name: 'read_file',
          args: { path: 'sum.js' },
          reasoning: { text: 'Need to read sum.js first.', provider: 'openai', model: 'deepseek-reasoner' },
        }
      }
      return {
        answer: 'Verified.',
        reasoning: { text: 'Sum looks fine.', provider: 'openai', model: 'deepseek-reasoner' },
      }
    },
    executeTool: async call => {
      executedCalls.push(call)
      return { status: 'ok', text: 'function sum(a,b){return a+b}' }
    },
    commitCheckpoint() {},
    recordTrace() {},
  })

  assert.deepEqual(executedCalls, [{ name: 'read_file', args: { path: 'sum.js' } }])
  assert.equal(run.toolHistory[0].reasoning?.text, 'Need to read sum.js first.')
  assert.equal(end.answer, 'Verified.')
  assert.equal(end.reasoning?.text, 'Sum looks fine.')
})

test('reasoning · context strips across user turns/models, replays same-model when enabled, and prunes reasoning before tool results', () => {
  const small = { ...contextDefaults, window: 4096, outputReserve: 1024, safetyMargin: 256, keepRecentTokens: 1500, summaryTokens: 512 }
  const toolHistory: ToolExecution[] = [
    {
      id: 'run/1',
      call: { name: 'read_file', args: { path: 'a.js' } },
      result: { status: 'ok', text: 'export const a = 1\n'.repeat(20) },
      reasoning: { text: 'long thought '.repeat(1200), provider: 'openai', model: 'deepseek-reasoner', signature: 'sig-1' },
    },
    {
      id: 'run/2',
      call: { name: 'read_file', args: { path: 'b.js' } },
      result: { status: 'ok', text: 'export const b = 2' },
      reasoning: { text: 'short thought', provider: 'openai', model: 'deepseek-reasoner' },
    },
  ]

  // 1. Default (interleavedThinking disabled): never emits reasoning_content.
  const off = fitContextToBudget({ task: 'Check', sharedNote: '', toolHistory }, tools, 'openai', contextDefaults)
  const assistantOff = off.messages.filter(m => m.role === 'assistant')
  assert.equal(assistantOff.every(m => !('reasoning_content' in m)), true)

  // 2. Interleaved enabled + matching (provider, model): replays reasoning_content within the turn.
  const on = fitContextToBudget({ task: 'Check', sharedNote: '', toolHistory }, tools, 'openai', contextDefaults,
    { enabled: true, model: 'deepseek-reasoner' })
  const assistantOn = on.messages.filter(m => m.role === 'assistant') as Record<string, unknown>[]
  assert.equal(assistantOn[0].reasoning_content, toolHistory[0].reasoning!.text)
  assert.equal(assistantOn[1].reasoning_content, 'short thought')

  // 3. Cross-model or cross-provider fallback: foreign reasoning is automatically stripped.
  const fallbackModel = fitContextToBudget({ task: 'Check', sharedNote: '', toolHistory }, tools, 'openai', contextDefaults,
    { enabled: true, model: 'gpt-4.1-mini' })
  assert.equal(fallbackModel.messages.filter(m => m.role === 'assistant').every(m => !('reasoning_content' in m)), true)

  const fallbackProvider = fitContextToBudget({ task: 'Check', sharedNote: '', toolHistory }, tools, 'ollama', contextDefaults,
    { enabled: true, model: 'deepseek-reasoner' })
  assert.equal(fallbackProvider.messages.filter(m => m.role === 'assistant').every(m => !('thinking' in m)), true)

  // 4. Budget pressure sacrifices older turn reasoning BEFORE pruning tool outputs.
  const tight = fitContextToBudget({ task: 'Check', sharedNote: '', toolHistory }, tools, 'openai', small,
    { enabled: true, model: 'deepseek-reasoner' })
  assert.equal(tight.report.reasoningPruned, 1)
  assert.equal(tight.report.pruned, 0)
  const tightAssistants = tight.messages.filter(m => m.role === 'assistant') as Record<string, unknown>[]
  assert.equal('reasoning_content' in tightAssistants[0], false)
  assert.equal(tightAssistants[1].reasoning_content, 'short thought')
  assert.equal(tight.context.toolHistory[0].result.text, toolHistory[0].result.text)
})
