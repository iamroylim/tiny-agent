import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { defaultLimits } from '../core/runtime.ts'
import { defaultSystemPrompt } from '../core/context.ts'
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

const limit = ({ min, max }: { min: number, max: number }) => z.int().min(min).max(max)
export const budgetSchema = z.strictObject({
  maxTotalCalls: limit(bounds.budget.maxTotalCalls),
  maxTotalTokens: limit(bounds.budget.maxTotalTokens),
  maxWallMs: limit(bounds.budget.maxWallMs),
})
export type BudgetPolicy = z.infer<typeof budgetSchema>

const names = z.array(z.enum(allToolNames)).max(allToolNames.length).refine(list => new Set(list).size === list.length)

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

const settingsSchema = z.strictObject({ revision: z.int().min(0), config: configSchema })
export type RuntimeSettings = z.infer<typeof settingsSchema>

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
  const { rows } = await db.query('SELECT revision,config FROM runtime_config WHERE singleton' + (lock ? ' FOR SHARE' : ''))
  return settingsSchema.parse(rows[0])
}

export async function saveSettings(db: Pool, input: unknown) {
  const { revision, config } = settingsSchema.parse(input)
  const { rows } = await db.query(`UPDATE runtime_config SET revision=revision+1,config=$2
    WHERE singleton AND revision=$1 RETURNING revision,config`, [revision, config])
  if (!rows.length) throw new Conflict('配置已在其他页面更新，请刷新后再保存')
  return settingsSchema.parse(rows[0])
}

// Existing runs keep their frozen settings. Never load live settings to resume a pending action.
export function effectiveSettings(frozenInputs: { workspaceMode?: string, runtime?: RuntimeSettings, permission?: 'ask' | 'read-only' }) {
  const { revision, config } = frozenInputs.runtime ? settingsSchema.parse(frozenInputs.runtime) : { revision: 0, config: defaults }
  const tools = config.enabledTools.filter(name => frozenInputs.workspaceMode === 'project' || !projectOnlyTools.has(name))
  const readOnly = frozenInputs.permission === 'read-only' || config.permission === 'read-only'
    || !tools.some(t => mutatingToolNames.has(t))
  return {
    revision,
    ...config,
    permission: (readOnly ? 'read-only' : 'ask') as 'read-only' | 'ask',
    enabledTools: tools.filter(name => !readOnly || !mutatingToolNames.has(name)) as string[],
  }
}
