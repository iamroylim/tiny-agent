import { readdirSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'

export type ProjectGuidanceFile = { path: string, text: string }
export type ProjectSkill = { name: string, description: string, path: string, body: string }
export type ProjectGuidanceDiagnostic = {
  path: string
  code: 'conflict' | 'invalid' | 'too_large' | 'limit'
  message: string
}
export type ProjectGuidance = {
  instructions: ProjectGuidanceFile | null
  memory: ProjectGuidanceFile | null
  skills: ProjectSkill[]
  diagnostics: ProjectGuidanceDiagnostic[]
}

const maxTextBytes = 8 * 1024
const maxDescriptionBytes = 320
const maxSkills = 12
const skillName = /^[a-z0-9-]{1,64}$/
const skillPath = /^skills\/([^/]+)\/skill\.md$/i
const manifest = z.object({ name: z.string().regex(skillName), description: z.string().trim().min(1).max(1024) })

function readSkill(content: string, directory: string) {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(content)
  if (!match) return
  try {
    const meta = manifest.safeParse(parse(match[1], { maxAliasCount: 0, uniqueKeys: true }))
    const body = match[2].trim()
    if (meta.success && meta.data.name === directory && body) return { ...meta.data, body }
  } catch {
    // YAML errors are diagnostic data, and may contain untrusted file excerpts.
  }
}

const builtInRoot = new URL('../../../skills/', import.meta.url)
export const builtInSkills = readdirSync(builtInRoot, { withFileTypes: true }).filter(dir => dir.isDirectory()).map(dir => {
  const skill = readSkill(readFileSync(new URL(dir.name + '/SKILL.md', builtInRoot), 'utf8'), dir.name)
  if (!skill) throw new Error('Invalid built-in skill manifest.')
  return skill
})
const reservedSkills = new Set(builtInSkills.map(skill => skill.name))

/** Resolve guidance from the given project files. The result is JSON-serializable. */
export function projectGuidance(files: Record<string, string>): ProjectGuidance {
  const diagnostics: ProjectGuidanceDiagnostic[] = []
  const paths = Object.keys(files).sort()
  function report(path: string, code: ProjectGuidanceDiagnostic['code'], message: string) {
    diagnostics.push({ path, code, message })
  }
  function read(path: string) {
    const source = files[path]
    if (typeof source !== 'string' || !source.isWellFormed() || source.includes('\0') || !source.trim()) {
      report(path, 'invalid', 'Expected non-empty UTF-8 text without NUL.')
    } else if (Buffer.byteLength(source) > maxTextBytes) {
      report(path, 'too_large', 'Guidance files may contain up to 8 KiB.')
    } else return source.trim()
  }
  function readRoot(pattern: RegExp): ProjectGuidanceFile | null {
    const matches = paths.filter(path => pattern.test(path))
    if (matches.length > 1) {
      for (const path of matches) report(path, 'conflict', 'Multiple root files define the same guidance.')
      return null
    }
    const path = matches[0]
    const text = path && read(path)
    return text ? { path, text } : null
  }

  const instructions = readRoot(/^agents?\.md$/i)
  const memory = readRoot(/^memory\.md$/i)
  const matches = paths.flatMap(path => {
    const match = skillPath.exec(path)
    return match ? [{ path, directory: match[1] }] : []
  })
  const names = new Map<string, number>()
  for (const { directory } of matches) {
    const name = directory.toLowerCase()
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  const skills: ProjectSkill[] = []
  for (const { path, directory } of matches) {
    const name = directory.toLowerCase()
    if (reservedSkills.has(name) || names.get(name)! > 1) {
      report(path, 'conflict', 'Skill name conflicts with a built-in or another project skill.')
      continue
    }
    if (!skillName.test(directory)) {
      report(path, 'invalid', 'Skill directory must use a lowercase name with 1–64 letters, digits or hyphens.')
      continue
    }
    const source = read(path)
    if (!source) continue
    const skill = readSkill(source, directory)
    if (!skill) {
      report(path, 'invalid', 'Expected YAML name and description, matching directory name and a non-empty body.')
    } else if (Buffer.byteLength(skill.description) > maxDescriptionBytes) {
      report(path, 'too_large', 'Skill descriptions may contain up to 320 bytes.')
    } else if (skills.length >= maxSkills) {
      report(path, 'limit', 'A project may provide up to 12 skills.')
    } else {
      skills.push({ ...skill, path })
    }
  }
  return { instructions, memory, skills, diagnostics }
}
