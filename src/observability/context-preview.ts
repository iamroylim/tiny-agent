import { contextDefaults, fitContextToBudget, policySchema } from '../core/context.ts'
import { modelTools } from '../core/tools.ts'
import { configSchema, defaults, effectiveSettings } from '../infra/settings.ts'

// A synthetic transcript uses the same compiler as a live Run. No storage or provider I/O.
export function previewBudget(draft: unknown = defaults) {
  const config = configSchema.parse(draft)
  const runtime = effectiveSettings({ runtime: { revision: 0, config } })
  const policy = policySchema.parse({ ...runtime.context, summarizer: contextDefaults.summarizer })
  const conversationHistory = Array.from({ length: 240 }, (_, i) => ({
    id: 'turn-' + i,
    task: '第' + i + '轮\nConstraints: preserve session ownership and use exact quantities.',
    answer: 'Inspect session state and retain the evidence of approvals. 确认请求与回执绑定。\n'.repeat(19),
  }))
  const tools = modelTools(runtime.enabledTools)
  return [20, 240].map(total => {
    const { report, context } = fitContextToBudget({
      task: '检查会话历史', conversationHistory: conversationHistory.slice(0, total),
      toolHistory: [], sharedNote: '', retrievedDocs: [], systemPrompt: runtime.systemPrompt,
    }, tools, 'openai', policy)
    return { total, report, first: context.conversationHistory?.[0]?.id,
      last: context.conversationHistory?.at(-1)?.id, summary: context.summary }
  })
}
