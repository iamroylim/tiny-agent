export type ReasoningProvider = 'openai' | 'ollama' | 'anthropic'

export type ReasoningBlock = {
  text: string
  provider?: ReasoningProvider
  model?: string
  signature?: string
  redacted?: boolean
}

export type ThinkTagMode = 'auto' | 'off'
export type ReasoningEffort = 'low' | 'medium' | 'high'

export const modelReasoningLimit = 262_144

const OPEN_TAG = '<think>'
const CLOSE_TAG = '</think>'
const MAX_LEADING_WS = 64

function trailingPrefixLength(text: string, tag: string): number {
  const max = Math.min(text.length, tag.length - 1)
  for (let len = max; len > 0; len--) {
    if (text.endsWith(tag.slice(0, len))) return len
  }
  return 0
}

/**
 * Streaming splitter for models that inline `<think>...</think>` inside `content`.
 * Only activates when no native structured reasoning field has been seen and the
 * response begins with `<think>` (ignoring short leading whitespace), so `<think>`
 * mentioned inside prose or code is never stripped.
 */
export function createThinkSplitter(options: {
  mode?: ThinkTagMode
  hasNativeReasoning: () => boolean
  onThinking: (chunk: string) => void
  onAnswer: (chunk: string) => void
}) {
  const mode = options.mode ?? 'auto'
  let state: 'start' | 'thinking' | 'after-close' | 'answer' = mode === 'off' ? 'answer' : 'start'
  let buf = ''
  let unclosed = false

  function consumeAfterClose(chunk: string) {
    const rest = chunk.replace(/^[\r\n]+/, '')
    if (!rest) return
    state = 'answer'
    options.onAnswer(rest)
  }

  function drainThinking() {
    const closeIdx = buf.indexOf(CLOSE_TAG)
    if (closeIdx >= 0) {
      const thought = buf.slice(0, closeIdx)
      if (thought) options.onThinking(thought)
      const rest = buf.slice(closeIdx + CLOSE_TAG.length)
      buf = ''
      state = 'after-close'
      if (rest) consumeAfterClose(rest)
      return
    }
    const hold = trailingPrefixLength(buf, CLOSE_TAG)
    const safe = buf.slice(0, buf.length - hold)
    if (safe) {
      options.onThinking(safe)
      buf = buf.slice(buf.length - hold)
    }
  }

  function push(chunk: string) {
    if (!chunk) return
    if (state === 'answer') {
      options.onAnswer(chunk)
      return
    }
    if (state === 'after-close') {
      consumeAfterClose(chunk)
      return
    }
    if (state === 'start') {
      if (options.hasNativeReasoning()) {
        state = 'answer'
        const flush = buf + chunk
        buf = ''
        if (flush) options.onAnswer(flush)
        return
      }
      buf += chunk
      const trimmed = buf.trimStart()
      const wsLen = buf.length - trimmed.length
      if (wsLen > MAX_LEADING_WS) {
        state = 'answer'
        const flush = buf
        buf = ''
        options.onAnswer(flush)
        return
      }
      if (!trimmed) return
      if (trimmed.startsWith(OPEN_TAG)) {
        buf = trimmed.slice(OPEN_TAG.length)
        state = 'thinking'
        drainThinking()
        return
      }
      if (OPEN_TAG.startsWith(trimmed)) return
      state = 'answer'
      const flush = buf
      buf = ''
      options.onAnswer(flush)
      return
    }
    buf += chunk
    drainThinking()
  }

  function finish() {
    if (state === 'start') {
      state = 'answer'
      const flush = buf
      buf = ''
      if (flush) options.onAnswer(flush)
      return { unclosed: false }
    }
    if (state === 'thinking') {
      unclosed = true
      const flush = buf
      buf = ''
      if (flush) options.onThinking(flush)
      return { unclosed: true }
    }
    return { unclosed }
  }

  return { push, finish }
}

export function buildReasoningBlock(
  text: string,
  provider: ReasoningProvider,
  model: string,
  extra?: Pick<ReasoningBlock, 'signature' | 'redacted'>,
): ReasoningBlock | undefined {
  if (!text && !extra?.signature && !extra?.redacted) return undefined
  return {
    text,
    provider,
    model,
    ...(extra?.signature ? { signature: extra.signature } : {}),
    ...(extra?.redacted ? { redacted: true } : {}),
  }
}

export function utf8Delta(prev: string, chunk: string): number {
  let bytes = Buffer.byteLength(chunk, 'utf8')
  if (prev.length > 0 && chunk.length > 0) {
    const last = prev.charCodeAt(prev.length - 1)
    const first = chunk.charCodeAt(0)
    if (last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff) bytes -= 2
  }
  return bytes
}

export function stripMessageReasoning<T>(messages: T[]): T[] {
  return messages.map(m => {
    if (!m || typeof m !== 'object') return m
    const { reasoning_content: _rc, reasoning: _r, thinking: _t, ...rest } = m as Record<string, unknown>
    return rest as T
  })
}
