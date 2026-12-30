// Live multi-file coding agent evaluation CLI.
// Example: TINY_MODEL=qwen3:4b-instruct npm run eval:agent -- --trials=2
import { runAgentEvalSuite } from '../src/observability/agent-eval.ts'

const model = process.env.TINY_MODEL?.trim() || 'qwen3:4b-instruct'
const trialsArg = process.argv.find(arg => arg.startsWith('--trials='))
const trials = trialsArg ? Math.max(1, Number(trialsArg.split('=')[1]) || 1) : 1

const report = await runAgentEvalSuite({ model, trials, timeoutMs: 180_000 })
console.log(JSON.stringify(report, null, 2))
if (report.overall.passAt1 === 0) process.exitCode = 1
