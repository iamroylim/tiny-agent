import { randomUUID } from 'node:crypto'
import type { Compaction, ConversationExchange } from './context.ts'
import type { ProjectGuidance } from '../domains/project/guidance.ts'
import type { ReasoningBlock } from '../llm/reasoning.ts'

export type { ReasoningBlock }
export type ToolCall = { name: string, args: Record<string, unknown> }
export type ModelOutput = (ToolCall | { answer: string }) & { reasoning?: ReasoningBlock }
export type ToolResult = { status: 'ok' | 'denied' | 'error' | 'interrupted', text: string, editDigest?: string }
export type PendingToolCall = { id: string, call: ToolCall, reasoning?: ReasoningBlock }
export type ToolExecution = PendingToolCall & { result: ToolResult }
export type StopResult = { reason: 'done' | 'repeat' | 'stalled' | 'budget', answer: string, reasoning?: ReasoningBlock }

export type VerificationStatus = 'passed' | 'failed' | 'unverified' | 'not_required'
export type VerificationCheck = {
  name: string
  passed: boolean
  exitCode?: number
  output?: string
}
export type VerificationReport = {
  status: VerificationStatus
  kind: 'demo-review' | 'project-checks' | 'none'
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

export type LoopState = {
  id: string
  task: string
  model: string
  sharedNote: string
  stepsUsed: number
  toolHistory: ToolExecution[]
  compaction?: Compaction
  projectGuidance?: ProjectGuidance
  feedback?: RunFeedback[]
  repairAttempts?: number
  budgetUsage?: BudgetUsage
  verification?: VerificationReport
  publishable?: boolean
  pendingToolCall?: PendingToolCall
  stopResult?: StopResult
}

export type ModelContext = Pick<LoopState, 'task' | 'sharedNote' | 'toolHistory'> & {
  conversationHistory?: ConversationExchange[]
  retrievedDocs?: { id: number, title: string, text: string }[]
  isProject?: boolean
  projectReferences?: string[]
  feedback?: RunFeedback[]
  summary?: string
  systemPrompt?: string
  enabledTools?: string[]
}

export type AskModel = (context: ModelContext) => Promise<ModelOutput>
export type ExecuteTool = (call: ToolCall) => Promise<ToolResult>

export type TraceEvent = {
  type: 'model' | 'tool' | 'stop'
  step: number
  status: string
  callId?: string
  tool?: string
  ms?: number
}

export type LoopBreakpoint =
  | 'before-model'
  | 'recover-pending-tool'
  | 'check-repeat-call'
  | 'pending-tool-saved'
  | 'tool-result-received'
  | 'tool-result-saved'
  | 'loop-ended'

export type LoopHooks = {
  askModel: AskModel
  executeTool: ExecuteTool
  commitCheckpoint: (loopState: LoopState) => void | Promise<void>
  recordTrace: (runId: string, event: TraceEvent) => void | Promise<void>
  captureDebugFrame?: (breakpoint: LoopBreakpoint, locals?: Record<string, unknown>) => Promise<void>
}

export const defaultLimits = { maxSteps: 12, repeatLimit: 3, stallLimit: 3 }

export type BeforeFinishDecision =
  | { accept: true, answer?: string }
  | { accept: false, feedback: string }
  | { accept: false, finalAnswer: string }

export type LoopLimits = typeof defaultLimits & {
  budgetExceeded?: () => string | undefined
  beforeFinish?: (answer: string, loopState: LoopState) => Promise<BeforeFinishDecision>
}

export type RunLoopOptions = {
  canReplayPendingCall?: boolean
  limits?: LoopLimits
}

export function createLoopState(task: string, model: string, sharedNote = ''): LoopState {
  return { id: randomUUID(), task, model, sharedNote, stepsUsed: 0, toolHistory: [] }
}

function toolCallSignature({ name, args }: ToolCall) {
  return JSON.stringify([name, args], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
  })
}

const workspaceWriteTools = new Set(['edit_file', 'write_file', 'delete_file', 'rename_file'])

function normalizeCheckOutput(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(/\(\d+(?:\.\d+)?\s*m?s\)/gi, '(time)')
    .replace(/(?:duration_ms|elapsed_ms)[:\s]+\d+(?:\.\d+)?/gi, 'duration_ms')
    .trim()
}

export function detectStall(toolHistory: ToolExecution[]) {
  const seen = new Set<string>()
  let repeatedResults = 0
  let workspaceVersion = 'initial'
  for (const { call, result } of toolHistory) {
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
    repeatedResults = seen.has(evidence) ? repeatedResults + 1 : 0
    seen.add(evidence)
  }
  return { repeatedResults, distinctResults: seen.size }
}

export async function runAgentLoop(
  loopState: LoopState,
  hooks: LoopHooks,
  options: RunLoopOptions = {},
): Promise<StopResult> {
  const { askModel, executeTool, commitCheckpoint, recordTrace, captureDebugFrame } = hooks
  const canReplayPendingCall = options.canReplayPendingCall ?? false
  const limits: LoopLimits = options.limits ?? defaultLimits

  async function stop(reason: StopResult['reason'], answer: string, modelMs?: number, reasoning?: ReasoningBlock) {
    loopState.stopResult = { reason, answer, ...(reasoning ? { reasoning } : {}) }
    await commitCheckpoint(loopState)
    if (modelMs !== undefined) await recordTrace(loopState.id, { type: 'model', step: loopState.stepsUsed, status: 'answer', ms: modelMs })
    await recordTrace(loopState.id, { type: 'stop', step: loopState.stepsUsed, status: reason })
    await captureDebugFrame?.('loop-ended')
    return loopState.stopResult
  }

  async function finishToolCall(pendingToolCall: PendingToolCall, result: ToolResult, ms?: number) {
    await captureDebugFrame?.('tool-result-received', { call: pendingToolCall.call, result })
    loopState.toolHistory.push({ ...pendingToolCall, result })
    delete loopState.pendingToolCall
    await commitCheckpoint(loopState)
    await recordTrace(loopState.id, {
      type: 'tool', step: loopState.stepsUsed, status: result.status, callId: pendingToolCall.id,
      tool: pendingToolCall.call.name, ms,
    })
    await captureDebugFrame?.('tool-result-saved')
  }

  if (loopState.stopResult) return loopState.stopResult
  if (loopState.pendingToolCall) {
    // Replaying is safe only for disposable copies or tools with durable call receipts.
    const started = Date.now()
    await captureDebugFrame?.('recover-pending-tool')
    const recovered: ToolResult = canReplayPendingCall
      ? await executeTool(loopState.pendingToolCall.call)
      : { status: 'interrupted', text: 'Outcome unknown. Read current state before proposing any new edit.' }
    await finishToolCall(loopState.pendingToolCall, recovered, Date.now() - started)
  }

  for (;;) {
    if (detectStall(loopState.toolHistory).repeatedResults >= limits.stallLimit) {
      return stop('stalled', `No new evidence in ${limits.stallLimit} consecutive results.`)
    }
    if (loopState.stepsUsed >= limits.maxSteps) {
      return stop('budget', `Reached the ${limits.maxSteps}-step limit.`)
    }
    const budgetLimit = limits.budgetExceeded?.()
    if (budgetLimit) return stop('budget', budgetLimit)
    loopState.stepsUsed++
    await commitCheckpoint(loopState)
    await captureDebugFrame?.('before-model')
    const started = Date.now()
    let modelOutput: ModelOutput
    try {
      modelOutput = await askModel({
        task: loopState.task,
        sharedNote: loopState.sharedNote,
        summary: '',
        ...(loopState.feedback?.length ? { feedback: loopState.feedback } : {}),
        toolHistory: loopState.toolHistory.map(({ id, call, result, reasoning }) => ({
          id, call, result: { status: result.status, text: result.text },
          ...(reasoning ? { reasoning } : {}),
        })),
      })
    } catch (error) {
      await recordTrace(loopState.id, { type: 'model', step: loopState.stepsUsed, status: 'error', ms: Date.now() - started })
      throw error
    }
    const ms = Date.now() - started
    if ('answer' in modelOutput) {
      if (!limits.beforeFinish) return stop('done', modelOutput.answer, ms, modelOutput.reasoning)
      const verdict = await limits.beforeFinish(modelOutput.answer, loopState)
      if (verdict.accept) return stop('done', verdict.answer ?? modelOutput.answer, ms, modelOutput.reasoning)
      if ('finalAnswer' in verdict) return stop('done', verdict.finalAnswer, ms, modelOutput.reasoning)
      loopState.repairAttempts = (loopState.repairAttempts ?? 0) + 1
      loopState.feedback ??= []
      loopState.feedback.push({ step: loopState.stepsUsed, message: verdict.feedback })
      await commitCheckpoint(loopState)
      await recordTrace(loopState.id, { type: 'model', step: loopState.stepsUsed, status: 'repair', ms })
      continue
    }

    const call: ToolCall = { name: modelOutput.name, args: modelOutput.args }
    const prior = limits.repeatLimit - 1
    const recent = loopState.toolHistory.slice(-prior)
    const candidate = toolCallSignature(call)
    const matches = recent.map(t => toolCallSignature(t.call) === candidate)
    const blocked = recent.length === prior && matches.every(Boolean)
    await captureDebugFrame?.('check-repeat-call', {
      prior, matches, blocked, candidate, next: call,
      recent: recent.map(t => ({ id: t.id, call: t.call })),
    })
    if (blocked) {
      await recordTrace(loopState.id, { type: 'model', step: loopState.stepsUsed, status: 'repeat', ms })
      return stop('repeat', `Blocked identical consecutive call #${limits.repeatLimit}.`)
    }
    loopState.pendingToolCall = {
      id: loopState.id + '/' + loopState.stepsUsed,
      call,
      ...(modelOutput.reasoning ? { reasoning: modelOutput.reasoning } : {}),
    }
    await commitCheckpoint(loopState)
    await recordTrace(loopState.id, { type: 'model', step: loopState.stepsUsed, status: 'call', ms })
    await captureDebugFrame?.('pending-tool-saved')
    const beforeTool = Date.now()
    const toolResult = await executeTool(call)
    await finishToolCall(loopState.pendingToolCall, toolResult, Date.now() - beforeTool)
  }
}
