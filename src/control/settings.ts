import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { defaultLimits } from '../core/runtime.ts'
import { defaultSystemPrompt } from '../llm/model.ts'
import { contextDefaults, policySchema } from '../core/context.ts'
import { toolNames, allToolNames } from '../core/tools.ts'
import { Conflict } from './sessions.ts'

export const bounds = {
  maxSteps: { min: 1, max: 24 },
  repeatLimit: { min: 2, max: 6 },
  stallLimit: { min: 2, max: 6 },
  promptLength: 4000,
  budget: {
    maxTotalCalls: { min: 1, max: 200 },
    maxTotalTokens: { min: 1000, max: 10_000_000 },
    maxWallMs: { min: 1_000, max: 3_600_000 },
  },
}

export const budgetDefaults = {
  maxTotalCalls: 24,
  maxTotalTokens: 200_000,
  maxWallMs: 300_000,
}

export const budgetSchema = z.strictObject({
  maxTotalCalls: z.int().min(bounds.budget.maxTotalCalls.min).max(bounds.budget.maxTotalCalls.max),
  maxTotalTokens: z.int().min(bounds.budget.maxTotalTokens.min).max(bounds.budget.maxTotalTokens.max),
  maxWallMs: z.int().min(bounds.budget.maxWallMs.min).max(bounds.budget.maxWallMs.max),
})
export type BudgetPolicy = z.infer<typeof budgetSchema>

const limit = ({ min, max }: { min:number, max:number }) => z.int().min(min).max(max)
const names = z.array(z.enum(allToolNames)).max(allToolNames.length).refine(names => new Set(names).size === names.length)
export const configSchema = z.strictObject({
  maxSteps: limit(bounds.maxSteps),
  repeatLimit: limit(bounds.repeatLimit),
  stallLimit: limit(bounds.stallLimit),
  systemPrompt: z.string().trim().min(1).max(bounds.promptLength).refine(s => s.isWellFormed() && !s.includes('\0')),
  permission: z.enum(['ask', 'read-only']),
  enabledTools: names,
  askTools: names.default([]),
  context: policySchema.default(contextDefaults),
  budget: budgetSchema.default(budgetDefaults),
})
const snapshot = z.strictObject({ revision: z.int().min(0), config:configSchema })
export type RuntimeSettings = z.infer<typeof snapshot>

export const mutatingToolNames = new Set(['edit_file', 'write_file', 'delete_file', 'rename_file', 'run_shell'])
const projectOnlyTools = new Set(['write_file', 'delete_file', 'rename_file', 'search_files', 'diff_files', 'run_project_check'])

export const defaults: RuntimeSettings['config'] = {
  ...defaultLimits,
  systemPrompt: defaultSystemPrompt,
  permission: 'ask',
  enabledTools: [...toolNames, 'write_file', 'delete_file', 'rename_file', 'search_files', 'diff_files', 'run_project_check'],
  askTools: [],
  context: contextDefaults,
  budget: budgetDefaults,
}

export async function readSettings(db: Pool | PoolClient, lock = false) {
  const { rows } = await db.query('SELECT revision,config FROM tiny_runtime_config WHERE singleton' +
    (lock ? ' FOR SHARE' : ''))
  return snapshot.parse(rows[0])
}

export async function saveSettings(db: Pool, input: unknown) {
  const { revision, config } = snapshot.parse(input)
  const { rows } = await db.query(`UPDATE tiny_runtime_config SET revision=revision+1,config=$2
    WHERE singleton AND revision=$1 RETURNING revision,config`, [revision, config])
  if (!rows.length) throw new Conflict('配置已在其他页面更新，请刷新后再保存')
  return snapshot.parse(rows[0])
}

// Old jobs use the original defaults. Never load live settings to resume a pending action.
export function effectiveSettings(context: { mode?:string, runtime?: RuntimeSettings, permission?: 'ask' | 'read-only' }) {
  const { revision, config } = context.runtime ? snapshot.parse(context.runtime) : { revision: 0, config: defaults }
  if (context.mode === 'personal') {
    const readOnly = context.permission === 'read-only' || config.permission === 'read-only'
    return { revision, ...config, permission:readOnly ? 'read-only' : 'ask',
      enabledTools:readOnly ? ['agenda'] : ['agenda','book'], askTools:readOnly ? [] : ['book'] }
  }
  const tools = config.enabledTools.filter(name => context.mode === 'agent' ? true : !projectOnlyTools.has(name))
  const readOnly = context.permission === 'read-only' || config.permission === 'read-only'
    || !tools.some(t => mutatingToolNames.has(t))
  return {
    revision, ...config,
    permission: readOnly ? 'read-only' : 'ask',
    enabledTools: tools.filter(name => !readOnly || !mutatingToolNames.has(name)) as string[],
  }
}
