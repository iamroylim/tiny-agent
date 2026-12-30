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
  options?: {
    thinking?: (chunk: string) => void
    thinkTagMode?: ThinkTagMode
    onUsage?: (usage: z.infer<typeof openAIUsage>) => void
  },
) {
  let content = ''
  let contentBytes = 0
  let reasoning = ''
  let reasoningBytes = 0
  let sawNativeReasoning = false
  let finishReason: string | undefined
  let tool: Tool | undefined
  let usage: z.infer<typeof openAIUsage>
  let usageReported = false
  let deferredError: Error | undefined
  let frameAnswer = ''
  let frameThought = ''
  const hasUsageCounts = (u: z.infer<typeof openAIUsage>) => Boolean(
    u && (u.prompt_tokens !== undefined || u.completion_tokens !== undefined || u.total_tokens !== undefined
      || extractCachedTokens(u) !== undefined || extractReasoningTokens(u) !== undefined),
  )
  const captureUsage = (candidate: unknown) => {
    const parsedUsage = openAIUsage.parse(candidate)
    if (!hasUsageCounts(parsedUsage)) return
    const mergedCached = extractCachedTokens(parsedUsage) ?? extractCachedTokens(usage)
    const mergedReasoning = extractReasoningTokens(parsedUsage) ?? extractReasoningTokens(usage)
    usage = {
      prompt_tokens: parsedUsage?.prompt_tokens ?? usage?.prompt_tokens,
      completion_tokens: parsedUsage?.completion_tokens ?? usage?.completion_tokens,
      total_tokens: parsedUsage?.total_tokens ?? usage?.total_tokens,
      ...(mergedCached !== undefined ? { prompt_tokens_details: { cached_tokens: mergedCached } } : {}),
      ...(mergedReasoning !== undefined ? { completion_tokens_details: { reasoning_tokens: mergedReasoning } } : {}),
    }
  }
  const reportFailureUsage = () => {
    if (usageReported || signal.aborted || !hasUsageCounts(usage)) return
    usageReported = true
    options?.onUsage?.(usage)
  }
  const emitThinking = (chunk: string): boolean => {
    const nextBytes = reasoningBytes + utf8Delta(reasoning, chunk)
    if (nextBytes > modelReasoningLimit) {
      deferredError ??= new Error('Model reasoning too large.')
      return false
    }
    reasoningBytes = nextBytes
    reasoning += chunk
    options?.thinking?.(chunk)
    signal.throwIfAborted()
    return true
  }
  const acceptAnswer = (chunk: string): boolean => {
    const nextBytes = contentBytes + utf8Delta(content, chunk)
    if (nextBytes > modelTextLimit) {
      deferredError ??= new Error('Model answer too large.')
      return false
    }
    contentBytes = nextBytes
    content += chunk
    return true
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
  let succeeded = false
  try {
    for await (const event of events(res, signal, onChunk)) {
      signal.throwIfAborted()
      if (event.type !== 'error' && event.data.trim() === '[DONE]') {
        if (deferredError) throw deferredError
        if (finishReason === 'length' || finishReason === 'content_filter') {
          throw new Error('OpenAI-compatible response was incomplete.')
        }
        frameAnswer = ''
        frameThought = ''
        const { unclosed } = splitter.finish()
        if (frameThought && !emitThinking(frameThought)) throw deferredError!
        if (unclosed) throw new Error('Model reasoning block was not closed.')
        if (frameAnswer) {
          if (!acceptAnswer(frameAnswer)) throw deferredError!
          sample?.({ choices: [{ index: 0, delta: { content: frameAnswer }, finish_reason: null }] })
          emitAnswer(frameAnswer)
        }
        sample?.('[DONE]')
        succeeded = true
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

      const rawEvent = parseModelJson(event.data)
      // Extract valid usage before error/schema checks and retain the last valid counts.
      if (rawEvent && typeof rawEvent === 'object' && 'usage' in rawEvent && rawEvent.usage != null) {
        captureUsage(rawEvent.usage)
      }
      if (event.type === 'error') {
        deferredError ??= new Error('OpenAI-compatible stream error.')
        continue
      }
      if (deferredError) continue

      const parsed = frame.safeParse(rawEvent)
      if (!parsed.success) {
        deferredError = new Error('Invalid OpenAI-compatible stream frame.')
        continue
      }
      const choice = parsed.data.choices[0]
      if (!choice) {
        if (sample) {
          const counts = openAIUsage.parse(parsed.data.usage)
          if (counts) sample({ choices: [], usage: counts })
        }
        continue
      }
      if (finishReason !== undefined || (!choice.delta && choice.finish_reason == null)) {
        deferredError = new Error('Invalid OpenAI-compatible stream frame.')
        continue
      }
      finishReason = choice.finish_reason ?? undefined
      if (finishReason === 'error') {
        deferredError ??= new Error('OpenAI-compatible stream error.')
        continue
      }
      if (finishReason === 'length' || finishReason === 'content_filter') {
        // Continue reading only trailing usage/done frames so billed tokens on truncated streams are still captured.
        deferredError ??= new Error('OpenAI-compatible response was incomplete.')
        continue
      }

      const fragment = choice.delta?.tool_calls?.[0]
      if (fragment) {
        tool ??= { id: '', function: { name: '', arguments: '' } }
        tool.type ??= fragment.type
        tool.id += fragment.id ?? ''
        tool.function.name += fragment.function?.name ?? ''
        tool.function.arguments += fragment.function?.arguments ?? ''
        if (tool.id.length > 256 || tool.function.name.length > 64 || tool.function.arguments.length > argumentLimit) {
          // Stop accumulating tool bytes and drain bounded trailing frames for final usage before rejecting.
          deferredError = new Error('OpenAI-compatible tool call too large.')
          continue
        }
      }
      const nativeThought = choice.delta?.reasoning_content || choice.delta?.reasoning || ''
      if (nativeThought) {
        sawNativeReasoning = true
        if (!emitThinking(nativeThought)) continue
      }
      frameAnswer = ''
      frameThought = ''
      const text = choice.delta?.content
      if (text) splitter.push(text)
      if (frameThought && !emitThinking(frameThought)) continue
      if (frameAnswer && !acceptAnswer(frameAnswer)) continue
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
    signal.throwIfAborted()
    throw deferredError ?? new Error('OpenAI-compatible stream ended before completion.')
  } finally {
    if (!succeeded) reportFailureUsage()
  }
}
