import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export class Denied extends Error {}
export type Edit = { path: string, before: string, after: string }
export type Approve = (edit: Readonly<Edit>) => Promise<boolean>

const allowed = /\.(?:[cm]?[jt]sx?|md|txt)$/i
const valid = (part: string) => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part) && part !== 'node_modules'

export function workspace(directory: string) {
  const root = realpathSync(directory)
  if (!lstatSync(root).isDirectory()) throw new Error('Select a project directory.')

  function locate(path: string, folder: boolean) {
    if (folder && path === '.') return root
    if (!folder && !allowed.test(path)) throw new Denied('Unsupported file type.')
    let file = root
    for (const part of path.split('/')) {
      if (!valid(part)) throw new Denied('Path outside allowed project files.')
      file = join(file, part)
      if (lstatSync(file).isSymbolicLink()) throw new Denied('Symbolic links are disabled.')
    }
    return file
  }

  function read(path: string) {
    const file = locate(path, false)
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.size > 16384) {
        throw new Denied('Expected a single regular file up to 16 KiB.')
      }
      const data = readFileSync(fd)
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
      if (text.includes('\0')) throw new Denied('Binary files are disabled.')
      return { file, text, info }
    } finally {
      closeSync(fd)
    }
  }

  return {
    read: (path: string) => read(path).text,
    list(path: string) {
      return readdirSync(locate(path, true), { withFileTypes: true })
        .filter(e => valid(e.name) && (e.isDirectory() || (e.isFile() && allowed.test(e.name))))
        .map(e => e.name + (e.isDirectory() ? '/' : '')).sort().slice(0, 100).join('\n')
    },
    async edit({ path, before, after }: Edit, approve: Approve) {
      const initial = read(path)
      const at = initial.text.indexOf(before)
      if (!before || at < 0 || at !== initial.text.lastIndexOf(before) || before === after) {
        throw new Error('Expected exactly one match and a changed replacement.')
      }
      const updated = initial.text.replace(before, () => after)
      if (!updated.isWellFormed() || Buffer.byteLength(updated) > 16384 || updated.includes('\0')) throw new Denied('Invalid output file.')
      if (!await approve({ path, before, after })) throw new Denied('Edit not approved.')

      // Never carry approval across a file change or write through the old inode.
      const { file, info, text } = read(path)
      if (info.ino !== initial.info.ino || text !== initial.text) throw new Denied('File changed. Read it again.')
      const tmp = file + '.' + randomUUID() + '.tmp'
      const fd = openSync(tmp, 'wx', 0o600)
      try {
        try { writeFileSync(fd, updated) } finally { closeSync(fd) }
        chmodSync(tmp, info.mode & 0o777)
        renameSync(tmp, file)
      } catch (error) {
        unlinkSync(tmp)
        throw error
      }
      return { text: 'Edited ' + path + '. Read or check the file to verify.',
        editDigest: createHash('sha256').update(updated).digest('hex') }
    },
  }
}
