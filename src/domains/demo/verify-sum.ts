import { checkJS, checkTool } from '../../sandbox/js-check-client.ts'
import { runAgentLoop, createLoopState, type AskModel, type ExecuteTool } from '../../core/runtime.ts'

export { compactToolHistory } from '../../core/context.ts'

const reviewPath = 'sum.js'
const checks = [
  { example: 'sum(2, 3)', expected: 5 },
  { example: 'sum(-2, 2)', expected: 0 },
]

const mockReview: AskModel = async ({ toolHistory }) => {
  const check = checks[toolHistory.length]
  if (check) return {
    name: checkTool,
    args: { path: reviewPath, expression: `${check.example} === ${check.expected}` },
  }
  const failed = checks.filter((_, i) => toolHistory[i].result.status !== 'ok' || toolHistory[i].result.text !== 'true')
  return { answer: failed.length
    ? 'Verification failed for ' + failed.map(({ example }) => example).join(', ') + '.'
    : 'Verified both cases.' }
}

export async function verifySumSolution(
  source: string, askModel: AskModel = mockReview, signal?: AbortSignal,
): Promise<{ answer: string, steps: number, passed: boolean }> {
  const loopState = createLoopState('Review the supplied sum.js with check_js using path "sum.js" and an expression. ' +
    'Check sum(2, 3) equals 5 and sum(-2, 2) equals 0. Give a brief verdict based on the results.', 'review')
  const executeTool: ExecuteTool = async ({ name, args }) => {
    const { path, expression, ...extra } = args
    if (name !== checkTool || path !== reviewPath || Object.keys(extra).length) {
      return { status: 'denied', text: 'Review only permits check_js on the supplied sum.js.' }
    }
    if (typeof expression !== 'string') return { status: 'error', text: 'Expected an expression.' }
    try {
      return { status: 'ok', text: await checkJS(source, expression, signal) }
    } catch (error) {
      signal?.throwIfAborted()
      return { status: 'error', text: error instanceof Error ? error.message : 'JS check failed.' }
    }
  }

  let steps = 0
  const end = await runAgentLoop(loopState, {
    async askModel(context) {
      signal?.throwIfAborted()
      if (steps === 3) return { answer: 'Review reached the 3-request limit without a verdict.' }
      steps++
      return askModel(context)
    },
    executeTool,
    commitCheckpoint() {},
    recordTrace() {},
  })
  const passed = checks.every(({ example, expected }, i) => {
    const turn = loopState.toolHistory[i]
    return turn?.call.args.expression === example + ' === ' + expected &&
      turn.result.status === 'ok' && turn.result.text === 'true'
  })
  return { answer: end.answer.slice(0, 512).toWellFormed(), steps, passed }
}
