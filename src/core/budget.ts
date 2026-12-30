import type { BudgetPolicy } from '../control/settings.ts'
import type { Usage } from '../llm/gateway.ts'
import type { BudgetUsage } from './runtime.ts'

export class BudgetExceededError extends Error {
  name = 'BudgetExceededError'
}

export class RunBudget {
  private readonly usage: BudgetUsage
  private readonly limits: BudgetPolicy
  private readonly baseElapsedMs: number
  private readonly startedAt: number

  constructor(limits: BudgetPolicy, initial?: BudgetUsage, startedAt = Date.now()) {
    this.limits = limits
    this.baseElapsedMs = initial?.elapsedMs ?? 0
    this.usage = initial
      ? {
          calls: initial.calls,
          inputTokens: initial.inputTokens,
          outputTokens: initial.outputTokens,
          totalTokens: initial.totalTokens,
          elapsedMs: this.baseElapsedMs,
        }
      : { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, elapsedMs: 0 }
    this.startedAt = startedAt
  }

  elapsedMs(now = Date.now()): number {
    return this.baseElapsedMs + Math.max(0, now - this.startedAt)
  }

  exceeded(now = Date.now()): string | undefined {
    if (this.usage.calls >= this.limits.maxTotalCalls) {
      return `Reached the ${this.limits.maxTotalCalls}-call run budget.`
    }
    if (this.usage.totalTokens >= this.limits.maxTotalTokens) {
      return `Reached the ${this.limits.maxTotalTokens}-token run budget.`
    }
    if (this.elapsedMs(now) >= this.limits.maxWallMs) {
      return `Reached the ${Math.round(this.limits.maxWallMs / 1000)}s wall-clock run budget.`
    }
    return undefined
  }

  reserveCall(now = Date.now()): { ok: true } | { ok: false, reason: string } {
    const reason = this.exceeded(now)
    if (reason) return { ok: false, reason }
    this.usage.calls++
    return { ok: true }
  }

  recordUsage(counts?: Usage): void {
    if (!counts) return
    const input = counts.input ?? 0
    const output = counts.output ?? 0
    this.usage.inputTokens += input
    this.usage.outputTokens += output
    this.usage.totalTokens += input + output
  }

  reconcile(extra: { calls: number, inputTokens: number, outputTokens: number, totalTokens: number }): void {
    this.usage.calls += extra.calls
    this.usage.inputTokens += extra.inputTokens
    this.usage.outputTokens += extra.outputTokens
    this.usage.totalTokens += extra.totalTokens
  }

  remainingWallMs(now = Date.now()): number {
    return Math.max(0, this.limits.maxWallMs - this.elapsedMs(now))
  }

  snapshot(now = Date.now()): BudgetUsage {
    return { ...this.usage, elapsedMs: this.elapsedMs(now) }
  }
}
