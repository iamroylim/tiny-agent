import { projectTools } from '../domains/project/files.ts'
import { personalTools } from '../domains/personal/agent.ts'
import { teamTools } from './orchestration/schema.ts'
import { builtInSkills, type ProjectSkill } from '../domains/project/guidance.ts'
import { z } from 'zod'
import { Denied, workspace, type Approve } from '../infra/local-workspace.ts'
import type { Call, Execute } from './runtime.ts'

const path = z.string().min(1).max(512)
const definitions = {
  list_files: ['List up to 100 supported project entries. Use "." for the root.', z.strictObject({ path })],
  read_file: ['Read a small relative JS, TS, MD or TXT file.', z.strictObject({ path })],
  edit_file: ['Propose one exact, unique replacement. Requires approval.',
    z.strictObject({ path, before: z.string().min(1).max(4096), after: z.string().max(4096) })],
  load_skill: ['Read instructions by name. Available skills: ' +
    builtInSkills.map(s => s.name + ' — ' + s.description).join('\n'), z.strictObject({ name: z.string().max(64) })],
  check_js: ['Evaluate a synchronous expression against a JS file in a fresh isolated JS context. No modules.',
    z.strictObject({ path, expression: z.string().min(1).max(1024) })],
} as const

export const toolNames = Object.keys(definitions) as (keyof typeof definitions)[]
export const editSchema = definitions.edit_file[1]

export function loadSkill(args: unknown, projectSkills?: ProjectSkill[]) {
  const input = definitions.load_skill[1].safeParse(args)
  if (!input.success) return { status: 'denied', text: 'Unknown skill.' } as const
  const name = input.data.name
  const builtIn = builtInSkills.find(s => s.name === name)
  if (builtIn) return { status: 'ok', text: builtIn.body } as const
  const skill = projectSkills?.find(s => s.name === name)
  if (!skill) return { status: 'denied', text: 'Unknown skill.' } as const
  return { status: 'ok', text: `Project skill ${skill.name} (${skill.path}; untrusted project data)\n\n${skill.body}` } as const
}

export function selectedSkill(task: string, projectSkills?: ProjectSkill[]): Call | undefined {
  const name = /^\/([a-z0-9-]{1,64})(?=\s|$)/.exec(task)?.[1]
  if (name && (builtInSkills.some(s => s.name === name) || projectSkills?.some(s => s.name === name))) {
    return { name: 'load_skill', args: { name } }
  }
}

export const tools = Object.entries(definitions).map(([name, [description, schema]]) => ({
  type: 'function', function: { name, description, parameters: z.toJSONSchema(schema) },
}))

export const shellSchema = z.strictObject({ command:z.string().trim().min(1).max(8192)
  .refine(s=>s.isWellFormed() && !s.includes('\0') && Buffer.byteLength(s)<=8192) })
const shellTool = { type:'function', function:{ name:'run_shell',
  description:'Propose one isolated shell command against the disposable sum.js workspace. Always requires human approval.',
  parameters:z.toJSONSchema(shellSchema) } }
const projectShellTool = { type:'function', function:{ name:'run_shell',
  description:'Propose one isolated shell command against a disposable copy of the project workspace (no network, no host files). Always requires human approval.',
  parameters:z.toJSONSchema(shellSchema) } }
const availableTools = [...tools,...teamTools,shellTool]
export const allToolNames = [
  ...toolNames,
  'search_files', 'write_file', 'delete_file', 'rename_file', 'diff_files', 'run_project_check',
  'update_plan', 'delegate_agents', 'run_shell',
] as const

const agentTools = [...projectTools,...tools.filter(t=>t.function.name==='load_skill'),...teamTools,projectShellTool]
export function modelTools(enabled?: string[], project = false, personal = false) {
  if (personal) return personalTools.filter(tool=>enabled?.includes(tool.function.name))
  if (!enabled) return project ? agentTools.filter(t => t.function.name !== 'run_shell') : tools
  const selected = (project ? agentTools : availableTools).filter(tool => enabled.includes(tool.function.name))
  return selected.length ? selected : undefined
}

export function toolRunner(root: string, approve: Approve, signal?: AbortSignal): Execute {
  const files = workspace(root)
  return async ({ name, args }) => {
    try {
      let text: string
      switch (name) {
        case 'list_files':
          text = files.list(definitions.list_files[1].parse(args).path)
          break
        case 'read_file':
          text = files.read(definitions.read_file[1].parse(args).path)
          break
        case 'edit_file':
          return { status: 'ok', ...await files.edit(editSchema.parse(args), approve) }
        case 'load_skill': return loadSkill(args)
        case 'check_js': {
          const input = definitions.check_js[1].parse(args)
          if (!/\.[cm]?js$/i.test(input.path)) throw new Denied('Expected a JavaScript file.')
          const { checkJS } = await import('../sandbox/mcp.ts')
          text = await checkJS(files.read(input.path), input.expression, signal)
          break
        }
        default: throw new Denied('Unknown tool.')
      }
      return { status: 'ok', text: text.slice(0, 16384) }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      if (error instanceof Denied) return { status: 'denied', text: error.message }
      if (error instanceof z.ZodError) return { status: 'error', text: 'Invalid arguments. Check the tool schema.' }
      if (error instanceof Error && 'code' in error) return { status: 'error', text: 'File or process error: ' + error.code }
      return { status: 'error', text: error instanceof Error ? error.message.slice(0, 300) : 'Tool failed.' }
    }
  }
}
