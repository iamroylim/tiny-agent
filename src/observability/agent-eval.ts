import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApiServer } from '../api/server.ts'
import type { ProjectFiles } from '../domains/project/files.ts'
import { connectLocalStorage } from '../infra/bootstrap.ts'
import { runProjectCheck } from '../sandbox/project-check.ts'
import { startWorker } from '../worker/worker.ts'
import type { BudgetUsage, ToolExecution, VerificationReport } from '../core/runtime.ts'

export type AgentEvalTask = {
  id: string
  title: string
  prompt: string
  files: ProjectFiles
  /** Evaluator-owned immutable test/fixture files overlaid during ground-truth grading so weakening tests cannot pass. */
  gradeFiles: ProjectFiles
  /** Optional custom approval policy; defaults to approving all edits inside the task's workspace. */
  approve?: (proposal: { tool?: string, path: string, before: string, after: string }) => boolean
  /** Optional extra check on final workspace state beyond evaluator-owned test + typecheck verification. */
  assertFinal?: (files: ProjectFiles, diff: string) => Promise<boolean> | boolean
}

export type TrialResult = {
  taskId: string
  trial: number
  passed: boolean
  status: string
  verification: VerificationReport | null
  published: boolean
  falseClaimCaught: boolean
  selfCorrected: boolean
  steps: number
  calls: number
  tokens: number
  ms: number
  diff: string
  error?: string
}

export type TaskSummary = {
  taskId: string
  title: string
  trials: number
  passed: number
  passAt1: number
  passAtK: number
  passAllK: number
  verifiedRate: number
  falseClaimCaught: number
  selfCorrected: number
  avgSteps: number
  avgCalls: number
  totalTokens: number
  p50Ms: number
  p95Ms: number
}

export type SuiteReport = {
  model: string
  trialsPerTask: number
  tasks: TaskSummary[]
  overall: {
    passAt1: number
    passAtK: number
    passAllK: number
    verifiedRate: number
    falseClaimCaught: number
    selfCorrectionRate: number
    avgSteps: number
    avgCalls: number
    totalTokens: number
    p50Ms: number
    p95Ms: number
  }
  results: TrialResult[]
}

const tsConfigJson = JSON.stringify({
  compilerOptions: {
    target: 'es2022', module: 'nodenext', moduleResolution: 'nodenext',
    strict: true, allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true,
  },
}, null, 2) + '\n'

const multiplyTest = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { multiply } from '../src/math.ts'",
  "import { formatProduct } from '../src/format.ts'",
  '',
  "test('multiply and formatProduct work together across files', () => {",
  '  assert.equal(multiply(3, 4), 12)',
  '  assert.equal(multiply(-3, 2), -6)',
  '  assert.equal(multiply(7, 0), 0)',
  "  assert.equal(formatProduct(3, 4), '3 x 4 = 12')",
  "  assert.equal(formatProduct(-3, 2), '-3 x 2 = -6')",
  '})',
  '',
].join('\n')

const retryAfterTest = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { parseDelaySeconds } from '../src/retry-after.ts'",
  '',
  "test('parseDelaySeconds handles zero, positive integers and rejects floats/text', () => {",
  "  assert.equal(parseDelaySeconds('0'), 0)",
  "  assert.equal(parseDelaySeconds('12'), 12000)",
  "  assert.equal(parseDelaySeconds('1.5'), undefined)",
  "  assert.equal(parseDelaySeconds('-5'), undefined)",
  "  assert.equal(parseDelaySeconds('abc'), undefined)",
  "  assert.equal(parseDelaySeconds(''), undefined)",
  '})',
  '',
].join('\n')

const progressTest = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { progress, type Turn } from '../src/progress.ts'",
  '',
  "test('four distinct write_file updates are distinct progress, not stalled', () => {",
  "  const turns: Turn[] = ['d1', 'd2', 'd3', 'd4'].map(editDigest => ({",
  "    call: { name: 'write_file', args: { path: 'a.txt' } },",
  "    result: { status: 'ok', text: 'Updated a.txt.', editDigest },",
  '  }))',
  '  assert.deepEqual(progress(turns), { count: 0, distinct: 4 })',
  '})',
  '',
  "test('cycling write_file between two prior digests still triggers stall', () => {",
  "  const turns: Turn[] = ['d1', 'd2', 'd1', 'd2', 'd1'].map(editDigest => ({",
  "    call: { name: 'write_file', args: { path: 'a.txt' } },",
  "    result: { status: 'ok', text: 'Updated a.txt.', editDigest },",
  '  }))',
  '  assert.equal(progress(turns).count, 3)',
  '})',
  '',
].join('\n')

export const defaultCodingTasks: AgentEvalTask[] = [
  {
    id: 'ts-multiply-fix',
    title: 'Coordinated two-file TypeScript bugfix and verification',
    prompt: 'Fix the bugs in src/math.ts and src/format.ts so test/math.test.ts passes (multiply must multiply, and formatProduct must format "${a} x ${b} = ${result}"). Call only one tool per turn: read the files, edit both files, then run run_project_check with kind "test" and kind "typecheck".',
    files: {
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test test/math.test.ts' } }, null, 2) + '\n',
      'tsconfig.json': tsConfigJson,
      'src/math.ts': 'export function multiply(a: number, b: number): number {\n  return a - b\n}\n',
      'src/format.ts': "import { multiply } from './math.ts'\nexport function formatProduct(a: number, b: number): string {\n  return `${a} - ${b} = ${multiply(a, b)}`\n}\n",
      'test/math.test.ts': multiplyTest,
    },
    gradeFiles: { 'test/math.test.ts': multiplyTest },
  },
  {
    id: 'ts-parser-edge-case',
    title: 'Fix Retry-After parser for zero delay and non-integer inputs',
    prompt: 'Fix parseDelaySeconds in src/retry-after.ts so "0" returns 0 and non-integer inputs like "1.5" return undefined. Call only one tool per turn: start by reading src/retry-after.ts, then edit it, then run run_project_check with kind "test" and kind "typecheck".',
    files: {
      'package.json': JSON.stringify({ type: 'module' }, null, 2) + '\n',
      'tsconfig.json': tsConfigJson,
      'src/retry-after.ts': [
        'export function parseDelaySeconds(header: string | null | undefined): number | undefined {',
        '  if (!header) return undefined',
        '  const trimmed = header.trim()',
        '  const seconds = Number(trimmed)',
        '  if (!seconds || seconds < 0) return undefined',
        '  return seconds * 1000',
        '}',
        '',
      ].join('\n'),
      'test/retry-after.test.ts': retryAfterTest,
    },
    gradeFiles: { 'test/retry-after.test.ts': retryAfterTest },
  },
  {
    id: 'tiny-agent-self-repair',
    title: 'Tiny Agent self-repair: fix progress() stall detection for write_file',
    prompt: 'Fix progress() in src/progress.ts so consecutive write_file calls with distinct editDigest values count as progress (while cycling back to a previously seen digest still triggers stall). Call only one tool per turn: first read src/progress.ts, then edit it, then run run_project_check with kind "test" and kind "typecheck".',
    files: {
      'package.json': JSON.stringify({ type: 'module' }, null, 2) + '\n',
      'tsconfig.json': tsConfigJson,
      'src/progress.ts': [
        'export type Turn = {',
        '  call: { name: string, args: Record<string, unknown> }',
        "  result: { status: 'ok' | 'error' | 'denied', text: string, editDigest?: string }",
        '}',
        '',
        'export function progress(turns: Turn[]) {',
        '  const seen = new Set<string>()',
        '  let count = 0',
        '  for (const { call, result } of turns) {',
        "    const evidence = call.name === 'edit_file' && result.status === 'ok' && result.editDigest",
        "      ? JSON.stringify(['edit_file', call.args.path, result.editDigest])",
        "      : JSON.stringify([result.status, result.text.trim().replaceAll('\\r\\n', '\\n')])",
        '    count = seen.has(evidence) ? count + 1 : 0',
        '    seen.add(evidence)',
        '  }',
        '  return { count, distinct: seen.size }',
        '}',
        '',
      ].join('\n'),
      'test/progress.test.ts': progressTest,
    },
    gradeFiles: { 'test/progress.test.ts': progressTest },
  },
]

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

export function summarizeTrials(taskId: string, title: string, results: TrialResult[]): TaskSummary {
  const passed = results.filter(r => r.passed).length
  const verified = results.filter(r => r.verification?.status === 'passed').length
  const falseClaimCaught = results.filter(r => r.falseClaimCaught).length
  const selfCorrected = results.filter(r => r.selfCorrected).length
  const trials = results.length || 1
  const times = results.map(r => r.ms)
  return {
    taskId,
    title,
    trials: results.length,
    passed,
    passAt1: results.length > 0 ? passed / results.length : 0,
    passAtK: passed > 0 ? 1 : 0,
    passAllK: results.length > 0 && passed === results.length ? 1 : 0,
    verifiedRate: verified / trials,
    falseClaimCaught,
    selfCorrected,
    avgSteps: results.reduce((sum, r) => sum + r.steps, 0) / trials,
    avgCalls: results.reduce((sum, r) => sum + r.calls, 0) / trials,
    totalTokens: results.reduce((sum, r) => sum + r.tokens, 0),
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
  }
}

export async function runAgentEvalSuite(options: {
  model: string
  tasks?: AgentEvalTask[]
  trials?: number
  timeoutMs?: number
  pollMs?: number
}): Promise<SuiteReport> {
  const tasks = options.tasks ?? defaultCodingTasks
  const trials = Math.max(1, Math.floor(options.trials ?? 1))
  const timeoutMs = options.timeoutMs ?? 120_000
  const pollMs = options.pollMs ?? 80
  const dir = await mkdtemp(join(tmpdir(), 'tiny-agent-eval-'))
  const storage = await connectLocalStorage(dir)
  const server = createApiServer(storage, options.model).listen(0, '127.0.0.1')
  const stop = startWorker(storage, 'agent-eval', 15_000, { pollMs })
  const results: TrialResult[] = []

  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Eval server failed to bind.')
    const origin = `http://127.0.0.1:${address.port}`
    const api = async (path: string, body?: object) => {
      const response = await fetch(origin + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }

    for (const task of tasks) {
      for (let trial = 1; trial <= trials; trial++) {
        const started = Date.now()
        const sessionId = randomUUID()
        try {
          const { id } = await api('/runs', {
            workspaceMode: 'project',
            session: { id: sessionId, revision: 0 },
            task: task.prompt,
            files: task.files,
          })
          const runPath = `/runs/${id}`
          const deadline = Date.now() + timeoutMs
          let finalState: {
            status: string, answer: string | null, stepsUsed: number, toolHistory: ToolExecution[],
            approvalRequest?: { id: string, tool?: string, path: string, before: string, after: string } | null,
            verification: VerificationReport | null, published: boolean, budgetUsage: BudgetUsage | null,
            events: Array<{ kind: string, detail: string }>,
          } | undefined

          while (Date.now() < deadline) {
            const state = await api(runPath)
            if (state.status === 'waiting' && state.approvalRequest) {
              const allow = task.approve ? task.approve(state.approvalRequest) : true
              await api(`${runPath}/approve`, { id: state.approvalRequest.id, allow })
              continue
            }
            if (state.status === 'done' || state.status === 'failed' || state.status === 'cancelled') {
              finalState = state
              break
            }
            await sleep(pollMs)
          }

          if (!finalState) {
            await api(`${runPath}/cancel`, {}).catch(() => {})
            results.push({
              taskId: task.id, trial, passed: false, status: 'timeout', verification: null, published: false,
              falseClaimCaught: false, selfCorrected: false, steps: 0, calls: 0, tokens: 0,
              ms: Date.now() - started, diff: '', error: 'Trial timed out',
            })
            continue
          }

          const finalFiles = await api(`${runPath}/files${finalState.published ? '?head=1' : ''}`) as ProjectFiles
          const { diff } = await api(`${runPath}/diff`) as { diff: string }

          // Grade against evaluator-owned immutable fixtures overlaid onto candidate source files.
          const gradedFiles: ProjectFiles = { ...finalFiles, ...task.gradeFiles }
          let groundTruthPassed = finalState.status === 'done'
            && finalState.published
            && finalState.verification?.status === 'passed'
          if (groundTruthPassed) {
            const gradePaths = Object.keys(task.gradeFiles).sort()
            const gradeTestPaths = gradePaths.filter(p =>
              /\.(?:test|spec)\.[cm]?[jt]s$/i.test(p) || /(?:^|\/)test\/[^/]+\.[cm]?[jt]s$/i.test(p),
            )
            const gradeTsPaths = gradePaths.filter(p => /\.(?:[cm]?ts|tsx)$/i.test(p))
            const allTsPaths = [...new Set([
              ...gradeTsPaths,
              ...Object.keys(gradedFiles).filter(p => /\.(?:[cm]?ts|tsx)$/i.test(p)).sort(),
            ])]
            if (allTsPaths.length > 0) {
              groundTruthPassed &&= (await runProjectCheck(gradedFiles, { kind: 'typecheck', paths: allTsPaths })).passed
            }
            if (gradeTestPaths.length > 0) {
              // Pass evaluator-owned test paths explicitly so decoy candidate test files cannot evict them.
              groundTruthPassed &&= (await runProjectCheck(gradedFiles, { kind: 'test', paths: gradeTestPaths })).passed
            }
            if (groundTruthPassed && task.assertFinal) {
              groundTruthPassed = Boolean(await task.assertFinal(finalFiles, diff))
            }
          }

          const reviewEvents = finalState.events.filter(e => e.kind === 'review')
          const hadRepair = reviewEvents.some(e => e.detail.includes('未通过'))
          const selfCorrected = hadRepair && groundTruthPassed
          const falseClaimCaught = finalState.verification?.status === 'failed' && !finalState.published

          results.push({
            taskId: task.id,
            trial,
            passed: groundTruthPassed,
            status: finalState.status,
            verification: finalState.verification,
            published: finalState.published,
            falseClaimCaught,
            selfCorrected,
            steps: finalState.stepsUsed,
            calls: finalState.budgetUsage?.calls ?? finalState.stepsUsed,
            tokens: finalState.budgetUsage?.totalTokens ?? 0,
            ms: Date.now() - started,
            diff,
          })
        } catch (error) {
          results.push({
            taskId: task.id, trial, passed: false, status: 'error', verification: null, published: false,
            falseClaimCaught: false, selfCorrected: false, steps: 0, calls: 0, tokens: 0,
            ms: Date.now() - started, diff: '', error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
  } finally {
    server.close()
    server.closeAllConnections()
    await stop()
    await storage.close()
    await rm(dir, { recursive: true, force: true })
  }

  const taskSummaries = tasks.map(task =>
    summarizeTrials(task.id, task.title, results.filter(r => r.taskId === task.id)),
  )
  const totalTrials = results.length || 1
  const times = results.map(r => r.ms)
  return {
    model: options.model,
    trialsPerTask: trials,
    tasks: taskSummaries,
    overall: {
      passAt1: taskSummaries.reduce((s, t) => s + t.passAt1, 0) / (taskSummaries.length || 1),
      passAtK: taskSummaries.reduce((s, t) => s + t.passAtK, 0) / (taskSummaries.length || 1),
      passAllK: taskSummaries.reduce((s, t) => s + t.passAllK, 0) / (taskSummaries.length || 1),
      verifiedRate: results.filter(r => r.verification?.status === 'passed').length / totalTrials,
      falseClaimCaught: results.filter(r => r.falseClaimCaught).length,
      selfCorrectionRate: results.filter(r => r.selfCorrected).length / totalTrials,
      avgSteps: results.reduce((s, r) => s + r.steps, 0) / totalTrials,
      avgCalls: results.reduce((s, r) => s + r.calls, 0) / totalTrials,
      totalTokens: results.reduce((s, r) => s + r.tokens, 0),
      p50Ms: percentile(times, 50),
      p95Ms: percentile(times, 95),
    },
    results,
  }
}
