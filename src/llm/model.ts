import { z } from 'zod'
import { modelTools } from '../core/tools.ts'
import type { Call, Decide } from '../core/runtime.ts'
import { buildReasoningBlock, createThinkSplitter, modelReasoningLimit, stripMessageReasoning, utf8Delta, type ThinkTagMode } from './reasoning.ts'

// Wire guards are independent from the negotiated generation budget.
export const modelTextLimit = 262_144
export const argumentLimit = 16_384
export const modelToolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)

type Provider = 'ollama' | 'openai'
type WireFormat = 'sse' | 'ndjson' | 'json' | 'error'

export type ModelWire = { provider: Provider, model: string } & (
  { kind: 'request', body: Record<string, unknown> } |
  { kind: 'response', http: number, format: WireFormat, frames: unknown[], omitted: number }
)

export type ModelWireHook = (packet: ModelWire) => Promise<void>
export type ModelTimeouts = { ttftMs?: number, idleMs?: number, totalMs?: number }

function envMs(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 10 ? Math.floor(n) : fallback
}

export function resolveTimeouts(override?: ModelTimeouts) {
  const pick = (v: number | undefined, envName: string, fallback: number) =>
    v !== undefined && Number.isFinite(v) && v >= 10 ? Math.floor(v) : envMs(envName, fallback)
  return {
    ttftMs: pick(override?.ttftMs, 'TINY_LLM_TTFT_MS', 30_000),
    idleMs: pick(override?.idleMs, 'TINY_LLM_IDLE_MS', 15_000),
    totalMs: pick(override?.totalMs, 'TINY_LLM_TIMEOUT_MS', 300_000),
  }
}

function createAttemptTimeout(parent: AbortSignal | undefined, timeouts?: ModelTimeouts) {
  const { ttftMs, idleMs, totalMs } = resolveTimeouts(timeouts)
  const ctrl = new AbortController()
  const totalTimer = setTimeout(() => ctrl.abort(new DOMException('Model total timeout.', 'TimeoutError')), totalMs)
  let phaseTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => ctrl.abort(new DOMException('Model TTFT timeout.', 'TimeoutError')), ttftMs,
  )
  const signal = parent ? AbortSignal.any([parent, ctrl.signal]) : ctrl.signal
  return {
    signal,
    touch() {
      if (ctrl.signal.aborted) return
      clearTimeout(phaseTimer)
      phaseTimer = setTimeout(() => ctrl.abort(new DOMException('Model stream idle timeout.', 'TimeoutError')), idleMs)
    },
    clear() {
      clearTimeout(totalTimer)
      clearTimeout(phaseTimer)
    },
  }
}

export async function requestModel(
  request: typeof fetch, url: string, init: RequestInit & { body: string },
  provider: Provider, model: string, wire: ModelWireHook | undefined,
  read: (res: Response, sample?: { format: WireFormat, frame: (value: unknown) => void },
    signal?: AbortSignal, onChunk?: () => void) => ReturnType<Decide>,
  timeouts?: ModelTimeouts,
): ReturnType<Decide> {
  if (!wire) {
    init.signal?.throwIfAborted()
    const guard = createAttemptTimeout(init.signal ?? undefined, timeouts)
    let response: Response | undefined
    try {
      const res = await request(url, { ...init, signal: guard.signal })
      response = res
      return await read(res, undefined, guard.signal, guard.touch)
    } catch (error) {
      if (response && !response.bodyUsed) void response.body?.cancel().catch(() => {})
      throw guard.signal.aborted ? guard.signal.reason : error
    } finally {
      guard.clear()
    }
  }

  const emit = async (packet: ModelWire) => {
    try { await wire(packet) } catch { /* The observer cannot fail a model attempt. */ }
  }
  const first: unknown[] = []
  const last: unknown[] = []
  let omitted = 0
  // A transport failure before a Response has no HTTP status.
  let http = 0
  const sample = {
    format: 'error' as WireFormat,
    frame(value: unknown) {
      if (first.length < 4) first.push(value)
      else {
        if (last.length === 2) {
          last.shift()
          omitted++
        }
        last.push(value)
      }
    },
  }
  const requestBody = JSON.parse(init.body) as Record<string, unknown>
  if (Array.isArray(requestBody.messages)) requestBody.messages = stripMessageReasoning(requestBody.messages)
  await emit({ kind: 'request', provider, model, body: requestBody })
  init.signal?.throwIfAborted()
  const guard = createAttemptTimeout(init.signal ?? undefined, timeouts)
  let response: Response | undefined
  try {
    const res = await request(url, { ...init, signal: guard.signal })
    response = res
    http = res.status
    return await read(res, sample, guard.signal, guard.touch)
  } catch (error) {
    if (response && !response.bodyUsed) void response.body?.cancel().catch(() => {})
    sample.format = 'error'
    throw guard.signal.aborted ? guard.signal.reason : error
  } finally {
    guard.clear()
    // A consumer may mutate a packet. Keep nested tool arguments owned by the decision.
    await emit({ kind: 'response', provider, model, http, format: sample.format,
      frames: structuredClone([...first, ...last]), omitted })
  }
}

const counts = z.object({
  prompt_eval_count: z.number().int().nonnegative().optional().catch(undefined),
  eval_count: z.number().int().nonnegative().optional().catch(undefined),
})
const message = z.object({
  content: z.string().optional(),
  thinking: z.string().optional(),
  tool_calls: z.array(z.object({ function: z.object({
    name: modelToolName,
    arguments: z.record(z.string(), z.unknown()),
  }) })).max(1).optional(),
})
const response = counts.extend({
  message, done: z.boolean().optional().catch(undefined), done_reason: z.string().optional().catch(undefined),
})
const frame = counts.extend({
  done: z.boolean(), done_reason: z.string().optional(), message: message.optional(), error: z.never().optional(),
})

export { defaultSystemPrompt, promptMessages } from '../core/context.ts'
import { compile, type ContextHooks } from '../core/context.ts'

export function parseModelJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

export async function* modelTextChunks(res: Response, signal?: AbortSignal, onChunk?: () => void) {
  if (!res.body) throw new Error('Model response has no body.')
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const cancel = () => { void reader.cancel().catch(() => {}) }
  let bytes = 0
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    signal?.throwIfAborted()
    for (;;) {
      const chunk = await reader.read()
      signal?.throwIfAborted()
      if (chunk.done) break
      if (chunk.value.byteLength > 0) onChunk?.()
      bytes += chunk.value.byteLength
      if (bytes > 1024 * 1024) throw new Error('Model response too large.')
      yield decoder.decode(chunk.value, { stream: true })
    }
    yield decoder.decode()
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function readModelJson(res: Response, signal?: AbortSignal, onChunk?: () => void) {
  let text = ''
  for await (const chunk of modelTextChunks(res, signal, onChunk)) text += chunk
  return parseModelJson(text)
}

async function* streamLines(res: Response, signal: AbortSignal, onChunk?: () => void) {
  let pending = ''
  for await (const chunk of modelTextChunks(res, signal, onChunk)) {
    const [first, ...lines] = chunk.split('\n')
    pending += first
    if (!lines.length) continue
    yield pending
    pending = lines.pop()!
    yield* lines
  }
  yield pending
}

async function readOllamaStream(
  res: Response, delta: (chunk: string) => void, signal: AbortSignal,
  sample?: (value: unknown) => void, onChunk?: () => void,
  options?: { thinking?: (chunk: string) => void, thinkTagMode?: ThinkTagMode },
): Promise<z.infer<typeof response>> {
  let content = ''
  let contentBytes = 0
  let reasoning = ''
  let reasoningBytes = 0
  let sawNativeThinking = false
  let frameAnswer = ''
  let frameThought = ''
  const tool_calls: NonNullable<z.infer<typeof message>['tool_calls']> = []
  const emitThinking = (chunk: string) => {
    reasoningBytes += utf8Delta(reasoning, chunk)
    if (reasoningBytes > modelReasoningLimit) throw new Error('Model reasoning too large.')
    reasoning += chunk
    options?.thinking?.(chunk)
    signal.throwIfAborted()
  }
  const acceptAnswer = (chunk: string) => {
    contentBytes += utf8Delta(content, chunk)
    if (contentBytes > modelTextLimit) throw new Error('Model answer too large.')
    content += chunk
  }
  const emitAnswer = (chunk: string) => {
    delta(chunk)
    signal.throwIfAborted()
  }
  const splitter = createThinkSplitter({
    mode: options?.thinkTagMode,
    hasNativeReasoning: () => sawNativeThinking,
    onThinking(chunk) { frameThought += chunk },
    onAnswer(chunk) { frameAnswer += chunk },
  })
  for await (const line of streamLines(res, signal, onChunk)) {
    signal.throwIfAborted()
    if (!line.trim()) continue
    const parsed = frame.safeParse(parseModelJson(line))
    if (!parsed.success || (!parsed.data.message && !parsed.data.done)) throw new Error('Invalid Ollama stream frame.')
    const { message, done, done_reason, prompt_eval_count, eval_count } = parsed.data
    if (done_reason === 'length') throw new Error('Ollama response was incomplete.')
    if (message) {
      if (message.tool_calls) tool_calls.push(...message.tool_calls)
      if (tool_calls.length > 1) throw new Error('Expected at most one Ollama tool call.')
      if (message.thinking) {
        sawNativeThinking = true
        emitThinking(message.thinking)
      }
    }
    frameAnswer = ''
    frameThought = ''
    const rawText = message?.content
    if (rawText) splitter.push(rawText)
    if (done) {
      const { unclosed } = splitter.finish()
      if (frameThought) emitThinking(frameThought)
      if (unclosed) throw new Error('Model reasoning block was not closed.')
    } else if (frameThought) {
      emitThinking(frameThought)
    }
    if (frameAnswer) acceptAnswer(frameAnswer)
    if (sample) {
      let sampledMessage: Record<string, unknown> | undefined
      if (message) {
        const { thinking: _t, content: _c, ...restMessage } = message
        const includeContent = frameAnswer.length > 0 || rawText === ''
        const nextMsg = includeContent ? { ...restMessage, content: frameAnswer } : restMessage
        if (Object.keys(nextMsg).length > 0 || done) sampledMessage = nextMsg
      } else if (frameAnswer) {
        sampledMessage = { content: frameAnswer }
      }
      const visible = Boolean(sampledMessage) || done || prompt_eval_count !== undefined || eval_count !== undefined
      if (visible) {
        const { message: _m, ...restFrame } = parsed.data
        sample(sampledMessage ? { ...restFrame, message: sampledMessage } : restFrame)
      }
    }
    if (frameAnswer) emitAnswer(frameAnswer)
    if (done) {
      return {
        message: { content, ...(reasoning ? { thinking: reasoning } : {}), tool_calls },
        prompt_eval_count,
        eval_count,
      }
    }
  }
  throw new Error('Ollama stream ended before completion.')
}

export function ollama(
  model: string, request: typeof fetch = fetch,
  usage?: (counts: { input: number | null, output: number | null }) => void,
  endpoint = 'http://127.0.0.1:11434/api/chat',
  hooks: ContextHooks & {
    plain?: boolean, delta?: (chunk: string) => void, thinking?: (chunk: string) => void,
    wire?: ModelWireHook, timeouts?: ModelTimeouts,
    think?: boolean, interleavedThinking?: boolean, thinkTagMode?: ThinkTagMode,
  } = {},
): Decide {
  return async context => {
    const {plain,delta,thinking,signal,wire,timeouts,think,interleavedThinking,thinkTagMode} = hooks
    const compileHooks = interleavedThinking ? { ...hooks, reasoningReplay: { enabled: true, model } } : hooks
    const compiled = plain ? null : await compile(context,modelTools(context.enabledTools,context.project,!!context.personal),'ollama',compileHooks)
    const messages = compiled?.messages ?? [{ role: 'user', content: context.task }]
    const options = compiled && { ...(model === 'qwen3:4b-instruct' ? {temperature:0.1} : {}), num_ctx:compiled.report.window,num_predict:compiled.report.outputReserve }
    signal?.throwIfAborted()
    const targetUrl = endpoint.endsWith('/api/chat') ? endpoint : new URL('/api/chat', endpoint).href
    return requestModel(request, targetUrl, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, messages, tools:compiled?.tools, options:options ?? undefined,
        ...(think !== undefined ? { think } : {}),
        stream: Boolean(delta),
      }), signal,
    }, 'ollama', model, wire, async (res, sample, attemptSignal, onChunk) => {
      const activeSignal = attemptSignal ?? signal!
      if (!res.ok) throw new Error('Ollama HTTP ' + res.status)
      const ndjson = delta && res.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      if (sample) sample.format = ndjson ? 'ndjson' : 'json'
      const parsed = ndjson
        ? await readOllamaStream(res, delta, activeSignal, sample?.frame, onChunk, { thinking, thinkTagMode })
        : response.safeParse(await readModelJson(res, activeSignal, onChunk)).data
      activeSignal.throwIfAborted()
      if (!parsed) throw new Error('Expected text or one structured Ollama tool call.')
      const { message: { content: rawContent = '', thinking: nativeThinking = '', tool_calls }, prompt_eval_count, eval_count } = parsed
      let content = rawContent
      let reasoningText = nativeThinking
      if (!ndjson) {
        if (!nativeThinking && rawContent) {
          let splitAnswer = ''
          let splitThought = ''
          const splitter = createThinkSplitter({
            mode: thinkTagMode,
            hasNativeReasoning: () => false,
            onThinking(chunk) { splitThought += chunk },
            onAnswer(chunk) { splitAnswer += chunk },
          })
          splitter.push(rawContent)
          const { unclosed } = splitter.finish()
          if (unclosed) throw new Error('Model reasoning block was not closed.')
          content = splitAnswer
          reasoningText = splitThought
        }
        if (Buffer.byteLength(reasoningText, 'utf8') > modelReasoningLimit) throw new Error('Model reasoning too large.')
        if (Buffer.byteLength(content, 'utf8') > modelTextLimit) throw new Error('Model answer too large.')
        if (sample) {
          const { thinking: _t, content: origContent, ...restMessage } = parsed.message
          const sampledMessage = origContent === undefined ? restMessage : { ...restMessage, content }
          sample.frame({ ...parsed, message: sampledMessage })
        }
      }
      if (prompt_eval_count !== undefined || eval_count !== undefined) {
        usage?.({ input: prompt_eval_count ?? null, output: eval_count ?? null })
      }
      const reasoning = buildReasoningBlock(reasoningText, 'ollama', model)
      const tool = tool_calls?.[0]?.function
      if (tool) {
        if (JSON.stringify(tool.arguments).length > argumentLimit) throw new Error('Tool input too large.')
        return { name: tool.name, args: tool.arguments, ...(reasoning ? { reasoning } : {}) }
      }
      if (!content.trim()) throw new Error('Model returned an empty response.')
      return { answer: content, ...(reasoning ? { reasoning } : {}) }
    }, timeouts)
  }
}

export const fixture = 'function sum(a, b) { return a - b }\n'
const path = 'sum.js'
const script: Call[] = [
  { name: 'load_skill', args: { name: 'fix-js' } },
  { name: 'read_file', args: { path } },
  { name: 'check_js', args: { path, expression: 'sum(2, 3)' } },
  { name: 'edit_file', args: { path, before: 'a - b', after: 'a + b' } },
  { name: 'check_js', args: { path, expression: 'sum(2, 3) === 5 && sum(-2, 2) === 0' } },
]

export const offline: Decide = async ({ turns, enabledTools }) => {
  const last = turns.at(-1)?.result
  if (last && last.status !== 'ok') return { answer: 'Stopped: ' + last.text }
  const planned = enabledTools?.includes('update_plan')
  const delegated = enabledTools?.includes('delegate_agents')
  const plan = (done:boolean) => ({name:'update_plan',args:{revision:done ? 1 : 0,
    items:[{id:'fix',title:'修复并验证 sum.js',status:done?'completed':'in_progress'}]}})
  const updates = turns.filter(t=>t.call.name==='update_plan').length
  if (planned && !updates) return plan(false)
  if (delegated && !turns.some(t=>t.call.name==='delegate_agents')) return {name:'delegate_agents',args:{tasks:[
    {id:'positive',task:'检查正数相加',offlineCheck:'sum(2,3) === 5'},
    {id:'negative',task:'检查负数相消',offlineCheck:'sum(-2,2) === 0'},
  ]}}
  turns = turns.filter(t=>!['update_plan','delegate_agents'].includes(t.call.name))
  const receipt = turns.at(-1)?.result
  if (planned && updates===1 && receipt?.text==='true' && turns.length>=4) return plan(true)
  if (turns.length === 3 && receipt?.text === '5') return script[4]
  if (turns.length === 4 && turns.at(-1)?.call.name === 'check_js') {
    return { answer: receipt?.text === 'true' ? 'Verified existing sum.' : 'Verification failed.' }
  }
  if (turns.length === 3 && receipt?.text !== '-1') return { answer: 'Unexpected baseline.' }
  if (turns.length < script.length) return script[turns.length]
  return { answer: receipt?.text === 'true' ? 'Verified both cases.' : 'Verification failed.' }
}
