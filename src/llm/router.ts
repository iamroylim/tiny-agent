import { z } from 'zod'
import type { Decide } from '../core/runtime.ts'

const candidates = z.array(z.strictObject({
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,119}$/)
    .refine(m => m !== 'offline' && m !== 'openai:' && !m.startsWith('route:')),
  tools: z.boolean(),
  contextWindow: z.int().min(4096).max(1_048_576).optional(),
  maxOutputTokens: z.int().min(256).max(131_072).optional(),
  tokenizer:z.enum(['o200k_base','cl100k_base','utf8']).optional(),
})).min(1).max(4).refine(list => new Set(list.map(c => c.model)).size === list.length)

export type Route = z.infer<typeof candidates>
export type RouteAttempt = {
  model: string, provider: 'openai' | 'ollama', attempt: number,
  outcome: 'started' | 'ok' | 'error' | 'aborted' | 'busy', http?: number, ms?: number,
}

export class NoRoute extends Error {
  name = 'NoRoute'
}

// Only Control reads the deployment's catalogue. A queued run keeps its ordered list.
export function routeFor(model: string, requireTools = false): Route | undefined {
  if (!model.startsWith('route:')) return
  const name = model.slice(6)
  try {
    const routes = JSON.parse(process.env.TINY_ROUTES ?? '{}')
    if (/^[a-zA-Z0-9_-]{1,64}$/.test(name) && Object.hasOwn(routes, name)) {
      const parsed = candidates.safeParse(routes[name])
      if (parsed.success && (!requireTools || parsed.data.some(c => c.tools))) return parsed.data
    }
  } catch { /* Never include the raw deployment configuration in errors. */ }
  throw new NoRoute('Invalid local model route.')
}

export type Routing = {
  route?: Route
  plain?: boolean
  signal?: AbortSignal
  record?: (attempts: RouteAttempt[]) => Promise<void>
}

export function routed(hooks: Routing, request: typeof fetch,
  adapter: (model: string, signal: AbortSignal, send: typeof fetch) => Decide): Decide {
  const list = candidates.safeParse(hooks.route)
  const eligible = list.success ? list.data.filter(c => hooks.plain || c.tools).slice(0, 2) : []
  return async context => {
    if (!eligible.length) throw new NoRoute('No eligible local model.')
    const deadline = AbortSignal.timeout(120_000)
    const signal = hooks.signal ? AbortSignal.any([hooks.signal, deadline]) : deadline
    const attempts: RouteAttempt[] = []
    for (const { model } of eligible) {
      signal.throwIfAborted()
      const entry: RouteAttempt = {
        model, provider: model.startsWith('openai:') ? 'openai' : 'ollama',
        attempt: attempts.length + 1, outcome: 'started',
      }
      attempts.push(entry)
      await hooks.record?.(attempts)
      const start = Date.now()
      const send: typeof fetch = async (url, init) => {
        const res = await request(url, init)
        if (res.redirected) throw new Error('Model endpoint redirected.')
        entry.http = res.status
        if (!res.ok) void res.body?.cancel().catch(() => {})
        return res
      }
      try {
        signal.throwIfAborted()
        const decision = await adapter(model, signal, send)(context)
        signal.throwIfAborted()
        entry.outcome = 'ok'
        return decision
      } catch (error) {
        // Only an explicit busy response can switch providers. A broken 200 stream may already be visible.
        const busy = entry.http === 429 || entry.http === 503
        entry.outcome = signal.aborted ? 'aborted' : busy ? 'busy' : 'error'
        if (signal.aborted || !busy || attempts.length === eligible.length) throw error
      } finally {
        entry.ms = Date.now() - start
        await hooks.record?.(attempts)
      }
    }
    throw new NoRoute('No eligible local model.')
  }
}
