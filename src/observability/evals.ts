import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { baseline, compile, grade } from './eval-suite.ts'
import { createModelCaller } from '../llm/gateway.ts'
import { resolveModelRoute, type RouteTry } from '../llm/router.ts'
import { transaction } from '../infra/transaction.ts'
import { recordScore, recordSpan } from './trace.ts'

export class InvalidSuite extends Error {}

export async function evaluate(db: Pool, config: string, model: string) {
  let cells: ReturnType<typeof compile>
  try { cells = compile(config) } catch { throw new InvalidSuite('YAML 格式、断言或矩阵大小无效，请对照示例') }
  if (model === 'mock' && cells.some(c => c.provider === 'local')) {
    throw new InvalidSuite('local 需要显式选择本机模型。离线示例用 mock:echo 或 mock:upper。')
  }
  const batch = randomUUID()
  const route = cells.some(c => c.provider === 'local') ? resolveModelRoute(model) : undefined
  const rows: Array<typeof cells[number] & {
    id:string, start:number, ms:number, tokens?:number, output:string, result:ReturnType<typeof grade>, failed:boolean, routeTries:RouteTry[]
  }> = []
  const timeout = AbortSignal.timeout(45000)
  for (const cell of cells) {
    const start = Date.now()
    let output = ''
    let tokens: number | undefined
    let failed = false
    let routeTries: RouteTry[] = []
    try {
      if (cell.provider === 'local') {
        // Evals never execute a model-suggested tool.
        const askModel = createModelCaller(model, { plain: true, signal: timeout, route,
          record: async tries => { routeTries = tries },
          usage: n => { if (n.input != null && n.output != null) tokens = n.input + n.output } })
        const next = await askModel({ task: cell.prompt, sharedNote: '', toolHistory: [] })
        if (!('answer' in next)) throw new Error('Unexpected tool request')
        output = next.answer
      } else output = baseline(cell.provider, cell.prompt)
    } catch {
      output = '模型请求失败或返回了工具调用'
      failed = true
    }
    const ms = Date.now() - start
    const result = grade(cell.checks, output)
    if (failed) Object.assign(result, { pass:false, score:0, results:[], error:output })
    rows.push({ id:randomUUID(), ...cell, start, ms, tokens, output, result, failed, routeTries })
  }
  await transaction(db, async tx => {
    await tx.query('INSERT INTO eval_batches(id,config) VALUES($1,$2)', [batch,config])
    for (const r of rows) {
      // The matrix groups by configured route, even if different cells reached different backends.
      const provider = r.provider === 'local' ? model : r.provider
      await tx.query(`INSERT INTO eval_results(id,batch_id,created_at,label,provider,test,prompt,output,grade,ms)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [r.id,batch,new Date(r.start),r.label,provider,r.test,r.prompt,r.output,r.result,r.ms])
      await recordSpan(tx, r.id, { id:'generate', name:r.routeTries.at(-1)?.model ?? provider, kind:'generation', status:r.failed?'error':'ok',
        input:r.routeTries.length ? {prompt:r.prompt, routeTries:r.routeTries} : r.prompt,
        output:r.output, start:r.start, ms:r.ms, tokens:r.tokens })
      await recordSpan(tx, r.id, { id:'judge', name:'断言', kind:'evaluator', status:r.result.pass?'ok':'failed',
        input:r.checks, output:r.result, start:r.start+r.ms, ms:0 })
      await recordScore(tx, r.id, 'assertions', r.result.score, r.test)
    }
  })
  return batch
}
