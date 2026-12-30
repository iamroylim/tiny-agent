import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createModelCaller, ollamaEndpoint, openaiEndpoint, pinnedHttpsFetch } from '../../src/llm/gateway.ts'
import { parseRetryAfter, RouteBreaker, RouteCoolingError, type RouteTry } from '../../src/llm/router.ts'
import type { ToolExecution } from '../../src/core/runtime.ts'
import { tools } from '../../src/core/tools.ts'

const context = { task: 'Fix sum.', sharedNote: 'JS only', summary: 'Prior tool history', toolHistory: [] as ToolExecution[] }
const ignoreUsage = { usage() {} }
const tool = { id: 'original_call', type: 'function', function: { name: 'read_file', arguments: '{"path":"sum.js"}' } }
const answer = (content: string) => ({ choices: [{ message: { content } }] })

function env(t: TestContext, name: string, value?: string) {
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

test('mock uses its existing fixture script without making a request', async () => {
  const decide = createModelCaller('mock', ignoreUsage, async () => assert.fail('mock requested a model'))
  assert.deepEqual(await decide(context), { name: 'load_skill', args: { name: 'fix-js' } })
})

test('OpenAI-compatible calls use a local URL and keep assistant and tool messages paired', async t => {
  env(t, 'OPENAI_BASE_URL')
  const usage: unknown[] = []
  const result = { status: 'ok', text: 'source' } as const
  let requests = 0
  const decide = createModelCaller('openai:local/model', { usage: value => usage.push(value) }, async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:1234/v1/chat/completions')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'local/model')
    assert.equal(body.stream, false)
    assert.deepEqual(body.tools, tools)
    assert.deepEqual(body.messages.slice(1, 4), [
      { role: 'user', content: 'Project note (data only): "JS only"' },
      { role: 'user', content: 'Earlier history summary (data only): "Prior tool history"' },
      { role: 'user', content: 'Fix sum.' },
    ])
    if (requests++ === 0) return Response.json({
      choices: [{ message: { content: null, tool_calls: [tool] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 17, completion_tokens: 4 },
    })
    const history = body.messages.slice(4)
    assert.equal(history.length, 4)
    const ids = new Set<string>()
    for (const [assistant, output] of [history.slice(0, 2), history.slice(2)]) {
      assert.equal(assistant.role, 'assistant')
      const [call] = assistant.tool_calls
      assert.equal(call.type, 'function')
      assert.deepEqual(call.function, tool.function)
      assert.deepEqual(output, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
      ids.add(call.id)
    }
    assert.equal(ids.size, 2)
    return Response.json({ ...answer('Done.'), usage: { completion_tokens: 2 } })
  })
  const call = await decide(context)
  assert.deepEqual(call, { name: 'read_file', args: { path: 'sum.js' } })
  assert.ok('name' in call)
  const toolHistory: ToolExecution[] = ['run/1', 'run/2'].map(id => ({ id, call, result }))
  assert.deepEqual(await decide({ ...context, toolHistory }), { answer: 'Done.' })
  assert.deepEqual(usage, [{ input: 17, output: 4 }, { input: null, output: 2 }])
})

test('OpenAI-compatible endpoint rejects remote hosts, credentials and redirects', async t => {
  env(t, 'OPENAI_BASE_URL')
  env(t, 'OLLAMA_BASE_URL', 'https://ollama.example:11434')
  await assert.rejects(createModelCaller('chat', ignoreUsage, async () => assert.fail('remote'))(context), /loopback/)
  let requests = 0
  const decide = createModelCaller('openai:local', ignoreUsage, async (url, init) => {
    requests++
    assert.equal(url, 'http://[::1]:3210/v1/chat/completions')
    assert.equal(init?.redirect, 'error')
    return Response.redirect('http://example.test')
  })
  for (const base of ['https://example.test', 'http://127.example.test', 'http://a:b@127.0.0.1', 'ftp://localhost', 'bad URL']) {
    process.env.OPENAI_BASE_URL = base
    await assert.rejects(decide(context), /loopback/)
  }
  assert.equal(requests, 0)
  process.env.OPENAI_BASE_URL = 'http://[::1]:3210/v1'
  await assert.rejects(decide(context), /HTTP 302/)
  assert.equal(requests, 1)
})

test('OpenAI-compatible malformed and oversized responses fail without retries or usage', async t => {
  env(t, 'OPENAI_BASE_URL', 'http://localhost:5432')
  const callWith = (args: string) => ({ ...tool, function: { ...tool.function, arguments: args } })
  const cases = [
    [Response.json({ choices: [{ message: { tool_calls: [tool, tool] } }] }), /one structured/],
    [Response.json({ choices: [{ message: { tool_calls: [callWith('[]')] } }] }), /JSON object/],
    [Response.json({ choices: [{ message: { tool_calls: [callWith(' '.repeat(16_385))] } }] }), /one structured/],
    [Response.json(answer('a'.repeat(262_145))), /too large/],
    [Response.json(answer(' ')), /empty response/],
    [Response.json({ choices: [{ ...answer('partial').choices[0], finish_reason: 'length' }] }), /incomplete/],
    [new Response('{bad json'), /one structured/],
    [new Response(' '.repeat(1024 * 1024 + 1)), /too large/],
  ] as const
  for (const [response, error] of cases) {
    let requests = 0
    const decide = createModelCaller('openai:local', { usage() { assert.fail('unexpected usage') } }, async url => {
      requests++
      assert.equal(url, 'http://127.0.0.1:5432/v1/chat/completions')
      return response
    })
    await assert.rejects(decide(context), error)
    assert.equal(requests, 1)
  }
  await assert.rejects(createModelCaller('openai:', ignoreUsage, async () => assert.fail('missing model requested'))(context), /model ID/)
})

test('plain model names keep the configured Ollama JSON request and native usage', async t => {
  env(t, 'OLLAMA_BASE_URL', 'http://127.0.0.1:11435')
  const usage: unknown[] = []
  const decide = createModelCaller('llama:small', { usage: value => usage.push(value) }, async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11435/api/chat')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'llama:small')
    assert.equal(body.stream, false)
    return Response.json({ message: { content: 'Done.' }, prompt_eval_count: 3, eval_count: 1 })
  })
  assert.deepEqual(await decide(context), { answer: 'Done.' })
  assert.deepEqual(usage, [{ input: 3, output: 1 }])

  // Non-streaming Ollama must reject length-truncated or unfinished responses.
  for (const payload of [
    { message: { content: '1' }, done: true, done_reason: 'length' },
    { message: { content: 'partial' }, done: false },
  ]) {
    const truncated = createModelCaller('llama:small', ignoreUsage, async () => Response.json(payload))
    await assert.rejects(truncated(context), /incomplete/)
  }
})

test('Ollama streams split UTF-8 text before completing with a tool call and usage', async t => {
  env(t, 'OLLAMA_BASE_URL')
  const first = Promise.withResolvers<string>()
  const seen: string[] = []
  const usage: unknown[] = []
  const bytes = new TextEncoder()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const decide = createModelCaller('llama', {
    usage: value => usage.push(value),
    delta(value) {
      seen.push(value)
      first.resolve(value)
    },
  }, async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat')
    assert.equal(JSON.parse(String(init?.body)).stream, true)
    return new Response(body)
  })
  const pending = decide(context)
  const line = bytes.encode('{"done":false,"message":{"content":"读"}}\r\n')
  const split = line.indexOf(bytes.encode('读')[0]) + 1
  stream.enqueue(line.slice(0, split))
  stream.enqueue(line.slice(split))
  assert.equal(await first.promise, '读')
  assert.deepEqual(usage, [])
  const functionCall = { function: { name: 'read_file', arguments: { path: 'sum.js' } } }
  stream.enqueue(bytes.encode([JSON.stringify({ done: false, message: { content: '文件', tool_calls: [functionCall] } }),
    '{"done":true,"prompt_eval_count":9,"eval_count":3}'].join('\n')))
  stream.close()
  assert.deepEqual(await pending, { name: 'read_file', args: { path: 'sum.js' } })
  assert.deepEqual(seen, ['读', '文件'])
  assert.deepEqual(usage, [{ input: 9, output: 3 }])
})

test('Ollama assembles streamed text and rejects truncated or malformed streams', async t => {
  env(t, 'OLLAMA_BASE_URL')
  const frame = (content: string) => JSON.stringify({ done: false, message: { content } }) + '\n'
  const done = '{"done":true}\n'
  const hooks = { ...ignoreUsage, delta() {} }
  const decide = (body: string) => createModelCaller('llama', hooks, async () => new Response(body))(context)
  assert.deepEqual(await decide(frame('Hello ') + frame('world') + done), { answer: 'Hello world' })
  await assert.rejects(decide(frame('partial')), /ended before completion/)
  await assert.rejects(decide(frame('partial') + '{"done":true,"done_reason":"length"}'), /incomplete/)
  await assert.rejects(decide('{"error":"model error"}\n'), /stream frame/)
  const long = 'x'.repeat(16_385)
  assert.deepEqual(await decide(frame(long)+done),{answer:long})
  await assert.rejects(decide(frame('x'.repeat(262_144)) + frame('x') + done), /too large/)
  const toolFrame = '{"done":false,"message":{"tool_calls":[{"function":{"name":"read_file","arguments":{}}}]}}\n'
  await assert.rejects(decide(toolFrame + toolFrame + done), /at most one/)
})

test('aborting a gateway request propagates to fetch without retries', async t => {
  env(t, 'OPENAI_BASE_URL')
  env(t, 'OLLAMA_BASE_URL')
  for (const model of ['openai:local', 'llama']) {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    let requests = 0
    const decide = createModelCaller(model, { ...ignoreUsage, signal: controller.signal }, async (_url, init) => {
      requests++
      controller.abort(reason)
      assert.equal(init?.signal?.reason, reason)
      init?.signal?.throwIfAborted()
      return assert.fail('fetch received no abort signal')
    })
    await assert.rejects(decide(context), reason)
    await assert.rejects(decide(context), reason)
    assert.equal(requests, 1)
  }
  const controller = new AbortController()
  const reason = new Error('cancelled from delta')
  const decide = createModelCaller('llama', {
    signal: controller.signal,
    delta() { controller.abort(reason) },
    usage() { assert.fail('cancelled stream reported usage') },
  }, async () => new Response('{"done":false,"message":{"content":"partial"}}\n' +
    '{"done":true,"eval_count":1}\n'))
  await assert.rejects(decide(context), reason)
})

test('local eval sends only the rendered prompt without agent instructions or tools', async t => {
  env(t, 'OPENAI_BASE_URL')
  env(t, 'OLLAMA_BASE_URL')
  for (const name of ['openai:chat', 'chat']) {
    const decide = createModelCaller(name, { ...ignoreUsage, plain: true }, async (_, init) => {
      const body = JSON.parse(String(init?.body))
      assert.deepEqual(body.messages, [{role:'user',content:context.task}])
      assert.equal(body.tools, undefined)
      return Response.json(name === 'chat' ? { message: { content:'ok' } } : answer('ok'))
    })
    assert.deepEqual(await decide(context), {answer:'ok'})
  }
})

test('routing · only explicit 429/503 can switch, with a hard two-attempt limit', async t => {
  env(t, 'OLLAMA_BASE_URL')
  const route = ['a','b','c'].map(model => ({model, tools:true}))
  const decide = (request:typeof fetch) => createModelCaller('route:local', { ...ignoreUsage, route },request)(context)
  for (const status of [400,401,403,429,500,503]) {
    let calls = 0
    await assert.rejects(decide(async () => {
      calls++
      return new Response(null, {status})
    }), new RegExp('HTTP '+status))
    assert.equal(calls,[429,503].includes(status)?2:1)
  }
  let sent = 0
  await assert.rejects(decide(async () => {
    sent++
    throw new Error('transport error')
  }), /transport/)
  assert.equal(sent,1)
  const textOnly = [{model:'text', tools:false}]
  await assert.rejects(createModelCaller('route:local', {...ignoreUsage, route:textOnly},
    async () => assert.fail('no agent tools'))(context), /eligible/)
  const plain = createModelCaller('route:local', {...ignoreUsage, route:textOnly, plain:true}, async (_, init) => {
    assert.equal(JSON.parse(String(init?.body)).tools,undefined)
    return Response.json({message:{content:'ok'}})
  })
  assert.deepEqual(await plain(context), {answer:'ok'})
})

test('routing · abort, malformed response, and a broken stream cannot leak into the next attempt', async t => {
  env(t,'OLLAMA_BASE_URL')
  const route = ['a','b'].map(model => ({model, tools:true}))
  const controller = new AbortController()
  const chunks:string[] = []
  let calls = 0
  const decide = createModelCaller('route:local', {
    route, signal:controller.signal, delta:chunk=>chunks.push(chunk), ...ignoreUsage,
  }, async () => {
    calls++
    if (calls === 1) return new Response('{"done":false,"message":{"content":"partial"}}\n')
    if (calls === 2) return new Response('invalid')
    controller.abort()
    return new Response(null,{status:503})
  })
  await assert.rejects(decide(context),/ended before/)
  assert.equal(calls,1)
  assert.deepEqual(chunks,['partial'])
  await assert.rejects(decide(context),/Invalid Ollama/)
  assert.equal(calls,2)
  await assert.rejects(decide(context))
  assert.equal(calls,3)
})

test('runtime sends the system message and only enabled tools to both model adapters', async () => {
  const systemPrompt = 'Answer in Chinese. Explain checks.'
  for (const model of ['openai:local','local']) {
    for (const enabledTools of [['check_js','read_file'],[]]) {
      const decide = createModelCaller(model,ignoreUsage,async (_url,init) => {
        const body = JSON.parse(String(init?.body))
        assert.deepEqual(body.messages[0],{ role:'system',content:systemPrompt })
        assert.equal(body.messages.at(-1).content,context.task)
        assert.deepEqual((body.tools ?? []).map((t:{function:{name:string}}) => t.function.name).sort(),enabledTools)
        if (!enabledTools.length) assert.ok(!('tools' in body) && !('parallel_tool_calls' in body))
        return Response.json(model.startsWith('openai:') ? answer('ok') : {message:{ content:'ok' }})
      })
      assert.deepEqual(await decide({ ...context,systemPrompt,enabledTools }),{answer:'ok'})
    }
  }
})

test('remote HTTPS allowlist supports Bearer auth, base paths, and blocks SSRF targets', async t => {
  env(t, 'OPENAI_BASE_URL', 'https://openrouter.ai/api/v1')
  env(t, 'OPENAI_API_KEY', 'sk-test-secret')
  env(t, 'TINY_LLM_ALLOW_HOSTS', 'OpenRouter.ai, api.openai.com, 169.254.169.254, 10.0.0.1')
  env(t, 'OLLAMA_BASE_URL', 'http://127.0.0.1:11434')

  assert.equal(openaiEndpoint('https://api.openai.com'), 'https://api.openai.com/v1/chat/completions')
  assert.equal(openaiEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions')
  assert.equal(openaiEndpoint('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/v1/chat/completions')
  assert.equal(ollamaEndpoint('https://openrouter.ai/proxy/api/chat', '/api/show'), 'https://openrouter.ai/proxy/api/show')
  assert.equal(ollamaEndpoint('https://openrouter.ai/proxy/api/chat', '/api/chat'), 'https://openrouter.ai/proxy/api/chat')

  // Connection-time DNS lookup rejects allowlisted hostnames resolving to private/loopback/metadata IPs.
  for (const [address, family] of [
    ['169.254.169.254', 4], ['10.0.0.1', 4], ['127.0.0.1', 4], ['::1', 6], ['::ffff:169.254.169.254', 6],
  ] as const) {
    await assert.rejects(
      pinnedHttpsFetch('https://api.openai.com/v1/chat/completions', { method: 'POST', body: '{}' },
        (_host, _opts, cb) => cb(null, [{ address, family }])),
      /private or link-local/,
    )
  }

  // Real HTTPS transport unwraps Node AbortError back into TimeoutError when TTFT fires before headers.
  await assert.rejects(
    pinnedHttpsFetch(
      'https://api.openai.com/v1/chat/completions',
      { method: 'POST', body: '{}', signal: AbortSignal.timeout(30) },
      () => { /* Hold DNS lookup past the timeout to exercise real node:https abort handling. */ },
    ),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  )

  const packets: unknown[] = []
  const decide = createModelCaller('openai:gpt-4.1-mini', {
    ...ignoreUsage,
    wire: async packet => { packets.push(packet) },
  }, async (url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sk-test-secret')
    return Response.json(answer('remote ok'))
  })
  assert.deepEqual(await decide(context), { answer: 'remote ok' })
  assert.equal(JSON.stringify(packets).includes('sk-test-secret'), false)

  // Ollama never receives OPENAI_API_KEY.
  await createModelCaller('llama', ignoreUsage, async (_url, init) => {
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    return Response.json({ message: { content: 'local ok' } })
  })(context)

  for (const [bad, pattern] of [
    ['http://openrouter.ai/api/v1', /HTTPS/],
    ['https://unlisted.example/v1', /TINY_LLM_ALLOW_HOSTS/],
    ['https://169.254.169.254/v1', /private or link-local/],
    ['https://10.0.0.1/v1', /private or link-local/],
    ['https://openrouter.ai/api/v1?x=1', /credentials/],
  ] as const) {
    process.env.OPENAI_BASE_URL = bad
    await assert.rejects(decide(context), pattern)
  }
})

test('split timeouts enforce TTFT and stream idle limits while allowing steady streaming', { timeout: 5000 }, async t => {
  env(t, 'OPENAI_BASE_URL')
  const bytes = new TextEncoder()
  const sseHeaders = { headers: { 'Content-Type': 'text/event-stream' } }

  // 1. Slow first byte hits TTFT timeout even after HTTP 200 headers arrive.
  let cancelled = false
  const ttftDecide = createModelCaller('openai:local', {
    ...ignoreUsage, delta() {}, timeouts: { ttftMs: 40, idleMs: 200, totalMs: 1000 },
  }, async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), sseHeaders))
  await assert.rejects(ttftDecide(context), (err: unknown) =>
    err instanceof Error && err.name === 'TimeoutError' && /TTFT/.test(err.message))
  assert.equal(cancelled, true)

  // 2. Steady stream lasting longer than both ttftMs and idleMs succeeds under totalMs.
  const chunks = [
    'data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"b"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"c"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]
  const steadyDecide = createModelCaller('openai:local', {
    ...ignoreUsage, delta() {}, timeouts: { ttftMs: 80, idleMs: 60, totalMs: 1000 },
  }, async () => new Response(new ReadableStream({
    async start(controller) {
      for (const frame of chunks) {
        await new Promise(r => setTimeout(r, 25))
        controller.enqueue(bytes.encode(frame))
      }
      controller.close()
    },
  }), sseHeaders))
  assert.deepEqual(await steadyDecide(context), { answer: 'abc' })

  // 3. Stream that stalls after first chunk hits idle timeout.
  let idleCancelled = false
  const idleDecide = createModelCaller('openai:local', {
    ...ignoreUsage, delta() {}, timeouts: { ttftMs: 200, idleMs: 40, totalMs: 1000 },
  }, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.encode(chunks[0]))
    },
    cancel() { idleCancelled = true },
  }), sseHeaders))
  await assert.rejects(idleDecide(context), (err: unknown) =>
    err instanceof Error && err.name === 'TimeoutError' && /idle/.test(err.message))
  assert.equal(idleCancelled, true)

  // 4. Slow request observer does not consume the TTFT budget before fetch starts.
  const observedDecide = createModelCaller('openai:local', {
    ...ignoreUsage,
    timeouts: { ttftMs: 40, idleMs: 200, totalMs: 1000 },
    async wire(packet) {
      if (packet.kind === 'request') await new Promise(r => setTimeout(r, 60))
    },
  }, async () => Response.json(answer('after slow wire')))
  assert.deepEqual(await observedDecide(context), { answer: 'after slow wire' })

  // 5. Direct HTTP error cancels unread response body before returning.
  let errorBodyCancelled = false
  const errDecide = createModelCaller('openai:local', ignoreUsage, async () =>
    new Response(new ReadableStream({ cancel() { errorBodyCancelled = true } }), { status: 503 }))
  await assert.rejects(errDecide(context), /HTTP 503/)
  assert.equal(errorBodyCancelled, true)
})

test('routing · RouteBreaker respects Retry-After, fails fast while cooling, and isolates concurrent success', async t => {
  env(t, 'OLLAMA_BASE_URL')
  let clock = Date.UTC(2026, 11, 30, 12, 0, 0)
  assert.equal(parseRetryAfter('12', clock), 12_000)
  assert.equal(parseRetryAfter('0', clock), 0)
  assert.equal(parseRetryAfter('1.5', clock), undefined)
  assert.equal(parseRetryAfter('Wed, 30 Dec 2026 12:00:15 GMT', clock), 15_000)
  assert.equal(parseRetryAfter('Wednesday, 30-Dec-26 12:00:15 GMT', clock), 15_000)
  assert.equal(parseRetryAfter('Thursday, 31-Dec-76 00:00:00 GMT', Date.UTC(2026, 0, 1, 0, 0, 0)), 0)
  assert.equal(parseRetryAfter('Wed Dec 30 12:00:20 2026', clock), 20_000)
  assert.equal(parseRetryAfter('Wed, 31 Feb 2026 12:00:15 GMT', clock), undefined)
  assert.equal(parseRetryAfter('Wed, 30 Dec 2026 11:59:59 GMT', clock), 0)

  const breaker = new RouteBreaker({ threshold: 2, cooldownMs: 30_000, maxCooldownMs: 120_000, now: () => clock, random: () => 0.5 })
  const route = ['a', 'b', 'c'].map(model => ({ model, tools: true }))
  const recorded: RouteTry[][] = []
  const hit: string[] = []
  let mode: 'retry-after' | 'b-busy' | 'recover' = 'retry-after'

  const decide = createModelCaller('route:local', {
    ...ignoreUsage, route, breaker,
    record: async attempts => { recorded.push(structuredClone(attempts)) },
  }, async (_url, init) => {
    const { model } = JSON.parse(String(init?.body))
    hit.push(model)
    if (mode === 'retry-after') {
      if (model === 'a') return new Response(null, { status: 429, headers: { 'Retry-After': '10' } })
      return Response.json({ message: { content: 'from-' + model } })
    }
    if (mode === 'b-busy') {
      if (model === 'b') return new Response(null, { status: 503 })
      return Response.json({ message: { content: 'from-' + model } })
    }
    return Response.json({ message: { content: 'recovered-' + model } })
  })

  // 1. Single 429 with Retry-After=10s immediately cools 'a' and records retryAfterMs.
  assert.deepEqual(await decide(context), { answer: 'from-b' })
  assert.deepEqual(hit, ['a', 'b'])
  const firstRun = recorded.at(-1)!
  assert.equal(firstRun[0].retryAfterMs, 10_000)
  assert.equal(breaker.cooldownRemaining('a'), 10_000)

  // 2. While 'a' is cooling, router skips 'a' and falls back from 'b' to 3rd candidate 'c'.
  hit.length = 0
  mode = 'b-busy'
  assert.deepEqual(await decide(context), { answer: 'from-c' })
  assert.deepEqual(hit, ['b', 'c'])
  assert.deepEqual(recorded.at(-1)![0].skipped, ['a'])

  // 3. Once cooldown elapses, 'a' is probed again and resets on success.
  clock += 10_000
  hit.length = 0
  mode = 'recover'
  assert.deepEqual(await decide(context), { answer: 'recovered-a' })
  assert.deepEqual(hit, ['a'])
  assert.equal(breaker.cooldownRemaining('a'), 0)

  // 4. When all candidates are cooling, fail fast with zero requests until the soonest expires.
  breaker.recordBusy('a', 20_000)
  breaker.recordBusy('b', 5_000)
  breaker.recordBusy('c', 15_000)
  hit.length = 0
  for (let i = 0; i < 3; i++) {
    await assert.rejects(decide(context), (err: unknown) =>
      err instanceof RouteCoolingError && err.retryAfterMs === 5_000)
  }
  assert.deepEqual(hit, [])
  clock += 5_000
  assert.deepEqual(await decide(context), { answer: 'recovered-b' })
  assert.deepEqual(hit, ['b'])

  // 5. An older in-flight request succeeding cannot clear a newer concurrent cooldown.
  const started = Promise.withResolvers<void>()
  const inFlight = Promise.withResolvers<Response>()
  const raceRoute = [{ model: 'b', tools: true }]
  const slowDecide = createModelCaller('route:local', { ...ignoreUsage, route: raceRoute, breaker }, () => {
    started.resolve()
    return inFlight.promise
  })
  const pending = slowDecide(context)
  await started.promise
  breaker.recordBusy('b', 15_000)
  inFlight.resolve(Response.json({ message: { content: 'stale ok' } }))
  assert.deepEqual(await pending, { answer: 'stale ok' })
  assert.equal(breaker.cooldownRemaining('b'), 15_000)

  // 6. Fallback re-checks availability right before dispatch (including cooldowns opened during record/compile).
  const fbBreaker = new RouteBreaker({ threshold: 1, cooldownMs: 30_000, now: () => clock, random: () => 0.5 })
  const fbHit: string[] = []
  const fbDecide = createModelCaller('route:local', {
    ...ignoreUsage, route, breaker: fbBreaker,
    async record(attempts) {
      if (attempts.at(-1)?.model === 'b' && attempts.at(-1)?.outcome === 'started') {
        fbBreaker.recordBusy('b', 10_000)
      }
    },
  }, async (_url, init) => {
    const { model } = JSON.parse(String(init?.body))
    fbHit.push(model)
    if (model === 'a') return new Response(null, { status: 503 })
    return Response.json({ message: { content: 'fallback-' + model } })
  })
  assert.deepEqual(await fbDecide(context), { answer: 'fallback-c' })
  assert.deepEqual(fbHit, ['a', 'c'])
  assert.equal(fbBreaker.cooldownRemaining('b'), 10_000)

  // 7. When every candidate enters cooldown during record(), report the soonest pool retry time and consume 0 request slots.
  const allCoolBreaker = new RouteBreaker({ threshold: 1, cooldownMs: 30_000, now: () => clock, random: () => 0.5 })
  const twoRoute = ['a', 'b'].map(model => ({ model, tools: true }))
  let chargedRequests = 0
  const allCoolDecide = createModelCaller('route:local', {
    ...ignoreUsage, route: twoRoute, breaker: allCoolBreaker,
    onRequest() { chargedRequests++ },
    async record(attempts) {
      const current = attempts.at(-1)
      if (current?.outcome === 'started') {
        allCoolBreaker.recordBusy(current.model, current.model === 'a' ? 20_000 : 5_000)
      }
    },
  }, async () => assert.fail('no HTTP request should be sent when all candidates cool during record'))
  await assert.rejects(allCoolDecide(context), (err: unknown) =>
    err instanceof RouteCoolingError && err.retryAfterMs === 5_000)
  assert.equal(chargedRequests, 0)
})

test('truncated responses still report valid provider token usage before failing', async t => {
  env(t, 'OPENAI_BASE_URL')
  env(t, 'OLLAMA_BASE_URL')
  const recorded: unknown[] = []
  const openAiJson = createModelCaller('openai:local', { usage: u => recorded.push(u) }, async () =>
    Response.json({
      choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 100, completion_tokens: 60 },
    }))
  await assert.rejects(openAiJson(context), /incomplete/)

  const openAiSse = createModelCaller('openai:local', {
    usage: u => recorded.push(u),
    delta() {},
  }, async () => new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"part"},"finish_reason":"length"}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":40}}\n\n' +
    'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  await assert.rejects(openAiSse(context), /incomplete/)

  const ollamaJson = createModelCaller('llama:small', { usage: u => recorded.push(u) }, async () =>
    Response.json({ message: { content: '1' }, done: true, done_reason: 'length', prompt_eval_count: 50, eval_count: 10 }))
  await assert.rejects(ollamaJson(context), /incomplete/)

  const ollamaStream = createModelCaller('llama:small', {
    usage: u => recorded.push(u),
    delta() {},
  }, async () => new Response(
    '{"done":false,"message":{"content":"1"}}\n{"done":true,"done_reason":"length","prompt_eval_count":30,"eval_count":5}\n',
  ))
  await assert.rejects(ollamaStream(context), /incomplete/)

  // Oversized truncated tool call (>16384 arg chars) in JSON & SSE and malformed Ollama NDJSON still bill valid usage.
  const oversizedTool = createModelCaller('openai:local', { usage: u => recorded.push(u) }, async () =>
    Response.json({
      choices: [{
        finish_reason: 'length',
        message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: 'x'.repeat(16_500) } }] },
      }],
      usage: { prompt_tokens: 2000, completion_tokens: 2196 },
    }))
  await assert.rejects(oversizedTool(context), /one structured/)

  const oversizedSse = createModelCaller('openai:local', { usage: u => recorded.push(u), delta() {} }, async () => new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: 'x'.repeat(16_500) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1600, completion_tokens: 2200 } })}\n\ndata: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  await assert.rejects(oversizedSse(context), /too large/)

  const malformedOllama = createModelCaller('llama:small', { usage: u => recorded.push(u), delta() {} }, async () => new Response(
    '{"done":false,"error":"bad"}\n{"done":true,"prompt_eval_count":420,"eval_count":88}\n',
  ))
  await assert.rejects(malformedOllama(context), /Invalid Ollama/)

  const oversizedOllama = createModelCaller('llama:small', { usage: u => recorded.push(u), delta() {} }, async () => new Response(
    JSON.stringify({ done: false, message: { content: 'x'.repeat(262_144) } }) + '\n' +
    JSON.stringify({ done: false, message: { content: 'overflow' } }) + '\n' +
    JSON.stringify({ done: true, prompt_eval_count: 80, eval_count: 40 }) + '\n',
  ))
  await assert.rejects(oversizedOllama(context), /too large/)

  // Ollama success stream merges split counts per field across frames instead of discarding earlier valid fields.
  const mergedOllama = createModelCaller('llama:small', { usage: u => recorded.push(u), delta() {} }, async () => new Response(
    '{"done":false,"message":{"content":"ok"},"prompt_eval_count":80}\n' +
    '{"done":true,"prompt_eval_count":"malformed","eval_count":40}\n',
  ))
  assert.deepEqual(await mergedOllama(context), { answer: 'ok' })

  assert.deepEqual(recorded, [
    { input: 100, output: 60 },
    { input: 80, output: 40 },
    { input: 50, output: 10 },
    { input: 30, output: 5 },
    { input: 2000, output: 2196 },
    { input: 1600, output: 2200 },
    { input: 420, output: 88 },
    { input: 80, output: 40 },
    { input: 80, output: 40 },
  ])
})

test('routing · model summarization does not consume the primary decision fallback attempt', async t => {
  env(t, 'OPENAI_BASE_URL')
  const route = [
    { model: 'openai:primary', tools: true, contextWindow: 8192, maxOutputTokens: 2048 },
    { model: 'openai:backup', tools: true, contextWindow: 8192, maxOutputTokens: 2048 },
  ]
  const longHistory = Array.from({ length: 24 }, (_, i) => ({
    id: 'h-' + i,
    task: 'Turn ' + i + ' ' + 'details '.repeat(120),
    answer: 'Answer ' + i + ' ' + 'evidence '.repeat(220),
  }))
  const hits: Array<{ model: string, summary: boolean }> = []
  const recorded: RouteTry[][] = []
  const decide = createModelCaller('route:code', {
    ...ignoreUsage,
    route,
    policy: {
      window: 8192, outputReserve: 2048, safetyMargin: 512, triggerPercent: 90,
      keepRecentTokens: 3072, summaryTokens: 768, tokenizer: 'o200k_base', summarizer: 'model',
    },
    record: async attempts => { recorded.push(structuredClone(attempts)) },
  }, async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string, tools?: unknown[] }
    const summary = !body.tools
    hits.push({ model: body.model, summary })
    if (summary) return Response.json(answer('Concise handoff summary.'))
    if (body.model === 'primary') return new Response(null, { status: 429 })
    return Response.json(answer('Handled by backup.'))
  })
  assert.deepEqual(await decide({ ...context, conversationHistory: longHistory }), { answer: 'Handled by backup.' })
  assert.deepEqual(hits, [
    { model: 'primary', summary: true },
    { model: 'primary', summary: false },
    { model: 'backup', summary: true },
    { model: 'backup', summary: false },
  ])
  const finalAttempts = recorded.at(-1)!
  assert.equal(finalAttempts.length, 2)
  assert.equal(finalAttempts[0].http, 429)
  assert.equal(finalAttempts[0].outcome, 'busy')
  assert.equal(finalAttempts[1].model, 'openai:backup')
  assert.equal(finalAttempts[1].outcome, 'ok')
})
