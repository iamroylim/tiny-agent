import { randomBytes } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { compose } from '../infra/docker/compose.ts'

function dockerSecret() {
  const state = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tiny-agent', 'compose')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const path = join(state, 's3-secret')
  try {
    lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const temporary = mkdtempSync(join(state, '.secret-'))
    try {
      const candidate = join(temporary, 's3-secret')
      writeFileSync(candidate, randomBytes(24).toString('hex') + '\n', { mode: 0o600 })
      try { linkSync(candidate, path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    } finally {
      rmSync(temporary, { force: true, recursive: true })
    }
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Compose S3 密钥必须是权限为 0600 的普通文件。')
  const secret = readFileSync(path, 'utf8').trim()
  if (!/^[0-9a-f]{48}$/.test(secret)) throw new Error('Compose S3 密钥文件格式无效。')
  return secret
}

const modes = new Map([
  ['up', ['up', '-d', '--build']],
  ['down', ['down']],
  ['status', ['ps']],
  ['redis-off', ['stop', 'redis']],
  ['redis-on', ['start', 'redis']],
])
const args = modes.get(process.argv[2] ?? 'up')
if (!args) throw new Error('Choose up, status, down, redis-off or redis-on.')
try {
  const port = process.env.TINY_DOCKER_PORT ?? '4317'
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('TINY_DOCKER_PORT 必须在 0 到 65535 之间。')
  compose('tiny-agent', process.env.TINY_DOCKER_SECRET || dockerSecret(), port).run(args, { timeout: 300_000 })
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Compose 命令失败')
  process.exitCode = 1
}
