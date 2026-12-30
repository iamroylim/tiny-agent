import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { streamLimit } from './shell-workspace.ts'

export function runProcess(file: string, args: string[], options: {
  cwd?: string, env?: NodeJS.ProcessEnv, signal: AbortSignal,
}) {
  const { cwd, env = {}, signal } = options
  signal.throwIfAborted()
  return new Promise<{ stdout: string, stderr: string, exitCode: number }>((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
    const sizes = { stdout: 0, stderr: 0 }
    let failure: Error | undefined

    function kill() {
      if (!child.pid) return
      try { process.kill(-child.pid, 'SIGKILL') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          failure ??= new Error('Failed to terminate sandbox process group.', { cause: error })
        }
      }
    }
    const abort = () => kill()
    signal.addEventListener('abort', abort, { once: true })
    for (const channel of ['stdout', 'stderr'] as const) {
      child[channel].on('data', (data: Buffer) => {
        sizes[channel] += data.length
        if (sizes[channel] > streamLimit) {
          failure ??= new Error('Sandbox output exceeds 16 KiB per stream.')
          kill()
        } else {
          streams[channel].push(data)
        }
      })
    }
    child.once('error', error => { failure ??= error })
    child.once('exit', kill)
    child.once('close', (code, sig) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else if (failure) reject(failure)
      else resolve({
        stdout: Buffer.concat(streams.stdout).toString('utf8'),
        stderr: Buffer.concat(streams.stderr).toString('utf8'),
        exitCode: code ?? (sig ? 128 + constants.signals[sig] : 1),
      })
    })
  })
}
