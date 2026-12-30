import { readFileSync } from 'node:fs'
import { baseline, compile, grade } from '../src/observability/eval-suite.ts'

const args = process.argv.slice(2)
const path = args.find(a => !a.startsWith('--')) ?? 'eval/suite.yaml'
const cells = compile(readFileSync(path, 'utf8'))
if (cells.some(c => c.provider === 'local')) throw new Error('请在已指定 TINY_MODEL 的控制台运行 local 评测。')
let passed = 0
for (const cell of cells) {
  const output = baseline(cell.provider, cell.prompt)
  const result = grade(cell.checks, output)
  if (result.pass) passed++
  const checks = result.results.map(c => (c.pass ? '✓ ' : '× ') + c.type).join('  ')
  console.log(result.score.toFixed(2), cell.test, '·', cell.label, cell.provider, JSON.stringify(output), checks)
}
console.log(passed + '/' + cells.length + ' 格通过全部断言')
if (args.includes('--strict') && passed !== cells.length) process.exitCode = 1
