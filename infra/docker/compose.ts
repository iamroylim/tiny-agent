import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))

export function docker(args: string[], env: NodeJS.ProcessEnv, timeout: number, capture = false) {
  const result = spawnSync('docker', args, {
    cwd: root, env, timeout, encoding: 'utf8', killSignal: 'SIGKILL',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  })
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') throw new Error('需要 Docker Compose。内嵌模式可用 npm run dev。')
  if (code === 'ETIMEDOUT') throw new Error('Docker 命令超时 · ' + args.join(' '))
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Docker 命令失败 · ' + args.join(' '))
  return result.stdout?.trim() ?? ''
}

export function compose(project: string, secret: string, port: string) {
  const env = { ...process.env, TINY_DOCKER_SECRET: secret, TINY_DOCKER_PORT: port }
  const prefix = ['compose', '--env-file', '/dev/null', '--project-name', project, '--project-directory', root,
    '--file', fileURLToPath(new URL('../../compose.yaml', import.meta.url))]
  return {
    run: (args: string[], options: { timeout?: number, capture?: boolean } = {}) =>
      docker([...prefix, ...args], env, options.timeout ?? 60_000, options.capture),
    container: (verb: 'start' | 'stop', id: string) => docker([verb, id], env, 30_000, true),
  }
}
