import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const sourceLimit = 16 * 1024
export const streamLimit = 16 * 1024

export function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= limit
}

export async function readSource(file: string) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > sourceLimit) throw new Error('Invalid sum.js file.')
    const data = Buffer.alloc(sourceLimit + 1)
    let size = 0
    while (size < data.length) {
      const { bytesRead } = await fd.read(data, size, data.length - size)
      if (!bytesRead) break
      size += bytesRead
    }
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, size))
    if (size > sourceLimit || !validText(source, sourceLimit)) throw new Error('Invalid sum.js content.')
    return source
  } finally {
    await fd.close()
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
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
