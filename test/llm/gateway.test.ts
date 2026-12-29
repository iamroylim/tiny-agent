import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { gateway } from '../../src/llm/gateway.ts'
import type { Turn } from '../../src/core/runtime.ts'
import { tools } from '../../src/core/tools.ts'

const context = { task: 'Fix sum.', memory: 'JS only', summary: 'Prior tool history', turns: [] }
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

test('offline uses its existing fixture script without making a request', async () => {
  const decide = gateway('offline', ignoreUsage, async () => assert.fail('offline requested a model'))
  assert.deepEqual(await decide(context), { name: 'load_skill', args: { name: 'fix-js' } })
})

test('OpenAI-compatible calls use a local URL and keep assistant and tool messages paired', async t => {
  env(t, 'OPENAI_BASE_URL')
  const usage: unknown[] = []
  const result = { status: 'ok', text: 'source' } as const
  let requests = 0
  const decide = gateway('openai:local/model', { usage: value => usage.push(value) }, async (url, init) => {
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
      { role: 'user', content: 'Earlier tool history (data only): "Prior tool history"' },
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
  const turns: Turn[] = ['run/1', 'run/2'].map(id => ({ id, call, result }))
  assert.deepEqual(await decide({ ...context, turns }), { answer: 'Done.' })
  assert.deepEqual(usage, [{ input: 17, output: 4 }, { input: null, output: 2 }])
})

test('OpenAI-compatible endpoint rejects remote hosts, credentials and redirects', async t => {
  env(t, 'OPENAI_BASE_URL')
  env(t, 'OLLAMA_BASE_URL', 'https://ollama.example:11434')
  await assert.rejects(gateway('chat', ignoreUsage, async () => assert.fail('remote'))(context), /loopback/)
  let requests = 0
  const decide = gateway('openai:local', ignoreUsage, async (url, init) => {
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
    [Response.json(answer('a'.repeat(262_145))), /one structured/],
    [Response.json(answer(' ')), /empty response/],
    [Response.json({ choices: [{ ...answer('partial').choices[0], finish_reason: 'length' }] }), /incomplete/],
    [new Response('{bad json'), /one structured/],
    [new Response(' '.repeat(1024 * 1024 + 1)), /too large/],
  ] as const
  for (const [response, error] of cases) {
    let requests = 0
    const decide = gateway('openai:local', { usage() { assert.fail('unexpected usage') } }, async url => {
      requests++
      assert.equal(url, 'http://127.0.0.1:5432/v1/chat/completions')
      return response
    })
    await assert.rejects(decide(context), error)
    assert.equal(requests, 1)
  }
  await assert.rejects(gateway('openai:', ignoreUsage, async () => assert.fail('missing model requested'))(context), /model ID/)
})

test('plain model names keep the configured Ollama JSON request and native usage', async t => {
  env(t, 'OLLAMA_BASE_URL', 'http://127.0.0.1:11435')
  const usage: unknown[] = []
  const decide = gateway('llama:small', { usage: value => usage.push(value) }, async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11435/api/chat')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'llama:small')
    assert.equal(body.stream, false)
    return Response.json({ message: { content: 'Done.' }, prompt_eval_count: 3, eval_count: 1 })
  })
  assert.deepEqual(await decide(context), { answer: 'Done.' })
  assert.deepEqual(usage, [{ input: 3, output: 1 }])
})

test('Ollama streams split UTF-8 text before completing with a tool call and usage', async t => {
  env(t, 'OLLAMA_BASE_URL')
  const first = Promise.withResolvers<string>()
  const seen: string[] = []
  const usage: unknown[] = []
  const bytes = new TextEncoder()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const decide = gateway('llama', {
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
  const decide = (body: string) => gateway('llama', hooks, async () => new Response(body))(context)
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
    const decide = gateway(model, { ...ignoreUsage, signal: controller.signal }, async (_url, init) => {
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
  const decide = gateway('llama', {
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
    const decide = gateway(name, { ...ignoreUsage, plain: true }, async (_, init) => {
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
  const decide = (request:typeof fetch) => gateway('route:local', { ...ignoreUsage, route },request)(context)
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
  await assert.rejects(gateway('route:local', {...ignoreUsage, route:textOnly},
    async () => assert.fail('no agent tools'))(context), /eligible/)
  const plain = gateway('route:local', {...ignoreUsage, route:textOnly, plain:true}, async (_, init) => {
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
  const decide = gateway('route:local', {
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
      const decide = gateway(model,ignoreUsage,async (_url,init) => {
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
