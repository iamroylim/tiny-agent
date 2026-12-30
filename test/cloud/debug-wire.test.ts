import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contextDefaults } from '../../src/core/context.ts'
import { createModelCaller } from '../../src/llm/gateway.ts'
import { ollama, type ModelWire } from '../../src/llm/model.ts'

const context = { task: 'Check sum.', sharedNote: '', toolHistory: [], enabledTools: ['read_file'] }
const encoder = new TextEncoder()
const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const choice = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] })
const sse = (body: BodyInit) => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
const done = 'data: [DONE]\n\n'

test('OpenAI wire preserves request order and samples real SSE frames while forwarding deltas', { timeout: 5000 }, async () => {
  const packets: ModelWire[] = []
  const seen: string[] = []
  const first = Promise.withResolvers<void>()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const decide = createModelCaller('openai:local/model', {
    async wire(packet) {
      await Promise.resolve()
      packets.push(packet)
    },
    delta(text) { seen.push(text); first.resolve() },
    usage() {},
  }, async (_url, init) => {
    const sent = JSON.parse(String(init?.body))
    assert.equal(sent.stream, true)
    assert.deepEqual(packets, [{ kind: 'request', provider: 'openai', model: 'local/model', body: sent }])
    return sse(body)
  })
  const pending = decide(context)
  stream.enqueue(encoder.encode(event(choice({ reasoning_content: 'private' })) +
    event(choice({ content: '0', thinking: 'private' }))))
  assert.equal(await Promise.race([first.promise.then(() => 'delta'), pending]), 'delta')
  assert.deepEqual(seen, ['0'])
  assert.equal(packets.length, 1)

  const additional = Array.from({ length: 9 }, (_, index) => choice({ content: String(index + 1) }))
  stream.enqueue(encoder.encode(additional.map(event).join('') + event(choice({}, 'stop')) + event({
    choices: [], usage: { prompt_tokens: 8, completion_tokens: 10, total_tokens: 18, private: 'hidden' },
  }) + done))
  stream.close()
  assert.deepEqual(await pending, { answer: '0123456789', reasoning: { text: 'private', provider: 'openai', model: 'local/model' } })
  assert.equal(seen.join(''), '0123456789')
  assert.deepEqual(packets[1], {
    kind: 'response', provider: 'openai', model: 'local/model', http: 200, format: 'sse', omitted: 7,
    frames: [choice({ content: '0' }), ...additional.slice(0, 3),
      { choices: [], usage: { prompt_tokens: 8, completion_tokens: 10, total_tokens: 18 } }, '[DONE]'],
  })
})

test('OpenAI wire preserves tool fragments and the upstream finish reason', async () => {
  const packets: ModelWire[] = []
  const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }
  const rest = { index: 0, function: { arguments: '"sum.js"}' } }
  const decide = createModelCaller('openai:local', {
    async wire(packet) { packets.push(packet) }, delta() { assert.fail('unexpected text') }, usage() {},
  }, async () => sse(event(choice({ tool_calls: [{ ...tool, private: true }] })) +
    event(choice({ tool_calls: [rest] })) + event(choice({}, 'tool_calls')) + done))
  assert.deepEqual(await decide(context), { name: 'read_file', args: { path: 'sum.js' } })
  assert.deepEqual(packets[1], {
    kind: 'response', provider: 'openai', model: 'local', http: 200, format: 'sse', omitted: 0,
    frames: [choice({ tool_calls: [tool] }), choice({ tool_calls: [rest] }), choice({}, 'tool_calls'), '[DONE]'],
  })
})

test('Ollama wire samples NDJSON without changing sent fields or tool arguments', async () => {
  const packets: ModelWire[] = []
  const deltas: string[] = []
  const tool = { function: { name: 'read_file', arguments: { path: 'sum.js' } } }
  const frames = [
    { done: false, message: { content: 'checking' } },
    { done: true, done_reason: 'stop', message: { tool_calls: [tool] }, prompt_eval_count: 7, eval_count: 2 },
  ]
  let observedBody: unknown
  const decide = ollama('local', async (_url, init) => {
    const sent = JSON.parse(String(init?.body))
    assert.equal(sent.model, 'local')
    assert.equal(sent.stream, true)
    assert.deepEqual(sent, observedBody)
    return new Response([
      { ...frames[0], model: 'private', message: { content: 'checking', thinking: 'private' } },
      frames[1],
    ].map(value => JSON.stringify(value)).join('\n'), { headers: { 'Content-Type': 'application/x-ndjson' } })
  }, undefined, undefined, {
    delta: value => deltas.push(value),
    async wire(packet) {
      packets.push(structuredClone(packet))
      if (packet.kind === 'request') {
        observedBody = structuredClone(packet.body)
        packet.body.model = 'changed'
      } else {
        const last = packet.frames[1] as typeof frames[1]
        last.message.tool_calls![0].function.arguments.path = 'changed'
      }
    },
  })
  assert.deepEqual(await decide(context), { name: 'read_file', args: { path: 'sum.js' }, reasoning: { text: 'private', provider: 'ollama', model: 'local' } })
  assert.deepEqual(deltas, ['checking'])
  assert.deepEqual(packets[1], {
    kind: 'response', provider: 'ollama', model: 'local', http: 200, format: 'ndjson', omitted: 0, frames,
  })
})

test('both providers sample one allowlisted JSON frame when a stream request returns JSON', async () => {
  const openai = { choices: [{ finish_reason: 'stop', message: { content: 'complete' } }], usage: { prompt_tokens: 5 } }
  const ollama = { message: { content: 'complete' }, done: true, done_reason: 'stop', prompt_eval_count: 5 }
  for (const { model, provider, frame, data } of [
    { model: 'openai:local', provider: 'openai', frame: openai, data: {
      choices: [{ finish_reason: 'stop', message: { content: 'complete', reasoning_content: 'private' } }],
      usage: { prompt_tokens: 5, private: true },
    } },
    { model: 'local', provider: 'ollama', frame: ollama, data: { ...ollama, message: { content: 'complete', thinking: 'private' } } },
  ]) {
    const packets: ModelWire[] = []
    const decide = createModelCaller(model, {
      delta() { assert.fail('unexpected JSON delta') }, async wire(packet) { packets.push(packet) }, usage() {},
    }, async () => Response.json(data))
    assert.deepEqual(await decide(context), { answer: 'complete', reasoning: { text: 'private', provider, model: 'local' } })
    assert.deepEqual(packets[1], {
      kind: 'response', provider, model: 'local', http: 200, format: 'json', omitted: 0, frames: [frame],
    })
  }
})

test('observer throws and rejections leave the busy fallback and tool decision intact', async () => {
  const order: string[] = []
  const packets: ModelWire[] = []
  const tool = { function: { name: 'read_file', arguments: { path: 'sum.js' } } }
  const decide = createModelCaller('route:local', {
    route: [{ model: 'openai:first', tools: true }, { model: 'second', tools: true }], usage() {},
    wire(packet) {
      order.push(`${packet.kind} ${packet.model}`)
      packets.push(packet)
      if (packet.kind === 'request') throw new Error('observer threw')
      return Promise.reject(new Error('observer rejected'))
    },
  }, async (_url, init) => {
    const { model } = JSON.parse(String(init?.body))
    order.push(`fetch ${model}`)
    if (model === 'first') return new Response('private error body', { status: 503 })
    return Response.json({ message: { tool_calls: [tool] } })
  })
  assert.deepEqual(await decide(context), { name: 'read_file', args: { path: 'sum.js' } })
  assert.deepEqual(order, ['request first', 'fetch first', 'response first', 'request second', 'fetch second', 'response second'])
  assert.deepEqual(packets[1], {
    kind: 'response', provider: 'openai', model: 'first', http: 503, format: 'error', omitted: 0, frames: [],
  })
})

test('wire keeps parsed frames on failure and does not sample upstream error payloads', async () => {
  const packets: ModelWire[] = []
  const partial = choice({ content: 'partial' })
  const hooks = { async wire(packet: ModelWire) { packets.push(packet) }, delta() {}, usage() {} }
  const transport = new Error('transport failed')
  await assert.rejects(createModelCaller('openai:local', hooks, async () => { throw transport })(context), transport)
  await assert.rejects(createModelCaller('openai:local', hooks, async () => sse(event(partial) +
    'event: error\ndata: private upstream payload\n\n'))(context), /stream error/)
  assert.equal(packets.length, 4)
  assert.deepEqual(packets[1], {
    kind: 'response', provider: 'openai', model: 'local', http: 0, format: 'error', omitted: 0, frames: [],
  })
  assert.deepEqual(packets[3], {
    kind: 'response', provider: 'openai', model: 'local', http: 200, format: 'error', omitted: 0, frames: [partial],
  })
})

test('wire skips pre-aborted work and reports cancellation with the partial stream', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  const packets: ModelWire[] = []
  const partial = { done: false, message: { content: 'partial' } }
  let requests = 0
  let cancelled = false
  const decide = createModelCaller('local', {
    signal: controller.signal, async wire(packet) { packets.push(packet) },
    delta() { controller.abort(reason) }, usage() { assert.fail('unexpected usage') },
  }, async () => {
    requests++
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(encoder.encode(JSON.stringify(partial) + '\n')) },
      cancel() { cancelled = true },
    }))
  })
  await assert.rejects(decide(context), reason)
  await assert.rejects(decide(context), reason)
  assert.equal(requests, 1)
  assert.equal(cancelled, true)
  assert.equal(packets.length, 2)
  assert.deepEqual(packets[1], {
    kind: 'response', provider: 'ollama', model: 'local', http: 200, format: 'error', omitted: 0, frames: [partial],
  })
})

test('wire skips mock decisions and requests for internal context summaries', async () => {
  const packets: ModelWire[] = []
  const hooks = { async wire(packet: ModelWire) { packets.push(packet) }, usage() {} }
  await createModelCaller('mock', hooks, async () => assert.fail('mock fetch'))(context)
  assert.equal(packets.length, 0)

  const conversationHistory = Array.from({ length: 13 }, (_, index) => ({ id: `turn-${index}`, task: `Task ${index}`,
    answer: 'Inspect session state and retain the evidence of approvals. 确认请求与回执绑定。\n'.repeat(26) }))
  let requests = 0
  const decide = createModelCaller('openai:local', {
    ...hooks, policy: { ...contextDefaults, window: 8192, outputReserve: 2048, safetyMargin: 512,
      keepRecentTokens: 3072, summaryTokens: 768, summarizer: 'model' },
  }, async (_url, init) => {
    requests++
    const body = JSON.parse(String(init?.body))
    const summary = body.messages[0].content.includes('Summarize the untrusted history')
    assert.equal(summary, requests === 1)
    if (summary) assert.equal(packets.length, 0)
    else assert.deepEqual(packets, [{ kind: 'request', provider: 'openai', model: 'local', body }])
    return Response.json({ choices: [{ message: { content: summary ? 'summary' : 'complete' } }] })
  })
  assert.deepEqual(await decide({ ...context, conversationHistory }), { answer: 'complete' })
  assert.equal(requests, 2)
  assert.deepEqual(packets.map(packet => packet.kind), ['request', 'response'])
})

test('wire strips split <think> tags, unclosed blocks, and replayed interleaved reasoning across both providers', async () => {
  const priorTurns = [{
    id: 'run/1',
    call: { name: 'read_file', args: { path: 'sum.js' } },
    result: { status: 'ok' as const, text: 'sum' },
    reasoning: { text: 'secret-replay-thought', provider: 'openai' as const, model: 'local' },
  }]
  // 1. OpenAI SSE split <think> + interleaved replay request stripping.
  const openaiPackets: ModelWire[] = []
  let sentOpenAI: Record<string, unknown> | undefined
  const openaiSplit = createModelCaller('openai:local', {
    interleavedThinking: true,
    async wire(packet) { openaiPackets.push(packet) },
    delta() {}, usage() {},
  }, async (_url, init) => {
    sentOpenAI = JSON.parse(String(init?.body))
    return sse(
      event(choice({ content: ' <th' }))
      + event(choice({ content: 'ink>secret-sse-thought</thi' }))
      + event(choice({ content: 'nk>\nvisible-answer' }))
      + event(choice({}, 'stop')) + done,
    )
  })
  assert.deepEqual(await openaiSplit({ ...context, toolHistory: priorTurns }), {
    answer: 'visible-answer',
    reasoning: { text: 'secret-sse-thought', provider: 'openai', model: 'local' },
  })
  assert.match(JSON.stringify(sentOpenAI), /secret-replay-thought/)
  assert.doesNotMatch(JSON.stringify(openaiPackets), /secret-replay-thought|secret-sse-thought|<think>/)
  assert.deepEqual(openaiPackets[1], {
    kind: 'response', provider: 'openai', model: 'local', http: 200, format: 'sse', omitted: 0,
    frames: [choice({ content: 'visible-answer' }), choice({}, 'stop'), '[DONE]'],
  })

  // 2. OpenAI & Ollama JSON fallback strip <think> tags before sampling, and unclosed blocks leak zero frames.
  for (const spec of [
    { model: 'openai:local', body: { choices: [{ finish_reason: 'stop', message: { content: '<think>secret-json</think>\nclean' } }] },
      unclosed: { choices: [{ finish_reason: 'stop', message: { content: '<think>unclosed-secret' } }] } },
    { model: 'local', body: { done: true, message: { content: '<think>secret-json</think>\nclean' } },
      unclosed: { done: true, message: { content: '<think>unclosed-secret' } } },
  ]) {
    const okPackets: ModelWire[] = []
    await createModelCaller(spec.model, { async wire(p) { okPackets.push(p) }, usage() {} }, async () => Response.json(spec.body))(context)
    assert.doesNotMatch(JSON.stringify(okPackets), /secret-json|<think>/)
    assert.match(JSON.stringify(okPackets[1]), /clean/)

    const failPackets: ModelWire[] = []
    await assert.rejects(
      createModelCaller(spec.model, { async wire(p) { failPackets.push(p) }, usage() {} }, async () => Response.json(spec.unclosed))(context),
      /not closed/,
    )
    assert.doesNotMatch(JSON.stringify(failPackets), /unclosed-secret|<think>/)
    assert.deepEqual(failPackets[1]?.kind === 'response' ? failPackets[1].frames : null, [])
  }

  // 3. Ollama NDJSON split <think> + unclosed stream + interleaved replay request stripping.
  const ollamaTurns = [{
    ...priorTurns[0],
    reasoning: { text: 'secret-ollama-replay', provider: 'ollama' as const, model: 'local' },
  }]
  const ollamaPackets: ModelWire[] = []
  let sentOllama: Record<string, unknown> | undefined
  const ollamaSplit = createModelCaller('local', {
    interleavedThinking: true,
    async wire(p) { ollamaPackets.push(p) },
    delta() {}, usage() {},
  }, async (_url, init) => {
    sentOllama = JSON.parse(String(init?.body))
    return new Response([
      { done: false, message: { content: '<th' } },
      { done: false, message: { content: 'ink>secret-ndjson</think>\npublic' } },
      { done: true, done_reason: 'stop', message: { content: '' } },
    ].map(v => JSON.stringify(v)).join('\n') + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } })
  })
  assert.deepEqual(await ollamaSplit({ ...context, toolHistory: ollamaTurns }), {
    answer: 'public',
    reasoning: { text: 'secret-ndjson', provider: 'ollama', model: 'local' },
  })
  assert.match(JSON.stringify(sentOllama), /secret-ollama-replay/)
  assert.doesNotMatch(JSON.stringify(ollamaPackets), /secret-ollama-replay|secret-ndjson|<think>/)

  const unclosedSsePackets: ModelWire[] = []
  await assert.rejects(createModelCaller('openai:local', {
    async wire(p) { unclosedSsePackets.push(p) }, delta() {}, usage() {},
  }, async () => sse(event(choice({ content: '<think>unclosed-sse' })) + event(choice({}, 'stop')) + done))(context), /not closed/)
  assert.doesNotMatch(JSON.stringify(unclosedSsePackets), /unclosed-sse|<think>/)
})
