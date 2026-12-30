import { z } from 'zod'
import { argumentLimit, modelTextLimit, modelTextChunks, parseModelJson } from './model.ts'
import { createThinkSplitter, modelReasoningLimit, utf8Delta, type ThinkTagMode } from './reasoning.ts'

const tokenCount = z.number().int().nonnegative().optional().catch(undefined)
export const openAIUsage = z.object({
  prompt_tokens: tokenCount, completion_tokens: tokenCount, total_tokens: tokenCount,
  prompt_tokens_details: z.object({ cached_tokens: tokenCount }).optional().catch(undefined),
  completion_tokens_details: z.object({ reasoning_tokens: tokenCount }).optional().catch(undefined),
  cache_read_input_tokens: tokenCount,
}).optional().catch(undefined)

export function extractCachedTokens(usage: z.infer<typeof openAIUsage>): number | undefined {
  return usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens
}

export function extractReasoningTokens(usage: z.infer<typeof openAIUsage>): number | undefined {
  return usage?.completion_tokens_details?.reasoning_tokens
}

const toolDelta = z.object({
  index: z.literal(0),
  id: z.string().optional(),
  type: z.literal('function').optional(),
  function: z.object({ name: z.string().optional(), arguments: z.string().optional() }).optional(),
})
const frame = z.object({
  choices: z.array(z.object({
    index: z.literal(0).optional(),
    finish_reason: z.string().nullish(),
    delta: z.object({
      content: z.string().nullish(),
      reasoning_content: z.string().nullish(),
      reasoning: z.string().nullish(),
      tool_calls: z.array(toolDelta).max(1).nullish(),
    }).nullish(),
  })).max(1),
  usage: z.unknown().optional(),
  error: z.null().optional(),
})

async function* events(res: Response, signal: AbortSignal, onChunk?: () => void) {
  let pending = ''
  let skipLineFeed = false
  let type = ''
  let data: string[] = []
  for await (const text of modelTextChunks(res, signal, onChunk)) {
    if (!text) continue
    // A CR ends the line even when the optional LF arrives in a later chunk.
    const chunk = skipLineFeed && text.startsWith('\n') ? text.slice(1) : text
    skipLineFeed = text.endsWith('\r')
    let start = 0
    for (const end of chunk.matchAll(/\r\n?|\n/g)) {
      const line = pending + chunk.slice(start, end.index)
      start = end.index + end[0].length
      pending = ''
      if (!line) {
        if (data.length) yield { type, data: data.join('\n') }
        type = ''
        data = []
        continue
      }
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'data') data.push(value)
      if (field === 'event') type = value
    }
    pending += chunk.slice(start)
  }
}

type Tool = { id: string, type?: 'function', function: { name: string, arguments: string } }

export async function readOpenAIStream(
  res: Response, delta: (chunk: string) => void, signal: AbortSignal,
  sample?: (value: unknown) => void, onChunk?: () => void,
  options?: { thinking?: (chunk: string) => void, thinkTagMode?: ThinkTagMode },
) {
  let content = ''
  let contentBytes = 0
  let reasoning = ''
  let reasoningBytes = 0
  let sawNativeReasoning = false
  let finishReason: string | undefined
  let tool: Tool | undefined
  let usage: unknown
  let frameAnswer = ''
  let frameThought = ''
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
    hasNativeReasoning: () => sawNativeReasoning,
    onThinking(chunk) { frameThought += chunk },
    onAnswer(chunk) { frameAnswer += chunk },
  })
  for await (const event of events(res, signal, onChunk)) {
    signal.throwIfAborted()
    if (event.type === 'error') throw new Error('OpenAI-compatible stream error.')
    if (event.data.trim() === '[DONE]') {
      frameAnswer = ''
      frameThought = ''
      const { unclosed } = splitter.finish()
      if (frameThought) emitThinking(frameThought)
      if (unclosed) throw new Error('Model reasoning block was not closed.')
      if (frameAnswer) {
        acceptAnswer(frameAnswer)
        sample?.({ choices: [{ index: 0, delta: { content: frameAnswer }, finish_reason: null }] })
        emitAnswer(frameAnswer)
      }
      sample?.('[DONE]')
      return {
        choices: [{
          finish_reason: finishReason,
          message: {
            content,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            tool_calls: tool ? [tool] : [],
          },
        }],
        usage,
      }
    }

    const parsed = frame.safeParse(parseModelJson(event.data))
    if (!parsed.success) throw new Error('Invalid OpenAI-compatible stream frame.')
    if (parsed.data.usage != null) usage = parsed.data.usage
    const choice = parsed.data.choices[0]
    if (!choice) {
      if (sample) {
        const counts = openAIUsage.parse(parsed.data.usage)
        if (counts) sample({ choices: [], usage: counts })
      }
      continue
    }
    if (finishReason !== undefined || (!choice.delta && choice.finish_reason == null)) {
      throw new Error('Invalid OpenAI-compatible stream frame.')
    }
    finishReason = choice.finish_reason ?? undefined
    if (finishReason === 'error') throw new Error('OpenAI-compatible stream error.')
    if (finishReason === 'length' || finishReason === 'content_filter') {
      throw new Error('OpenAI-compatible response was incomplete.')
    }

    const fragment = choice.delta?.tool_calls?.[0]
    if (fragment) {
      tool ??= { id: '', function: { name: '', arguments: '' } }
      tool.type ??= fragment.type
      tool.id += fragment.id ?? ''
      tool.function.name += fragment.function?.name ?? ''
      tool.function.arguments += fragment.function?.arguments ?? ''
      if (tool.id.length > 256 || tool.function.name.length > 64 || tool.function.arguments.length > argumentLimit) {
        throw new Error('OpenAI-compatible tool call too large.')
      }
    }
    const nativeThought = choice.delta?.reasoning_content || choice.delta?.reasoning || ''
    if (nativeThought) {
      sawNativeReasoning = true
      emitThinking(nativeThought)
    }
    frameAnswer = ''
    frameThought = ''
    const text = choice.delta?.content
    if (text) splitter.push(text)
    if (frameThought) emitThinking(frameThought)
    if (frameAnswer) acceptAnswer(frameAnswer)
    if (sample) {
      const counts = openAIUsage.parse(parsed.data.usage)
      const hasContent = frameAnswer.length > 0 || text === ''
      const visible = hasContent || Boolean(choice.delta?.tool_calls?.length) || choice.finish_reason != null
      if (visible || counts) {
        const allowlisted = parsed.data.choices.map(c => {
          if (!c.delta) return c
          const { reasoning_content: _rc, reasoning: _r, content: _c, ...restDelta } = c.delta
          return { ...c, delta: hasContent ? { ...restDelta, content: frameAnswer } : restDelta }
        })
        sample({ choices: allowlisted, ...(counts && { usage: counts }) })
      }
    }
    if (frameAnswer) emitAnswer(frameAnswer)
  }
  throw new Error('OpenAI-compatible stream ended before completion.')
}
