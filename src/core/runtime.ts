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
export type Run = {
  id: string
  task: string
  model: string
  memory: string
  steps: number
  turns: Turn[]
  compaction?: Compaction
  projectGuidance?: ProjectGuidance
  pending?: Pending
  end?: { reason: 'done' | 'repeat' | 'stalled' | 'budget', answer: string, reasoning?: ReasoningBlock }
}
export type Decide = (context: Pick<Run, 'task' | 'memory' | 'turns'> & {
  history?: Message[], sources?: {id:number,title:string,text:string}[], personal?: PersonalContext,
  project?: boolean, projectReferences?: string[], summary?: string, systemPrompt?: string, enabledTools?: string[]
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

export function progress(turns: Turn[]) {
  const seen = new Set<string>()
  let count = 0
  for (const { call, result } of turns) {
    // Equal booleans can represent distinct regression checks.
    const check = call.name === 'check_js' && result.status === 'ok'
      ? [call.args.path, String(call.args.expression).trim()] : null
    // The edit receipt is constant even when the resulting file changes.
    const evidence = call.name === 'edit_file' && result.status === 'ok' && result.editDigest
      ? JSON.stringify(['edit_file', call.args.path, result.editDigest])
      : JSON.stringify([check, result.status, result.text.trim().replaceAll('\r\n', '\n')])
    count = seen.has(evidence) ? count + 1 : 0
    seen.add(evidence)
  }
  return { count, distinct:seen.size }
}

export async function runLoop(run: Run, decide: Decide, execute: Execute, journal: Journal,
  replayIsolated = false, limits:typeof defaultLimits & {returnDirect?:string[]} = defaultLimits) {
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
    run.steps++
    await journal.save(run)
    await journal.observe?.('reserve')
    const started = Date.now()
    let next: Awaited<ReturnType<Decide>>
    try {
      next = await decide({ task: run.task, memory: run.memory, summary: '',
        turns: run.turns.map(({id,call,result,reasoning}) => ({
          id, call, result:{status:result.status,text:result.text},
          ...(reasoning ? { reasoning } : {}),
        })) })
    } catch (error) {
      await journal.trace(run.id, { type: 'model', step: run.steps, status: 'error', ms: Date.now() - started })
      throw error
    }
    const ms = Date.now() - started
    if ('answer' in next) return stop('done', next.answer, ms, next.reasoning)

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
