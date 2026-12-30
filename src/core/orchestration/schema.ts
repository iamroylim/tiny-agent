import { z } from 'zod'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/)
const status = z.enum(['pending', 'in_progress', 'completed', 'skipped'])
export const planUpdate = z.strictObject({
  revision: z.int().min(0),
  items: z.array(z.strictObject({ id, title: z.string().trim().min(1).max(160), status })).max(12),
})
export const readOnly = ['list_files', 'read_file', 'load_skill', 'check_js', 'search_files', 'diff_files', 'run_project_check'] as const
const childTask = z.strictObject({
  id,
  task: z.string().trim().min(1).max(2500),
  tools: z.array(z.enum(readOnly)).max(readOnly.length).optional(),
  maxSteps: z.int().min(1).max(6).optional(),
  timeoutMs: z.int().min(100).max(60_000).optional(),
  offlineCheck: z.string().trim().min(1).max(1024).optional()
    .describe('Offline fixture only: an expression to evaluate in sum.js via check_js.'),
})
export const delegation = z.strictObject({
  tasks: z.array(childTask).min(1).max(4),
  concurrency: z.int().min(1).max(2).optional(),
})

export const teamTools = [
  { name: 'update_plan', description: 'Save the full plan (up to 12 stable IDs) for a multi-step task. ' +
    'Send the last saved revision (0 initially). Each item is pending, in_progress, completed, or skipped. ' +
    'Keep started items and their titles. At most one item may be in progress.', parameters: z.toJSONSchema(planUpdate) },
  { name: 'delegate_agents', description: 'Run up to four independent read-only subtasks and return their findings. ' +
    'Each child sees only its self-contained task and its own tool history. Up to two run concurrently. ' +
    'Use separate calls when a task depends on another result.', parameters: z.toJSONSchema(delegation) },
].map(definition => ({ type: 'function', function: definition }))

export type ChildTask = z.infer<typeof childTask>
export type TeamPlan = z.infer<typeof planUpdate>
