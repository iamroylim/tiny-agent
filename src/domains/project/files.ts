import { fileLimit, fileBytes, projectBytes, pathBytes, isProjectPath, isFilePath } from './path.js'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'
import { checkJS, outputLimit as checkOutputLimit } from '../../sandbox/mcp.ts'
import type { Call, Result } from '../../core/runtime.ts'

export type ProjectFiles = Record<string, string>

const outputBytes = 16 * 1024
function isPlainRecord(value: unknown): value is ProjectFiles {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const projectText = (maxBytes: number) => z.string().max(maxBytes)
  .refine(text => text.isWellFormed() && !text.includes('\0') && Buffer.byteLength(text) <= maxBytes,
    `Expected UTF-8 text without NUL and at most ${maxBytes} bytes.`)
const content = projectText(fileBytes)

export const projectFilesSchema = z.custom<ProjectFiles>(isPlainRecord, 'Expected a project file map.')
  .superRefine((files, ctx) => {
    const keys = Reflect.ownKeys(files)
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
    if (keys.length > fileLimit) return issue('Project exceeds 200 files.')
    const entries = new Map<string, string>()
    let bytes = 0
    for (const path of keys) {
      if (typeof path !== 'string' || !isFilePath(path)) return issue('Invalid project file path.')
      const property = Object.getOwnPropertyDescriptor(files, path)
      if (!property?.enumerable || !('value' in property)) return issue('Expected a plain project file entry.')
      const parsed = content.safeParse(property.value)
      if (!parsed.success) return issue('Each file must be UTF-8 text without NUL and at most 256 KiB.')
      bytes += Buffer.byteLength(parsed.data)
      if (bytes > projectBytes) return issue('Project exceeds 2 MiB of file content.')

      let prefix = ''
      for (const part of path.split('/')) {
        prefix += part
        const key = prefix.normalize('NFC').toLowerCase()
        if (prefix !== path) prefix += '/'
        const previous = entries.get(key)
        if (previous !== undefined && previous !== prefix) return issue('Conflicting project file or directory paths.')
        entries.set(key, prefix)
      }
    }
  })

const filePath = z.string().min(1).max(pathBytes).refine(isFilePath,
  'Expected a supported relative project file path.')
const scope = z.string().min(1).max(pathBytes).refine(path => path === '.' || isProjectPath(path),
  'Expected a relative project path or ".".')
const lineNumber = z.number().int().min(1).max(fileBytes + 1)
const resultLimit = z.number().int().min(1).max(100)

const definitions = {
  list_files: ['List sorted project-relative file paths recursively. Omit path or use "." for the root. offset is zero-based.',
    z.strictObject({ path: scope.optional(), offset: z.number().int().min(0).max(fileLimit).optional(),
      limit: resultLimit.optional() })],
  read_file: ['Read a project file. startLine and endLine are 1-based and inclusive. Defaults to the first 100 lines. Use startColumn to continue a truncated long line.',
    z.strictObject({ path: filePath, startLine: lineNumber.optional(), endLine: lineNumber.optional(),
      startColumn: lineNumber.optional() })],
  edit_file: ['Replace exactly one literal occurrence in an existing file. Use enough unchanged context to make before unique. Requires approval.',
    z.strictObject({ path: filePath, before: content.min(1), after: content })],
  write_file: ['Create or overwrite a project file with its complete content. Requires approval.',
    z.strictObject({ path: filePath, content })],
  search_files: ['Search for a case-sensitive literal on individual lines. Restrict path to a file or directory, or omit it for the root.',
    z.strictObject({ query: projectText(256).min(1).refine(query => !/[\r\n]/.test(query)),
      path: scope.optional(), limit: resultLimit.optional() })],
  check_js: ['Evaluate a synchronous expression in a fresh QuickJS context against a project .js, .mjs or .cjs file up to 16 KiB. No modules or Node APIs.',
    z.strictObject({ path: filePath, expression: projectText(1024).min(1).refine(expression => expression.trim().length > 0) })],
} as const

export const projectTools = Object.entries(definitions).map(([name, [description, schema]]) => ({
  type: 'function', function: { name, description, parameters: z.toJSONSchema(schema) },
}))

class ProjectError extends Error {}
type Change = { path: string, before: string, after: string }

function validateProject(files: ProjectFiles) {
  const validation = projectFilesSchema.safeParse(files)
  if (!validation.success) throw new ProjectError(validation.error.issues[0].message)
  return validation.data
}

function readSource(files: ProjectFiles, path: string) {
  if (!Object.hasOwn(files, path)) throw new ProjectError('Project file not found.')
  return files[path]
}

function candidateChange(files: ProjectFiles, call: Call): { change: Change, files: ProjectFiles } {
  let change: Change
  if (call.name === 'edit_file') {
    const { path, before, after } = definitions.edit_file[1].parse(call.args)
    const source = readSource(files, path)
    const at = source.indexOf(before)
    if (at < 0 || at !== source.lastIndexOf(before)) throw new ProjectError('Expected exactly one match for before.')
    if (before === after) throw new ProjectError('Replacement would leave the file unchanged.')
    change = { path, before: source, after: source.slice(0, at) + after + source.slice(at + before.length) }
  } else if (call.name === 'write_file') {
    const { path, content } = definitions.write_file[1].parse(call.args)
    const exists = Object.hasOwn(files, path)
    const before = exists ? files[path] : ''
    if (exists && before === content) throw new ProjectError('Write would leave the file unchanged.')
    change = { path, before, after: content }
  } else {
    throw new ProjectError('Only edit_file and write_file propose a change.')
  }
  return { change, files: validateProject({ ...files, [change.path]: change.after }) }
}

function errorText(error: unknown) {
  if (error instanceof ProjectError) return error.message
  if (error instanceof z.ZodError) return 'Invalid arguments. Check the tool schema.'
  return 'Project tool failed.'
}

export function proposeChange(files: ProjectFiles, call: Call): Change | { error: string } {
  try {
    return candidateChange(validateProject(files), call).change
  } catch (error) {
    return { error: errorText(error) }
  }
}

function utf8Prefix(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text
  let end = 0
  let bytes = 0
  for (const char of text) {
    bytes += Buffer.byteLength(char)
    if (bytes > limit) break
    end += char.length
  }
  return text.slice(0, end)
}

function pathsIn(files: ProjectFiles, path: string, includeFile = false) {
  if (includeFile && Object.hasOwn(files, path)) return [path]
  const paths = Object.keys(files).filter(name => path === '.' || name.startsWith(path + '/')).sort()
  if (!paths.length && path !== '.') throw new ProjectError('Project directory not found.')
  return paths
}

function displayLines(lines: Iterable<string>, limit: number, empty: string, more: (count: number) => string) {
  const output: string[] = []
  let bytes = 0
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 1
    if (output.length === limit || bytes > outputBytes - 128) {
      output.push(more(output.length))
      break
    }
    output.push(line)
  }
  return output.join('\n') || empty
}

function readLines(files: ProjectFiles, args: z.infer<typeof definitions.read_file[1]>) {
  const { path, startLine = 1, startColumn = 1, endLine = startLine + 99 } = args
  const lines = readSource(files, path).split(/(?<=\n)/)
  const last = Math.min(endLine, lines.length)
  if (startLine > last) throw new ProjectError('Requested line range is outside the file or reversed.')
  const first = [...lines[startLine - 1]]
  if (startColumn > first.length + 1) throw new ProjectError('startColumn is outside the first requested line.')
  const text = first.slice(startColumn - 1).join('') + lines.slice(startLine, last).join('')
  const header = `${path} (lines ${startLine}-${last} of ${lines.length}, startColumn ${startColumn})\n`
  const excerpt = utf8Prefix(text, outputBytes - Buffer.byteLength(header) - 128)
  if (excerpt === text) return header + text
  const read = excerpt.split('\n')
  const nextLine = startLine + read.length - 1
  const nextColumn = (read.length === 1 ? startColumn : 1) + [...read.at(-1)!].length
  return header + excerpt + `\n[Output truncated. Continue with startLine=${nextLine}, startColumn=${nextColumn}.]`
}

function* findLines(files: ProjectFiles, paths: string[], query: string) {
  for (const path of paths) {
    const lines = files[path].split('\n')
    for (const [i, raw] of lines.entries()) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      const at = line.indexOf(query)
      if (at < 0) continue
      const left = [...line.slice(0, at)]
      const snippet = (left.length > 40 ? '…' : '') + left.slice(-40).join('') + line.slice(at)
      const excerpt = utf8Prefix(snippet, 512)
      yield `${path}:${i + 1}:${left.length + 1}: ${excerpt}${excerpt === snippet ? '' : '…'}`
    }
  }
}

export async function executeProjectTool(
  files: ProjectFiles, call: Call, approved: boolean, signal?: AbortSignal,
): Promise<{ files: ProjectFiles, result: Result }> {
  signal?.throwIfAborted()
  const reply = (status: Result['status'], text: string) => ({ files, result: { status, text } })
  try {
    validateProject(files)
    switch (call.name) {
      case 'list_files': {
        const { path = '.', offset = 0, limit = 50 } = definitions.list_files[1].parse(call.args)
        const paths = pathsIn(files, path).slice(offset)
        return reply('ok', displayLines(paths, limit, 'No files.', count => `[More files. Use offset=${offset + count}.]`))
      }
      case 'read_file':
        return reply('ok', readLines(files, definitions.read_file[1].parse(call.args)))
      case 'search_files': {
        const { path = '.', query, limit = 30 } = definitions.search_files[1].parse(call.args)
        const matches = findLines(files, pathsIn(files, path, true), query)
        return reply('ok', displayLines(matches, limit, 'No matches.', () => '[More matches. Narrow the path or query.]'))
      }
      case 'edit_file':
      case 'write_file': {
        if (approved !== true) return reply('denied', 'Project change requires approval.')
        const next = candidateChange(files, call)
        const { path, after } = next.change
        const verb = call.name === 'edit_file' ? 'Edited' : Object.hasOwn(files, path) ? 'Updated' : 'Created'
        return { files: next.files, result: { status: 'ok', text: `${verb} ${path}.`,
          editDigest: createHash('sha256').update(after).digest('hex') } }
      }
      case 'check_js': {
        const { path, expression } = definitions.check_js[1].parse(call.args)
        if (!/\.[cm]?js$/i.test(path)) throw new ProjectError('Expected a JavaScript file (.js, .mjs or .cjs).')
        try {
          const checked = await checkJS(readSource(files, path), expression, signal)
          signal?.throwIfAborted()
          const text = checked.toWellFormed().replaceAll('\0', '\\0')
          if (Buffer.byteLength(text) > checkOutputLimit) throw new ProjectError('JS output exceeds 4 KiB.')
          return reply('ok', text)
        } catch (error) {
          signal?.throwIfAborted()
          const text = error instanceof Error ? utf8Prefix(error.message.toWellFormed().replaceAll('\0', '\\0'), 512)
            : 'JS check failed.'
          return reply('error', text)
        }
      }
      default:
        return reply('denied', 'Unknown project tool.')
    }
  } catch (error) {
    signal?.throwIfAborted()
    return reply('error', errorText(error))
  }
}

const tarBlock = 512

function tarEntry(name: string, type: '0' | 'x', data: Buffer) {
  const header = Buffer.alloc(tarBlock)
  header.write(name, 0, 100, 'ascii')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(type, 156, 'ascii')
  header.write('ustar\0' + '00', 257, 'ascii')
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  return [header, data, Buffer.alloc((tarBlock - data.length % tarBlock) % tarBlock)]
}

function paxPath(path: string) {
  const value = ` path=${path}\n`
  const bytes = Buffer.byteLength(value)
  // PAX counts the decimal length field itself in each record.
  let size = bytes + 1
  while (size !== bytes + String(size).length) size = bytes + String(size).length
  return Buffer.from(size + value)
}

export function projectDownload(files: ProjectFiles): Buffer {
  validateProject(files)
  const chunks: Buffer[] = []
  for (const [i, path] of Object.keys(files).sort().entries()) {
    const data = Buffer.from(files[path])
    if (/^[\x20-\x7e]{1,100}$/.test(path)) {
      chunks.push(...tarEntry(path, '0', data))
    } else {
      const name = `file-${i}`
      chunks.push(...tarEntry(`PaxHeaders/${name}`, 'x', paxPath(path)), ...tarEntry(name, '0', data))
    }
  }
  chunks.push(Buffer.alloc(tarBlock * 2))
  return gzipSync(Buffer.concat(chunks))
}
