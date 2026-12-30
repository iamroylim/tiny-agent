import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileBytes, fileLimit, isFilePath, projectBytes } from '../domains/project/path.js'

export const sourceLimit = 16 * 1024
export const streamLimit = 16 * 1024
export type WorkspaceFiles = Record<string, string>

export function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= limit
}

async function readBoundedFile(file: string, limit: number, label: string) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error(`Invalid ${label} file.`)
    const data = Buffer.alloc(limit + 1)
    let size = 0
    while (size < data.length) {
      const { bytesRead } = await fd.read(data, size, data.length - size)
      if (!bytesRead) break
      size += bytesRead
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, size))
    if (size > limit || !validText(text, limit)) throw new Error(`Invalid ${label} content.`)
    return { text, bytes: size }
  } finally {
    await fd.close()
  }
}

export async function readSource(file: string) {
  return (await readBoundedFile(file, sourceLimit, 'sum.js')).text
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function workspaceDigest(files: WorkspaceFiles) {
  const hash = createHash('sha256')
  for (const path of Object.keys(files).sort()) {
    hash.update(path)
    hash.update('\0')
    hash.update(files[path])
    hash.update('\0')
  }
  return hash.digest('hex')
}

async function cacheDirectory(path: string) {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid sandbox NAS cache directory.')
  }
  return path
}

export async function materialize(source: string, sessionId: string | null, mount: string | undefined) {
  if (mount === undefined || sessionId === null) return source
  if (!isAbsolute(mount)) throw new Error('TINY_SANDBOX_NAS_ROOT must be an absolute directory.')
  const root = await realpath(mount)
  if (!(await stat(root)).isDirectory()) throw new Error('Invalid sandbox NAS root.')
  const store = await cacheDirectory(join(root, 'tiny-agent-sum-v1'))
  const versions = await cacheDirectory(join(store, digest(sessionId)))
  const file = join(versions, digest(source) + '.js')
  const cached = await readSource(file).catch(() => undefined)
  if (cached === source) return cached
  // Every writer for a version has identical authoritative bytes. Publish the complete file with one rename.
  const stage = await mkdtemp(join(versions, '.stage-'))
  try {
    const copy = join(stage, 'sum.js')
    await writeFile(copy, source, { flag: 'wx', mode: 0o600 })
    await rename(copy, file)
    return source
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function freshWorkspace(source: string) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'tiny-shell-'))
  try {
    await writeFile(join(root, 'sum.js'), source, { flag: 'wx', mode: 0o600 })
    return root
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export async function freshProjectWorkspace(files: WorkspaceFiles) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'tiny-project-'))
  try {
    let totalBytes = 0
    const paths = Object.keys(files).sort()
    if (paths.length > fileLimit) throw new Error('Project exceeds 200 files.')
    for (const rel of paths) {
      if (!isFilePath(rel)) throw new Error('Invalid project file path.')
      const text = files[rel]
      if (!validText(text, fileBytes)) throw new Error('Invalid project file content.')
      totalBytes += Buffer.byteLength(text)
      if (totalBytes > projectBytes) throw new Error('Project exceeds 2 MiB of file content.')
      const full = join(root, rel)
      await mkdir(dirname(full), { recursive: true, mode: 0o700 })
      await writeFile(full, text, { flag: 'wx', mode: 0o600 })
    }
    return root
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export async function readProjectWorkspace(root: string): Promise<WorkspaceFiles> {
  const files: WorkspaceFiles = {}
  let totalBytes = 0
  let count = 0
  async function walk(dir: string, prefix: string) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      const info = await lstat(full)
      if (info.isSymbolicLink()) throw new Error('Symbolic links are not allowed in project workspace.')
      if (info.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
          throw new Error(`Unsupported directory in project workspace: ${rel}`)
        }
        await walk(full, rel)
        continue
      }
      if (!info.isFile()) throw new Error(`Unsupported file type in project workspace: ${rel}`)
      if (!isFilePath(rel)) throw new Error(`Invalid project file path: ${rel}`)
      if (++count > fileLimit) throw new Error('Project exceeds 200 files.')
      const { text, bytes } = await readBoundedFile(full, fileBytes, rel)
      totalBytes += bytes
      if (totalBytes > projectBytes) throw new Error('Project exceeds 2 MiB of file content.')
      files[rel] = text
    }
  }
  await walk(root, '')
  return files
}
