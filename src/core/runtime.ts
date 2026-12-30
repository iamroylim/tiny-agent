import { randomUUID } from 'node:crypto'
import type { Compaction, Message } from './context.ts'
import type { ProjectGuidance } from '../domains/project/guidance.ts'
import type { PersonalContext } from '../domains/personal/agent.ts'
import type { ReasoningBlock } from '../llm/reasoning.ts'

export type { ReasoningBlock }
export type Call = { name: string, args: Record<string, unknown> }
export type Decision = (Call | { answer: string }) & { reasoning?: ReasoningBlock }
export type Result = { status: 'ok' | 'denied' | 'error' | 'interrupted', text: string, editDigest?: string }
type Pending = { id: string, call: Call, reasoning?: ReasoningBlock }
export type Turn = Pending & { result: Result }
export type VerificationStatus = 'passed' | 'failed' | 'unverified' | 'not_required'
export type VerificationCheck = {
  name: string
  passed: boolean
  exitCode?: number
  output?: string
}
export type VerificationReport = {
  status: VerificationStatus
  kind: 'exercise-review' | 'project-checks' | 'personal-receipt' | 'none'
  summary: string
  checks: VerificationCheck[]
  checkedAt: string
  reviewSpanId?: string
}
export type BudgetUsage = {
  calls: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  elapsedMs?: number
}
export type RunFeedback = { step: number, message: string }
export type Run = {
  id: string
  task: string
  model: string
  memory: string
  steps: number
  turns: Turn[]
  compaction?: Compaction
  projectGuidance?: ProjectGuidance
  feedback?: RunFeedback[]
  repairAttempts?: number
  budget?: BudgetUsage
  verification?: VerificationReport
  publishable?: boolean
  pending?: Pending
  end?: { reason: 'done' | 'repeat' | 'stalled' | 'budget', answer: string, reasoning?: ReasoningBlock }
}
export type Decide = (context: Pick<Run, 'task' | 'memory' | 'turns'> & {
  history?: Message[], sources?: {id:number,title:string,text:string}[], personal?: PersonalContext,
  project?: boolean, projectReferences?: string[], feedback?: RunFeedback[],
  summary?: string, systemPrompt?: string, enabledTools?: string[]
}) => Promise<Decision>
export type Execute = (call: Call) => Promise<Result>
export type Event = {
  type: 'model' | 'tool' | 'stop'
  step: number
  status: string
  callId?: string
  tool?: string
  ms?: number
}
export type LoopPoint = 'reserve' | 'recover' | 'compare' | 'pending' | 'result' | 'saved' | 'stop'
export type Journal = {
  observe?(point:LoopPoint, locals?:Record<string,unknown>): Promise<void>
  save(run: Run): void | Promise<void>
  trace(id: string, event: Event): void | Promise<void>
}

export function startRun(task: string, model: string, memory = ''): Run {
  return { id: randomUUID(), task, model, memory, steps: 0, turns: [] }
}

function signature({ name, args }: Call) {
  return JSON.stringify([name,args], (_,value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b)))
  })
}

export const defaultLimits = { maxSteps: 12, repeatLimit: 3, stallLimit: 3 }

export type BeforeFinishDecision =
  | { accept: true, answer?: string }
  | { accept: false, feedback: string }
  | { accept: false, finalAnswer: string }

export type LoopLimits = typeof defaultLimits & {
  returnDirect?: string[]
  budgetExceeded?: () => string | undefined
  beforeFinish?: (answer: string, run: Run) => Promise<BeforeFinishDecision>
}

const workspaceWriteTools = new Set(['edit_file', 'write_file', 'delete_file', 'rename_file'])

function normalizeCheckOutput(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(/\(\d+(?:\.\d+)?\s*m?s\)/gi, '(time)')
    .replace(/(?:duration_ms|elapsed_ms)[:\s]+\d+(?:\.\d+)?/gi, 'duration_ms')
    .trim()
}

export function progress(turns: Turn[]) {
  const seen = new Set<string>()
  let count = 0
  let workspaceVersion = 'initial'
  for (const { call, result } of turns) {
    // Equal booleans, empty searches, and distinct project checks can represent distinct evidence.
    const check = result.status !== 'ok' ? null
      : call.name === 'check_js' ? ['check_js', call.args.path, String(call.args.expression).trim()]
      : call.name === 'search_files' ? ['search_files', call.args.path ?? '.', String(call.args.query ?? '')]
      : call.name === 'run_shell' ? ['run_shell', String(call.args.command ?? '').trim()]
      : null
    // Workspace write receipts are constant even when the resulting file version changes.
    let evidence: string
    if (result.status === 'ok' && result.editDigest) {
      workspaceVersion = result.editDigest
      if (workspaceWriteTools.has(call.name)) {
        const target = call.args.path ?? [call.args.from ?? null, call.args.to ?? null]
        evidence = JSON.stringify(['workspace_write', target, result.editDigest])
      } else {
        evidence = JSON.stringify([check ?? call.name, result.editDigest, result.text.trim().replaceAll('\r\n', '\n')])
      }
    } else if (call.name === 'run_project_check') {
      let stable: unknown = [call.args.kind ?? null, call.args.paths ?? null, result.status, normalizeCheckOutput(result.text)]
      try {
        const parsed = JSON.parse(result.text) as { kind?: unknown, passed?: unknown, exitCode?: unknown, targets?: unknown, stdout?: string, stderr?: string }
        stable = [
          parsed.kind ?? call.args.kind ?? null,
          parsed.targets ?? call.args.paths ?? null,
          parsed.passed ?? null,
          parsed.exitCode ?? null,
          normalizeCheckOutput(String(parsed.stdout ?? '')),
          normalizeCheckOutput(String(parsed.stderr ?? '')),
        ]
      } catch { /* Fall back to normalized raw text on non-JSON error receipts. */ }
      evidence = JSON.stringify(['run_project_check', workspaceVersion, result.status, stable])
    } else {
      evidence = JSON.stringify([check, result.status, result.text.trim().replaceAll('\r\n', '\n')])
    }
    count = seen.has(evidence) ? count + 1 : 0
    seen.add(evidence)
  }
  return { count, distinct:seen.size }
}

export async function runLoop(run: Run, decide: Decide, execute: Execute, journal: Journal,
  replayIsolated = false, limits: LoopLimits = defaultLimits) {
  async function stop(reason: NonNullable<Run['end']>['reason'], answer: string, modelMs?: number, reasoning?: ReasoningBlock) {
    run.end = { reason, answer, ...(reasoning ? { reasoning } : {}) }
    await journal.save(run)
    if (modelMs !== undefined) await journal.trace(run.id, { type: 'model', step: run.steps, status: 'answer', ms: modelMs })
    await journal.trace(run.id, { type: 'stop', step: run.steps, status: reason })
    await journal.observe?.('stop')
    return run.end
  }

  async function complete(pending: Pending, result: Result, ms?: number) {
    await journal.observe?.('result',{call:pending.call,result})
    run.turns.push({ ...pending, result })
    delete run.pending
    await journal.save(run)
    await journal.trace(run.id, {
      type: 'tool', step: run.steps, status: result.status, callId: pending.id,
      tool: pending.call.name, ms,
    })
    await journal.observe?.('saved')
  }

  if (run.end) return run.end
  if (run.pending) {
    // Replaying is safe only for disposable copies or tools with durable call receipts.
    const started = Date.now()
    await journal.observe?.('recover')
    const recovered: Result = replayIsolated
      ? await execute(run.pending.call)
      : { status: 'interrupted', text: 'Outcome unknown. Read current state before proposing any new edit.' }
    await complete(run.pending, recovered, Date.now() - started)
  }
  for (;;) {
    // A definitive tool receipt survives takeover and needs no extra model decision.
    const lastTurn = run.turns.at(-1)
    if (lastTurn && limits.returnDirect?.includes(lastTurn.call.name)) return stop('done', lastTurn.result.text)
    if (progress(run.turns).count >= limits.stallLimit) return stop('stalled', `No new evidence in ${limits.stallLimit} consecutive results.`)
    if (run.steps >= limits.maxSteps) return stop('budget', `Reached the ${limits.maxSteps}-step limit.`)
    const budgetLimit = limits.budgetExceeded?.()
    if (budgetLimit) return stop('budget', budgetLimit)
    run.steps++
    await journal.save(run)
    await journal.observe?.('reserve')
    const started = Date.now()
    let next: Awaited<ReturnType<Decide>>
    try {
      next = await decide({ task: run.task, memory: run.memory, summary: '',
        ...(run.feedback?.length ? { feedback: run.feedback } : {}),
        turns: run.turns.map(({id,call,result,reasoning}) => ({
          id, call, result:{status:result.status,text:result.text},
          ...(reasoning ? { reasoning } : {}),
        })) })
    } catch (error) {
      await journal.trace(run.id, { type: 'model', step: run.steps, status: 'error', ms: Date.now() - started })
      throw error
    }
    const ms = Date.now() - started
    if ('answer' in next) {
      if (limits.beforeFinish) {
        const verdict = await limits.beforeFinish(next.answer, run)
        if (verdict.accept) return stop('done', verdict.answer ?? next.answer, ms, next.reasoning)
        if ('finalAnswer' in verdict) return stop('done', verdict.finalAnswer, ms, next.reasoning)
        run.repairAttempts = (run.repairAttempts ?? 0) + 1
        ;(run.feedback ??= []).push({ step: run.steps, message: verdict.feedback })
        await journal.save(run)
        await journal.trace(run.id, { type: 'model', step: run.steps, status: 'repair', ms })
        continue
      }
      return stop('done', next.answer, ms, next.reasoning)
    }

    const call: Call = { name: next.name, args: next.args }
    const prior = limits.repeatLimit - 1
    const last = run.turns.slice(-prior)
    const candidate = signature(call)
    const matches = last.map(t => signature(t.call) === candidate)
    const blocked = last.length === prior && matches.every(Boolean)
    await journal.observe?.('compare',{ prior, matches, blocked, candidate, next: call, last:last.map(t=>({id:t.id,call:t.call})) })
    if (blocked) {
      await journal.trace(run.id, { type: 'model', step: run.steps, status: 'repeat', ms })
      return stop('repeat', `Blocked identical consecutive call #${limits.repeatLimit}.`)
    }
    run.pending = { id: run.id + '/' + run.steps, call, ...(next.reasoning ? { reasoning: next.reasoning } : {}) }
    await journal.save(run)
    await journal.trace(run.id, { type: 'model', step: run.steps, status: 'call', ms })
    await journal.observe?.('pending')
    const beforeTool = Date.now()
    const result = await execute(call)
    await complete(run.pending, result, Date.now() - beforeTool)
  }
}
