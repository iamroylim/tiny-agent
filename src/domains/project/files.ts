import { fileLimit, fileBytes, projectBytes, pathBytes, isProjectPath, isFilePath } from './path.js'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'
import { checkJS, outputLimit as checkOutputLimit } from '../../sandbox/js-check-client.ts'
import { runProjectCheck } from '../../sandbox/project-check.ts'
import type { ToolCall, ToolResult } from '../../core/runtime.ts'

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

export const projectCheckSchema = z.strictObject({
  kind: z.enum(['test', 'typecheck', 'syntax']),
  paths: z.array(filePath).min(1).max(20).optional(),
})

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
  delete_file: ['Delete an existing project file. Requires approval.',
    z.strictObject({ path: filePath })],
  rename_file: ['Rename or move an existing project file to a new path without overwriting an existing file. Requires approval.',
    z.strictObject({ from: filePath, to: filePath })],
  search_files: ['Search for a case-sensitive literal on individual lines. Restrict path to a file or directory, or omit it for the root.',
    z.strictObject({ query: projectText(256).min(1).refine(query => !/[\r\n]/.test(query)),
      path: scope.optional(), limit: resultLimit.optional() })],
  diff_files: ['Show a unified diff between the session base files and the current workspace files. Optionally filter by path.',
    z.strictObject({ path: scope.optional() })],
  check_js: ['Evaluate a synchronous expression in a fresh QuickJS context against a project .js, .mjs or .cjs file up to 16 KiB. No modules or Node APIs.',
    z.strictObject({ path: filePath, expression: projectText(1024).min(1).refine(expression => expression.trim().length > 0) })],
  run_project_check: ['Run isolated multi-file verification against a disposable copy of the workspace: test (node --test for JS/TS), typecheck (tsc --noEmit), or syntax (node --check). Read-only to workspace files.',
    projectCheckSchema],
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

function candidateChange(files: ProjectFiles, call: ToolCall): { change: Change, files: ProjectFiles } {
  let change: Change
  let nextFiles: ProjectFiles
  if (call.name === 'edit_file') {
    const { path, before, after } = definitions.edit_file[1].parse(call.args)
    const source = readSource(files, path)
    const at = source.indexOf(before)
    if (at < 0 || at !== source.lastIndexOf(before)) throw new ProjectError('Expected exactly one match for before.')
    if (before === after) throw new ProjectError('Replacement would leave the file unchanged.')
    change = { path, before: source, after: source.slice(0, at) + after + source.slice(at + before.length) }
    nextFiles = { ...files, [change.path]: change.after }
  } else if (call.name === 'write_file') {
    const { path, content } = definitions.write_file[1].parse(call.args)
    const exists = Object.hasOwn(files, path)
    const before = exists ? files[path] : ''
    if (exists && before === content) throw new ProjectError('Write would leave the file unchanged.')
    change = { path, before, after: content }
    nextFiles = { ...files, [change.path]: change.after }
  } else if (call.name === 'delete_file') {
    const { path } = definitions.delete_file[1].parse(call.args)
    const source = readSource(files, path)
    change = { path, before: source, after: '' }
    nextFiles = { ...files }
    delete nextFiles[path]
  } else if (call.name === 'rename_file') {
    const { from, to } = definitions.rename_file[1].parse(call.args)
    const source = readSource(files, from)
    if (from === to) throw new ProjectError('Rename source and destination must differ.')
    if (Object.hasOwn(files, to)) throw new ProjectError('Destination file already exists.')
    change = { path: `${from} -> ${to}`, before: from, after: to }
    nextFiles = { ...files }
    delete nextFiles[from]
    nextFiles[to] = source
  } else {
    throw new ProjectError('Only edit_file, write_file, delete_file and rename_file propose a change.')
  }
  return { change, files: validateProject(nextFiles) }
}

function errorText(error: unknown) {
  if (error instanceof ProjectError) return error.message
  if (error instanceof z.ZodError) return 'Invalid arguments. Check the tool schema.'
  return 'Project tool failed.'
}

export function proposeChange(files: ProjectFiles, call: ToolCall): Change | { error: string } {
  try {
    return candidateChange(validateProject(files), call).change
  } catch (error) {
    return { error: errorText(error) }
  }
}

export function applyApprovedChange(files: ProjectFiles, call: ToolCall): ProjectFiles {
  return candidateChange(validateProject(files), call).files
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

function splitLines(text: string): { lines: string[], trailingNewline: boolean } {
  if (!text) return { lines: [], trailingNewline: false }
  const trailingNewline = text.endsWith('\n')
  const lines = text.split('\n')
  if (trailingNewline) lines.pop()
  return { lines, trailingNewline }
}

function diffHunks(oldLines: string[], newLines: string[], oldTrailing: boolean, newTrailing: boolean): string[] {
  const m = oldLines.length
  const n = newLines.length
  // Avoid quadratic memory on very large files by emitting a single replacement hunk.
  if (m * n > 250_000) {
    return [
      `@@ -${m ? 1 : 0},${m} +${n ? 1 : 0},${n} @@`,
      ...oldLines.map(line => '-' + line),
      ...(m && !oldTrailing ? ['\\ No newline at end of file'] : []),
      ...newLines.map(line => '+' + line),
      ...(n && !newTrailing ? ['\\ No newline at end of file'] : []),
    ]
  }
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  type Op = { kind: ' ' | '-' | '+', line: string, oldNo: number, newNo: number }
  const ops: Op[] = []
  let i = 0, j = 0
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: ' ', line: oldLines[i], oldNo: i + 1, newNo: j + 1 })
      i++; j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: '-', line: oldLines[i], oldNo: i + 1, newNo: j + 1 })
      i++
    } else {
      ops.push({ kind: '+', line: newLines[j], oldNo: i + 1, newNo: j + 1 })
      j++
    }
  }
  while (i < m) { ops.push({ kind: '-', line: oldLines[i], oldNo: i + 1, newNo: j + 1 }); i++ }
  while (j < n) { ops.push({ kind: '+', line: newLines[j], oldNo: i + 1, newNo: j + 1 }); j++ }

  // If an unchanged matched line terminates one side without a trailing newline while the other side
  // has a trailing newline (or additional lines after it), split it into -/+ so the marker is preserved per side.
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx]
    if (op.kind !== ' ') continue
    const oldMissingNl = op.oldNo === m && !oldTrailing
    const newMissingNl = op.newNo === n && !newTrailing
    if (oldMissingNl !== newMissingNl) {
      ops.splice(
        idx,
        1,
        { kind: '-', line: op.line, oldNo: op.oldNo, newNo: op.newNo },
        { kind: '+', line: op.line, oldNo: op.oldNo, newNo: op.newNo },
      )
      idx++
    }
  }

  const context = 3
  const changed = ops.flatMap((op, idx) => op.kind === ' ' ? [] : [idx])
  if (!changed.length) return []
  const ranges: [number, number][] = []
  for (const idx of changed) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length - 1, idx + context)
    const prev = ranges.at(-1)
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end)
    else ranges.push([start, end])
  }
  const out: string[] = []
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1)
    const oldCount = slice.filter(op => op.kind !== '+').length
    const newCount = slice.filter(op => op.kind !== '-').length
    const oldStart = oldCount ? slice.find(op => op.kind !== '+')!.oldNo : Math.max(0, slice[0].oldNo - 1)
    const newStart = newCount ? slice.find(op => op.kind !== '-')!.newNo : Math.max(0, slice[0].newNo - 1)
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let k = 0; k < slice.length; k++) {
      const op = slice[k]
      out.push(op.kind + op.line)
      if (op.kind === '-' && op.oldNo === m && !oldTrailing) out.push('\\ No newline at end of file')
      if (op.kind === '+' && op.newNo === n && !newTrailing) out.push('\\ No newline at end of file')
      if (op.kind === ' ' && op.oldNo === m && !oldTrailing && !newTrailing) out.push('\\ No newline at end of file')
    }
  }
  return out
}

export function unifiedDiff(baseFiles: ProjectFiles, currentFiles: ProjectFiles, scopePath = '.'): string {
  const all = new Set([...Object.keys(baseFiles), ...Object.keys(currentFiles)])
  const inScope = [...all].filter(path =>
    scopePath === '.' || path === scopePath || path.startsWith(scopePath + '/'),
  ).sort()
  const sections: string[] = []
  for (const path of inScope) {
    const had = Object.hasOwn(baseFiles, path)
    const has = Object.hasOwn(currentFiles, path)
    const before = had ? baseFiles[path] : ''
    const after = has ? currentFiles[path] : ''
    if (had && has && before === after) continue
    const oldSplit = had ? splitLines(before) : { lines: [], trailingNewline: true }
    const newSplit = has ? splitLines(after) : { lines: [], trailingNewline: true }
    const hunks = diffHunks(oldSplit.lines, newSplit.lines, oldSplit.trailingNewline, newSplit.trailingNewline)
    const header = [
      `--- ${had ? 'a/' + path : '/dev/null'}`,
      `+++ ${has ? 'b/' + path : '/dev/null'}`,
    ]
    sections.push([...header, ...(hunks.length ? hunks : ['@@ -0,0 +0,0 @@'])].join('\n'))
  }
  if (!sections.length) return 'No changes.'
  const joined = sections.join('\n')
  if (Buffer.byteLength(joined) <= outputBytes) return joined
  return utf8Prefix(joined, outputBytes - 64) + '\n[Diff truncated. Filter with path to view specific files.]'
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
  files: ProjectFiles, call: ToolCall, approved: boolean, signal?: AbortSignal, baseFiles?: ProjectFiles,
): Promise<{ files: ProjectFiles, result: ToolResult }> {
  signal?.throwIfAborted()
  const reply = (status: ToolResult['status'], text: string) => ({ files, result: { status, text } })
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
      case 'diff_files': {
        const { path = '.' } = definitions.diff_files[1].parse(call.args)
        return reply('ok', unifiedDiff(baseFiles ?? files, files, path))
      }
      case 'edit_file':
      case 'write_file':
      case 'delete_file':
      case 'rename_file': {
        if (approved !== true) return reply('denied', 'Project change requires approval.')
        const next = candidateChange(files, call)
        const { path, after } = next.change
        let text: string
        let digestInput: string
        if (call.name === 'delete_file') {
          text = `Deleted ${path}.`
          digestInput = `DELETED:${path}`
        } else if (call.name === 'rename_file') {
          const { from, to } = definitions.rename_file[1].parse(call.args)
          text = `Renamed ${from} to ${to}.`
          digestInput = `RENAMED:${from}->${to}:${next.files[to]}`
        } else {
          const verb = call.name === 'edit_file' ? 'Edited' : Object.hasOwn(files, path) ? 'Updated' : 'Created'
          text = `${verb} ${path}.`
          digestInput = after
        }
        return { files: next.files, result: { status: 'ok', text,
          editDigest: createHash('sha256').update(digestInput).digest('hex') } }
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
      case 'run_project_check': {
        const parsed = projectCheckSchema.parse(call.args)
        try {
          const check = await runProjectCheck(files, parsed, signal)
          signal?.throwIfAborted()
          const payload = JSON.stringify({
            kind: check.kind,
            sandbox: check.sandbox,
            passed: check.passed,
            exitCode: check.exitCode,
            targets: check.targets,
            stdout: utf8Prefix(check.stdout, 6 * 1024),
            stderr: utf8Prefix(check.stderr, 6 * 1024),
          })
          return reply(check.passed ? 'ok' : 'error', payload)
        } catch (error) {
          signal?.throwIfAborted()
          return reply('error', error instanceof Error ? utf8Prefix(error.message, 512) : 'Project check failed.')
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
