import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import pg from 'pg'
import { currentTeamPlan, runTeamTool, teamTools, type TeamToolInput } from '../../src/core/orchestration/index.ts'
import type { Call, Turn } from '../../src/core/runtime.ts'

function input(name: string, args: Call['args'], options: Partial<TeamToolInput> = {}): TeamToolInput {
  return { call: { name, args }, callId: 'run/1', runId: 'run', epoch: 2, step: 1, turns: [], model: 'offline',
    source: 'function sum(a, b) { return a - b }\n', db: new pg.Pool(),
    enabledTools: ['update_plan', 'delegate_agents', 'read_file', 'check_js', 'edit_file'], ...options }
}

test('team tools expose closed argument schemas', () => {
  assert.deepEqual(teamTools.map(tool => tool.function.name), ['update_plan', 'delegate_agents'])
  assert.ok(teamTools.every(tool => tool.type === 'function' && tool.function.parameters.additionalProperties === false))
})

test('plan resumes from JSON checkpoint, rejects stale and illegal updates, and deduplicates calls', async () => {
  const first = { id: 'baseline', title: 'Check the baseline', status: 'in_progress' }
  const second = { id: 'review', title: 'Review the evidence', status: 'pending' }
  const start = input('update_plan', { revision: 0, items: [first, second] })
  const receipt = await runTeamTool(start)
  assert.equal(receipt.status, 'ok')
  assert.deepEqual(JSON.parse(receipt.text), { revision: 1, items: [first, second] })
  const turns: Turn[] = JSON.parse(JSON.stringify([{ call: start.call, id: start.callId, result: receipt }]))
  assert.deepEqual(await runTeamTool({ ...start, epoch: 3, turns }), receipt)
  assert.equal((await runTeamTool({ ...start, turns, call: { ...start.call, args: { revision: 0, items: [] } } })).status, 'error')
  for (const items of [[first, first], [first, { ...second, status: 'in_progress' }], [second],
    [{ ...first, title: 'Rewrite history' }, second], [{ ...first, status: 'pending' }, second]]) {
    const invalid = await runTeamTool(input('update_plan', { revision: 1, items }, { turns, callId: 'run/2' }))
    assert.equal(invalid.status, 'error')
    assert.equal(JSON.parse(invalid.text).plan.revision, 1)
  }
  const stale = await runTeamTool({ ...start, callId: 'run/2', turns })
  assert.equal(stale.status, 'error')
  const items = [{ ...first, status: 'completed' }, { ...second, status: 'in_progress' }]
  const advance = input('update_plan', { revision: 1, items }, { callId: 'run/2', turns, epoch: 3, step: 2 })
  const updated = await runTeamTool(advance)
  assert.equal(updated.status, 'ok')
  turns.push({ call: advance.call, id: advance.callId, result: updated })
  const noChange = await runTeamTool(input('update_plan', { revision: 2, items }, { callId: 'run/3', turns }))
  assert.deepEqual(noChange, updated)
  const reopen = await runTeamTool(input('update_plan', { revision: 2, items: [first] }, { callId: 'run/3', turns }))
  assert.equal(reopen.status, 'error')
  assert.deepEqual(currentTeamPlan(turns), { revision: 2, items })
  assert.equal(advance.db.totalCount, 0)
})

test('offline delegation evaluates the actual snapshot and returns ordered receipts and span trees', async () => {
  const call = input('delegate_agents', { tasks: [
    { id: 'expected', task: 'Check the expected arithmetic', offlineCheck: 'sum(2, 3) === 5' },
    { id: 'observed', task: 'Measure the second case', offlineCheck: 'sum(-2, 3)' },
  ] })
  const result = await runTeamTool(call)
  assert.equal(result.status, 'ok')
  const data = JSON.parse(result.text)
  assert.deepEqual(data.children, [
    { id: 'expected', status: 'completed', mode: 'offline-check', steps: 2, answer: 'Offline check returned ok: false' },
    { id: 'observed', status: 'completed', mode: 'offline-check', steps: 2, answer: 'Offline check returned ok: -5' },
  ])
  for (const child of data.children) {
    const id = 'a2/t1/child/' + child.id
    const root = result.teamSpans?.find(span => span.id === id)
    assert.equal(root?.parent, 'a2/t1')
    assert.equal(root?.kind, 'agent')
    assert.deepEqual(result.teamSpans?.filter(span => span.parent === id).map(span => span.kind),
      ['generation', 'tool', 'generation'])
  }
  const { teamSpans, ...saved } = result
  const retry = await runTeamTool({ ...call, epoch: 3, turns: [{ id: call.callId, call: call.call, result: saved }] })
  assert.deepEqual(retry, saved)
  assert.equal(call.db.totalCount, 0)
})

test('disabled tools, duplicate children and offline checks without permission are rejected', async () => {
  const check = { id: 'worker', task: 'Check the source', offlineCheck: 'sum(1, 2)' }
  const denied = await runTeamTool(input('delegate_agents', { tasks: [check] }, { enabledTools: [] }))
  assert.equal(denied.status, 'denied')
  const duplicate = await runTeamTool(input('delegate_agents', { tasks: [check, check] }))
  assert.equal(duplicate.status, 'error')
  const noCheck = await runTeamTool(input('delegate_agents', { tasks: [{ ...check, tools: ['read_file'] }] }))
  assert.equal(noCheck.status, 'error')
  assert.equal(JSON.parse(noCheck.text).children[0].steps, 0)
  const invalid = await runTeamTool(input('delegate_agents', { tasks: [{ ...check, tools: ['edit_file'] }] }))
  assert.equal(invalid.status, 'error')
})

type RequestBody = { model: string, messages: Array<{ role: string, content: string | null }>, tools?: typeof teamTools }
async function mockGateway(t: TestContext, handler: (body: RequestBody, response: ServerResponse) => void | Promise<void>) {
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8')
    let text = ''
    for await (const chunk of request) text += chunk
    await handler(JSON.parse(text), response)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const previous = process.env.OPENAI_BASE_URL
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:' + address.port
  t.after(async () => {
    if (previous === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = previous
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })
}

function reply(response: ServerResponse, output: string | Call) {
  const message = typeof output === 'string' ? { content: output } : {
    tool_calls: [{ id: 'fixture', type: 'function', function: { name: output.name, arguments: JSON.stringify(output.args) } }],
  }
  response.setHeader('Content-Type', 'application/json')
  response.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 3 } }))
}

test('model path uses the gateway with isolated context, bounded parallelism and narrow tool permissions', async t => {
  const requests: RequestBody[] = []
  const firstResponses: ServerResponse[] = []
  const releaseAfterSecondStarts = Promise.withResolvers<void>()
  let inFlight = 0
  let peak = 0
  await mockGateway(t, async (body, response) => {
    requests.push(body)
    const task = body.messages.find(message => message.role === 'user')?.content
    const result = body.messages.find(message => message.role === 'tool')?.content
    inFlight++
    peak = Math.max(peak, inFlight)
    if (!result && (task === 'Read A' || task === 'Try writing B')) {
      firstResponses.push(response)
      if (firstResponses.length === 2) releaseAfterSecondStarts.resolve()
      await releaseAfterSecondStarts.promise
    }
    try {
      if (result) reply(response, result)
      else if (task === 'Try writing B') reply(response, { name: 'edit_file', args: { path: 'sum.js', before: '-', after: '+' } })
      else if (task === 'Try disabled C') reply(response, { name: 'load_skill', args: { name: 'fix-js' } })
      else reply(response, { name: 'read_file', args: { path: 'sum.js' } })
    } finally { inFlight-- }
  })
  const result = await runTeamTool(input('delegate_agents', { tasks: [
    { id: 'reader', task: 'Read A', tools: ['read_file'] },
    { id: 'writer', task: 'Try writing B', tools: [] },
    { id: 'disabled', task: 'Try disabled C', tools: ['load_skill'] },
  ] }, {
    model: 'openai:mock', turns: [{ id: 'prior', call: { name: 'read_file', args: {} },
      result: { status: 'ok', text: 'PARENT_PRIVATE_HISTORY' } }],
  }))
  assert.equal(peak, 2)
  assert.equal(result.status, 'ok')
  assert.deepEqual(requests.map(body => body.messages.filter(message => message.role === 'user').length), [1, 1, 1, 1, 1, 1])
  assert.ok(!JSON.stringify(requests).includes('PARENT_PRIVATE_HISTORY'))
  for (const body of requests) {
    const task = body.messages.find(message => message.role === 'user')?.content
    assert.deepEqual(body.tools?.map(tool => tool.function.name), task === 'Read A' ? ['read_file'] : undefined)
    const siblingPrompts = ['Read A', 'Try writing B', 'Try disabled C'].filter(prompt => prompt !== task)
    assert.ok(siblingPrompts.every(prompt => !JSON.stringify(body).includes(prompt)))
  }
  assert.deepEqual(JSON.parse(result.text).children.map((child: { answer: string }) => JSON.parse(child.answer)), [
    { status: 'ok', text: 'function sum(a, b) { return a - b }\n' },
    { status: 'denied', text: 'Tool unavailable to this read-only child.' },
    { status: 'denied', text: 'Tool unavailable to this read-only child.' },
  ])
  const generations = result.teamSpans?.filter(span => span.kind === 'generation')
  assert.equal(generations?.length, 6)
  assert.ok(generations?.every(span => span.tokens === 13))
})

test('route attempts are traced through the gateway and step exhaustion is reported independently', async t => {
  const called: string[] = []
  await mockGateway(t, (body, response) => {
    called.push(body.model)
    if (body.model === 'busy') {
      response.writeHead(503).end()
    } else reply(response, { name: 'list_files', args: { path: '.' } })
  })
  const result = await runTeamTool(input('delegate_agents', { tasks: [{ id: 'bounded', task: 'List files', maxSteps: 1 }] }, {
    model: 'route:mock', route: [{ model: 'openai:busy', tools: true }, { model: 'openai:backup', tools: true }],
    enabledTools: ['delegate_agents', 'list_files'],
  }))
  assert.deepEqual(called, ['busy', 'backup'])
  assert.equal(result.status, 'error')
  assert.equal(JSON.parse(result.text).children[0].status, 'budget')
  const generation = result.teamSpans?.find(span => span.kind === 'generation')
  assert.equal(generation?.name, 'openai:backup')
  assert.deepEqual((generation?.output as { routes: Array<{ outcome: string }> }).routes.map(attempt => attempt.outcome), ['busy', 'ok'])
})

test('child timeout preserves a successful sibling and parent abort discards all spans and queued work', async t => {
  const started = Promise.withResolvers<void>()
  const tasks: Array<string | null | undefined> = []
  await mockGateway(t, (body, response) => {
    const task = body.messages.find(message => message.role === 'user')?.content
    tasks.push(task)
    if (task === 'Finish') reply(response, 'Finished.')
    if (task === 'Cancel') started.resolve()
  })
  const partial = await runTeamTool(input('delegate_agents', { tasks: [
    { id: 'slow', task: 'Slow', timeoutMs: 500 }, { id: 'fast', task: 'Finish' },
  ] }, { model: 'openai:mock' }))
  assert.equal(partial.status, 'ok')
  assert.deepEqual(JSON.parse(partial.text).children.map((child: { status: string }) => child.status), ['timed_out', 'completed'])
  const abort = new AbortController()
  const active = runTeamTool(input('delegate_agents', { concurrency: 1, tasks: [
    { id: 'cancel', task: 'Cancel' }, { id: 'queued', task: 'Queued' },
  ] }, { model: 'openai:mock', signal: abort.signal }))
  await started.promise
  abort.abort()
  assert.deepEqual(await active, { status: 'interrupted', text: 'Team tool cancelled.' })
  assert.ok(!tasks.includes('Queued'))
})
