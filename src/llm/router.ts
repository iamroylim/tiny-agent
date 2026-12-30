import { z } from 'zod'
import type { Decide } from '../core/runtime.ts'
import { resolveTimeouts, type ModelTimeouts } from './model.ts'

const candidates = z.array(z.strictObject({
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,119}$/)
    .refine(m => m !== 'offline' && m !== 'openai:' && !m.startsWith('route:')),
  tools: z.boolean(),
  contextWindow: z.int().min(4096).max(1_048_576).optional(),
  maxOutputTokens: z.int().min(256).max(131_072).optional(),
  tokenizer:z.enum(['o200k_base','cl100k_base','utf8']).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
  think: z.boolean().optional(),
  interleavedThinking: z.boolean().optional(),
  thinkTagMode: z.enum(['auto', 'off']).optional(),
})).min(1).max(4).refine(list => new Set(list.map(c => c.model)).size === list.length)

export type Route = z.infer<typeof candidates>
export type RouteAttempt = {
  model: string, provider: 'openai' | 'ollama', attempt: number,
  outcome: 'started' | 'ok' | 'error' | 'aborted' | 'busy', http?: number, ms?: number,
  retryAfterMs?: number, skipped?: string[],
}

export class NoRoute extends Error {
  name = 'NoRoute'
}

export class RouteCoolingError extends Error {
  name = 'RouteCoolingError'
  readonly retryAfterMs: number
  constructor(retryAfterMs: number) {
    super(`All route candidates are cooling down; retry after ${retryAfterMs} ms.`)
    this.retryAfterMs = retryAfterMs
  }
}

const months: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
}
const imfDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const rfc850Date = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const asctimeDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: (\d)|(\d{2})) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/

function parseUtcCalendar(year: number, monthName: string, day: number, hh: number, mm: number, ss: number): number | undefined {
  const month = months[monthName]
  if (month === undefined || day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 59) return undefined
  const ts = Date.UTC(year, month, day, hh, mm, ss)
  const check = new Date(ts)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day) return undefined
  return ts
}

// RFC 9110 §10.2.3 & §5.6.7: integer delay-seconds or strict UTC HTTP-date, without mixing cooldown policy caps.
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (!trimmed) return undefined
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined
  }
  let timestamp: number | undefined
  let m = imfDate.exec(trimmed)
  if (m) {
    timestamp = parseUtcCalendar(Number(m[3]), m[2], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
  } else if ((m = rfc850Date.exec(trimmed))) {
    const cur = new Date(now)
    const curYear = cur.getUTCFullYear()
    const baseYear = Math.floor(curYear / 100) * 100 + Number(m[3])
    const plus50 = Date.UTC(curYear + 50, cur.getUTCMonth(), cur.getUTCDate(),
      cur.getUTCHours(), cur.getUTCMinutes(), cur.getUTCSeconds(), cur.getUTCMilliseconds())
    const minus50 = Date.UTC(curYear - 50, cur.getUTCMonth(), cur.getUTCDate(),
      cur.getUTCHours(), cur.getUTCMinutes(), cur.getUTCSeconds(), cur.getUTCMilliseconds())
    let candidate = parseUtcCalendar(baseYear, m[2], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
    if (candidate !== undefined && candidate > plus50) {
      candidate = parseUtcCalendar(baseYear - 100, m[2], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
    } else if (candidate !== undefined && candidate < minus50) {
      candidate = parseUtcCalendar(baseYear + 100, m[2], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
    }
    timestamp = candidate
  } else if ((m = asctimeDate.exec(trimmed))) {
    timestamp = parseUtcCalendar(Number(m[7]), m[1], Number(m[2] ?? m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
  }
  if (timestamp === undefined) return undefined
  return Math.max(0, Math.ceil(timestamp - now))
}

export type BreakerOptions = {
  threshold?: number
  cooldownMs?: number
  maxCooldownMs?: number
  now?: () => number
  random?: () => number
}

export class RouteBreaker {
  private readonly threshold: number
  private readonly cooldownMs: number
  readonly maxCooldownMs: number
  readonly now: () => number
  private readonly random: () => number
  private nextVersion = 1
  private readonly state = new Map<string, { consecutiveBusy: number, openUntil: number, version: number }>()

  constructor(options: BreakerOptions = {}) {
    this.threshold = Math.max(1, Math.floor(options.threshold ?? 2))
    this.cooldownMs = Math.max(100, Math.floor(options.cooldownMs ?? 30_000))
    this.maxCooldownMs = Math.max(this.cooldownMs, Math.floor(options.maxCooldownMs ?? 120_000))
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
  }

  snapshot(model: string): number {
    return this.state.get(model)?.version ?? 0
  }

  cooldownRemaining(model: string): number {
    const entry = this.state.get(model)
    if (!entry) return 0
    return Math.max(0, entry.openUntil - this.now())
  }

  recordSuccess(model: string, observedVersion?: number): void {
    const entry = this.state.get(model)
    if (!entry) return
    if (observedVersion !== undefined && entry.version !== observedVersion) return
    this.state.delete(model)
  }

  recordBusy(model: string, retryAfterMs?: number): number {
    const prev = this.state.get(model) ?? { consecutiveBusy: 0, openUntil: 0, version: 0 }
    const consecutiveBusy = prev.consecutiveBusy + 1
    let delay = 0
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      delay = Math.min(this.maxCooldownMs, Math.max(100, Math.ceil(retryAfterMs)))
    } else if (consecutiveBusy >= this.threshold) {
      const base = Math.min(this.maxCooldownMs, this.cooldownMs * 2 ** (consecutiveBusy - this.threshold))
      delay = Math.min(this.maxCooldownMs, Math.max(100, Math.round(base * (0.85 + 0.3 * this.random()))))
    }
    const openUntil = delay > 0 ? Math.max(prev.openUntil, this.now() + delay) : prev.openUntil
    this.state.set(model, { consecutiveBusy, openUntil, version: this.nextVersion++ })
    return delay
  }

  select(list: Route, maxAttempts = 2): { selected: Route, skipped: string[], retryAfterMs: number } {
    const healthy: Route = []
    const skipped: string[] = []
    for (const candidate of list) {
      if (this.cooldownRemaining(candidate.model) > 0) {
        skipped.push(candidate.model)
      } else {
        healthy.push(candidate)
        if (healthy.length === maxAttempts) break
      }
    }
    if (healthy.length) return { selected: healthy, skipped, retryAfterMs: 0 }
    const retryAfterMs = Math.min(...list.map(c => this.cooldownRemaining(c.model)))
    return { selected: [], skipped: list.map(c => c.model), retryAfterMs }
  }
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
  breaker?: RouteBreaker
  timeouts?: ModelTimeouts
  onRequest?: () => void | Promise<void>
  record?: (attempts: RouteAttempt[]) => Promise<void>
}

export function routed(hooks: Routing, request: typeof fetch,
  adapter: (model: string, signal: AbortSignal, send: typeof fetch) => Decide): Decide {
  const list = candidates.safeParse(hooks.route)
  const pool = list.success ? list.data.filter(c => hooks.plain || c.tools) : []
  return async context => {
    if (!pool.length) throw new NoRoute('No eligible local model.')
    const deadline = AbortSignal.timeout(resolveTimeouts(hooks.timeouts).totalMs)
    const signal = hooks.signal ? AbortSignal.any([hooks.signal, deadline]) : deadline
    const attempts: RouteAttempt[] = []
    const tried = new Set<string>()
    let httpAttempts = 0
    let lastError: unknown
    const minPoolCooldown = () => hooks.breaker
      ? Math.min(...pool.map(c => hooks.breaker!.cooldownRemaining(c.model)))
      : 0
    while (httpAttempts < 2) {
      const remaining = pool.filter(c => !tried.has(c.model))
      if (!remaining.length) break
      const pick = hooks.breaker
        ? hooks.breaker.select(remaining, 1)
        : { selected: [remaining[0]], skipped: [] as string[], retryAfterMs: 0 }
      if (!pick.selected.length) {
        if (httpAttempts === 0) throw new RouteCoolingError(minPoolCooldown())
        throw lastError ?? new RouteCoolingError(minPoolCooldown())
      }
      const { model } = pick.selected[0]
      tried.add(model)
      signal.throwIfAborted()
      let observedVersion = hooks.breaker?.snapshot(model)
      const entry: RouteAttempt = {
        model, provider: model.startsWith('openai:') ? 'openai' : 'ollama',
        attempt: attempts.length + 1, outcome: 'started',
        ...(pick.skipped.length ? { skipped: pick.skipped } : {}),
      }
      attempts.push(entry)
      await hooks.record?.(attempts)
      const start = Date.now()
      let retryAfterHeader: string | null = null
      const send: typeof fetch = async (url, init) => {
        // Re-check immediately before network dispatch in case a concurrent attempt opened cooldown during record/compile.
        const cooling = hooks.breaker?.cooldownRemaining(model) ?? 0
        if (cooling > 0) throw new RouteCoolingError(cooling)
        signal.throwIfAborted()
        // Reserve the budget slot only after confirming the candidate will actually be dispatched.
        await hooks.onRequest?.()
        observedVersion = hooks.breaker?.snapshot(model)
        httpAttempts++
        const res = await request(url, init)
        if (res.redirected) throw new Error('Model endpoint redirected.')
        entry.http = res.status
        if (res.status === 429 || res.status === 503) retryAfterHeader = res.headers.get('retry-after')
        if (!res.ok) void res.body?.cancel().catch(() => {})
        return res
      }
      try {
        signal.throwIfAborted()
        const decision = await adapter(model, signal, send)(context)
        signal.throwIfAborted()
        entry.outcome = 'ok'
        hooks.breaker?.recordSuccess(model, observedVersion)
        return decision
      } catch (error) {
        const cooledBeforeSend = error instanceof RouteCoolingError
        if (!cooledBeforeSend || lastError === undefined) lastError = error
        // Only an explicit busy response can switch providers. A broken 200 stream may already be visible.
        const busy = entry.http === 429 || entry.http === 503
        entry.outcome = signal.aborted ? 'aborted' : (busy || cooledBeforeSend) ? 'busy' : 'error'
        if (busy) {
          const retryAfterMs = parseRetryAfter(retryAfterHeader, hooks.breaker?.now())
          if (retryAfterMs !== undefined) entry.retryAfterMs = retryAfterMs
          hooks.breaker?.recordBusy(model, retryAfterMs)
        }
        if (signal.aborted || (!busy && !cooledBeforeSend) || httpAttempts >= 2) throw error
      } finally {
        entry.ms = Date.now() - start
        await hooks.record?.(attempts)
      }
    }
    if (httpAttempts === 0 && lastError instanceof RouteCoolingError) {
      throw new RouteCoolingError(minPoolCooldown())
    }
    if (lastError !== undefined) throw lastError
    throw new NoRoute('No eligible local model.')
  }
}
