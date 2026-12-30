import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelCaller } from '../../src/llm/gateway.ts'
import { readOpenAIStream } from '../../src/llm/openai-stream.ts'

const context = { task: 'Fix sum.', sharedNote: '', toolHistory: [] }
const bytes = new TextEncoder()
const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const chunk = (delta: object, finish_reason: string | null = null) => event({ choices: [{ index: 0, delta, finish_reason }] })
const done = 'data: [DONE]\n\n'
const stop = chunk({}, 'stop')
const finishTool = chunk({}, 'tool_calls')
const contentType = 'text/event-stream; charset=utf-8'
const sse = (body: BodyInit) => new Response(body, { headers: { 'Content-Type': contentType } })

test('OpenAI streams multiline SSE and split UTF-8 before completion, then reports final usage', { timeout: 5000 }, async () => {
  const first = Promise.withResolvers<string>()
  const seen: string[] = []
  const usage: unknown[] = []
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  let requests = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) { stream = controller },
    cancel() { cancelled = true },
  })
  const decide = createModelCaller('openai:local', {
    usage: value => usage.push(value),
    delta(value) { seen.push(value); first.resolve(value) },
  }, async (_url, init) => {
    requests++
    const payload = JSON.parse(String(init?.body))
    assert.equal(payload.stream, true)
    assert.deepEqual(payload.stream_options, { include_usage: true })
    assert.match(new Headers(init?.headers).get('accept') ?? '', /text\/event-stream/)
    return sse(body)
  })
  const pending = decide(context)
  const initial = bytes.encode(': keep-alive\r\ndata: {"choices": [\r\ndata: {"index":0,"delta":{"content":"读","reasoning_content":"private"}}]}\r\n\r')
  const split = initial.indexOf(bytes.encode('读')[0]) + 1
  stream.enqueue(initial.slice(0, split))
  stream.enqueue(initial.slice(split))
  assert.equal(await Promise.race([first.promise, pending]), '读')
  assert.deepEqual(usage, [])

  stream.enqueue(bytes.encode('\n' + chunk({ content: '文件', thinking: 'private' }) + stop +
    event({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } }) + done))
  assert.deepEqual(await pending, { answer: '读文件', reasoning: { text: 'private', provider: 'openai', model: 'local' } })
  assert.deepEqual(seen, ['读', '文件'])
  assert.deepEqual(usage, [{ input: 9, output: 3 }])
  assert.equal(requests, 1)
  assert.equal(cancelled, true)
})

test('OpenAI assembles tool fragments without exposing reasoning or arguments', async () => {
  const first = chunk({ reasoning_content: 'private', tool_calls: [{ index: 0, id: 'call_', type: 'function',
    function: { name: 'read_', arguments: '{"path":"' } }] })
  const next = chunk({ tool_calls: [{ index: 0, id: 'file', function: { name: 'file', arguments: 'sum.js"}' } }] })
  const usage: unknown[] = []
  const decide = createModelCaller('openai:local', {
    usage: value => usage.push(value),
    delta() { assert.fail('tool and reasoning fields must not be forwarded') },
  }, async () => sse((first + next + finishTool +
    event({ choices: [], usage: { prompt_tokens: -1, completion_tokens: 2 } }) + done).replaceAll('\n', '\r')))
  assert.deepEqual(await decide(context), {
    name: 'read_file', args: { path: 'sum.js' },
    reasoning: { text: 'private', provider: 'openai', model: 'local' },
  })
  assert.deepEqual(usage, [{ input: null, output: 2 }])
})

test('OpenAI accepts a JSON response to a stream request with one HTTP attempt', async () => {
  let requests = 0
  const usage: unknown[] = []
  const decide = createModelCaller('openai:local', {
    usage: value => usage.push(value),
    delta() { assert.fail('JSON served no deltas') },
  }, async (_url, init) => {
    requests++
    assert.equal(JSON.parse(String(init?.body)).stream, true)
    return Response.json({ choices: [{ message: { content: 'complete' } }], usage: { prompt_tokens: 4 } })
  })
  assert.deepEqual(await decide(context), { answer: 'complete' })
  assert.deepEqual(usage, [{ input: 4, output: null }])
  assert.equal(requests, 1)
})

test('OpenAI rejects incomplete, malformed or oversized streams without returning tools or unbilled usage', async () => {
  const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
  const toolChunk = (call: object) => chunk({ tool_calls: [call] })
  const cases: [BodyInit, RegExp][] = [
    [toolChunk(tool) + finishTool, /ended before completion/],
    [toolChunk(tool) + finishTool + 'data: [DONE]\n', /ended before completion/],
    [chunk({ content: 'partial' }) + chunk({}, 'length') + done, /incomplete/],
    [chunk({}, 'content_filter') + done, /incomplete/],
    ['data: {broken JSON}\n\n' + done, /Invalid OpenAI-compatible stream/],
    [new Uint8Array([0xff]), /utf-8/],
    [event({ choices: [], error: { message: 'private' } }) + done, /Invalid OpenAI-compatible stream/],
    ['event: error\ndata: private upstream error\n\n' + done, /OpenAI-compatible stream error/],
    [chunk({}, 'error') + done, /OpenAI-compatible stream error/],
    [event({ choices: [{ index: 0, delta: { content: 'first' } }, { index: 1, delta: { content: 'second' } }] }) + done,
      /Invalid OpenAI-compatible stream/],
    [toolChunk(tool) + toolChunk({ ...tool, index: 1 }) + finishTool + done, /Invalid OpenAI-compatible stream/],
    [toolChunk({ ...tool, id: undefined }) + finishTool + done, /one structured/],
    [toolChunk({ ...tool, function: { ...tool.function, arguments: '[]' } }) + finishTool + done, /JSON object/],
    [toolChunk({ ...tool, function: { ...tool.function, arguments: ' '.repeat(16_384) } }) +
      toolChunk({ index: 0, function: { arguments: ' ' } }) + finishTool + done, /too large/],
    [chunk({ content: 'x'.repeat(262_144) }) + chunk({ content: 'overflow' }) + stop + done, /too large/],
    [':'.repeat(1024 * 1024 + 1) + '\n\n' + stop + done, /too large/],
  ]
  for (const [wire, error] of cases) {
    let requests = 0
    const decide = createModelCaller('openai:local', {
      delta(text) { assert.notEqual(text, 'overflow') },
      usage() { assert.fail('failed stream reported usage') },
    }, async () => {
      requests++
      return sse(wire)
    })
    await assert.rejects(decide(context), error)
    assert.equal(requests, 1)
  }

  // When the provider explicitly reports usage before EOF, unclosed reasoning, oversized answer, error event/finish, malformed trailing usage, or reset, bill it once.
  const billed: unknown[] = []
  const usageFrame = event({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 40 } })
  for (const [wire, error] of [
    [toolChunk(tool) + finishTool + usageFrame, /ended before completion/],
    [chunk({ content: '<think>unclosed' }) + stop + usageFrame + done, /not closed/],
    [chunk({ content: 'x'.repeat(262_144) }) + chunk({ content: 'overflow' }) + stop + usageFrame + done, /too large/],
    [chunk({}, 'error') + usageFrame + event({ choices: [], usage: 'malformed' }) +
      event({ choices: [], usage: { prompt_tokens: 'malformed', completion_tokens: 40 } }) + done, /OpenAI-compatible stream error/],
    [`event: error\ndata: ${JSON.stringify({ error: 'boom', usage: { prompt_tokens: 80, completion_tokens: 40 } })}\n\n` + done, /OpenAI-compatible stream error/],
  ] as [BodyInit, RegExp][]) {
    const decide = createModelCaller('openai:local', {
      delta(text) { assert.notEqual(text, 'overflow') },
      usage: u => billed.push(u),
    }, async () => sse(wire))
    await assert.rejects(decide(context), error)
  }
  let pulled = 0
  const resetDecide = createModelCaller('openai:local', {
    delta() {},
    usage: u => billed.push(u),
  }, async () => sse(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled++ === 0) controller.enqueue(bytes.encode(chunk({ content: 'hi' }) + usageFrame))
      else controller.error(new Error('connection reset'))
    },
  }, { highWaterMark: 0 })))
  await assert.rejects(resetDecide(context), /connection reset/)
  assert.deepEqual(billed, [
    { input: 80, output: 40 },
    { input: 80, output: 40 },
    { input: 80, output: 40 },
    { input: 80, output: 40 },
    { input: 80, output: 40 },
    { input: 80, output: 40 },
  ])

  // Total-only usage update merges total_tokens while preserving previously valid prompt/completion counts.
  const merged = await readOpenAIStream(
    sse(
      chunk({ content: 'ok' }) + stop +
      event({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 } }) +
      event({ choices: [], usage: { total_tokens: 125 } }) + done,
    ),
    () => {},
    new AbortController().signal,
  )
  assert.deepEqual(merged.usage, { prompt_tokens: 80, completion_tokens: 40, total_tokens: 125 })
})

test('OpenAI aborts a stalled SSE body or a stream being forwarded', { timeout: 5000 }, async () => {
  for (const fromDelta of [false, true]) {
    const reading = Promise.withResolvers<void>()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    let cancelled = false
    const decide = createModelCaller('openai:local', {
      signal: controller.signal,
      delta() { controller.abort(reason) },
      usage() { assert.fail('cancelled stream reported usage') },
    }, async () => sse(new ReadableStream<Uint8Array>({
      start(stream) {
        if (fromDelta) stream.enqueue(bytes.encode(chunk({ content: 'partial' }) + stop + done))
      },
      pull() { reading.resolve() },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })))
    const pending = decide(context)
    const rejected = assert.rejects(pending, reason)
    if (!fromDelta) {
      await reading.promise
      controller.abort(reason)
    }
    await rejected
    assert.equal(cancelled, true)
  }
})

test('OpenAI routing keeps busy fallback and stops after a broken HTTP 200 stream', async () => {
  const route = [{ model: 'openai:first', tools: true }, { model: 'openai:second', tools: true }]
  const seen: string[] = []
  const models: string[] = []
  const decide = createModelCaller('route:local', {
    route, delta: text => seen.push(text),
    usage() { assert.fail('unexpected usage') },
  }, async (_url, init) => {
    const { model } = JSON.parse(String(init?.body))
    models.push(model)
    if (models.length === 1) return new Response(null, { status: 503 })
    if (models.length === 2) return sse(chunk({ content: 'second' }) + stop + done)
    return sse(chunk({ content: 'partial' }))
  })
  assert.deepEqual(await decide(context), { answer: 'second' })
  await assert.rejects(decide(context), /ended before completion/)
  assert.deepEqual(models, ['first', 'second', 'first'])
  assert.deepEqual(seen, ['second', 'partial'])
})

test('OpenAI captures cached_tokens from SSE prompt_tokens_details and JSON cache_read_input_tokens', async () => {
  const usage: unknown[] = []
  const sseDecide = createModelCaller('openai:local', {
    usage: value => usage.push(value),
    delta() {},
  }, async () => sse(chunk({ content: 'cached' }) + stop + event({
    choices: [],
    usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 } },
  }) + done))
  assert.deepEqual(await sseDecide(context), { answer: 'cached' })

  const jsonDecide = createModelCaller('openai:local', {
    usage: value => usage.push(value),
  }, async () => Response.json({
    choices: [{ message: { content: 'anthropic-style' } }],
    usage: { prompt_tokens: 500, completion_tokens: 10, cache_read_input_tokens: 450 },
  }))
  assert.deepEqual(await jsonDecide(context), { answer: 'anthropic-style' })
  assert.deepEqual(usage, [
    { input: 1000, output: 20, cached: 800 },
    { input: 500, output: 10, cached: 450 },
  ])
})
