import { prepareContext } from '../core/context.ts'
import { modelTools } from '../core/tools.ts'
import { configSchema,effectiveSettings } from '../control/settings.ts'

// A synthetic transcript uses the same compiler as a live Run. No storage or provider I/O.
export function previewBudget(draft: unknown) {
  const config = configSchema.parse(draft)
  const runtime = effectiveSettings({runtime:{revision:0,config}})
  const history = Array.from({length:240},(_,i)=>({id:'turn-'+i,
    task:'第'+i+'轮\nConstraints: preserve session ownership and use exact quantities.',
    answer:'Inspect session state and retain the evidence of approvals. 确认请求与回执绑定。\n'.repeat(19)}))
  const tools = modelTools(runtime.enabledTools)
  return [20,240].map(total => {
    const {report,context} = prepareContext({task:'检查会话历史',history:history.slice(0,total),
      turns:[],memory:'',systemPrompt:runtime.systemPrompt},tools,'openai',{...runtime.context,summarizer:'extract'})
    return {total,report,first:context.history[0]?.id,last:context.history.at(-1)?.id,summary:context.summary}
  })
}
