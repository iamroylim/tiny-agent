import { spawnSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { runProcess } from './process.ts'
import { freshWorkspace, readSource } from './workspace.ts'

const launcher = '/usr/bin/sandbox-exec'
const profile = `
(version 1)
(deny default)
(allow process-exec
  (literal "/bin/bash" "/bin/cat" "/bin/ls" "/usr/bin/head" "/usr/bin/tail"
    "/usr/bin/grep" "/usr/bin/sed" "/usr/bin/wc" "/usr/bin/sort" "/usr/bin/uniq"
    "/usr/bin/cut" "/usr/bin/tr" "/usr/bin/diff" "/usr/bin/cmp"))
(allow file-read*
  (subpath (param "WORK"))
  (subpath "/usr/lib") (subpath "/System/Library")
  (subpath "/bin") (subpath "/usr/bin")
  (literal "/" "/dev/null" "/dev/urandom"))
(allow file-write* (subpath (param "WORK")))
(allow sysctl-read)
`

export function seatbeltAvailable() {
  if (process.platform !== 'darwin' || process.getuid?.() === 0) return false
  const probe = spawnSync(launcher, ['-D', 'WORK=/dev/null', '-p', profile, '/bin/bash', '--noprofile', '--norc', '-c', ':'], {
    env: {}, stdio: 'ignore', timeout: 1_000, killSignal: 'SIGKILL',
  })
  return probe.status === 0
}

export async function runSeatbelt(command: string, source: string, signal: AbortSignal) {
  const root = await freshWorkspace(source)
  try {
    // With process-fork denied, the shell can run builtins or exec one allowlisted binary.
    const script = 'ulimit -c 0 && ulimit -f 64 && ulimit -t 3 && ulimit -n 64 || exit 125\n' + command
    const output = await runProcess(launcher, ['-D', 'WORK=' + root, '-p', profile, '/bin/bash', '--noprofile', '--norc', '-c', script], {
      cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, LC_ALL: 'C' }, signal,
    })
    signal.throwIfAborted()
    return { ...output, source: output.exitCode === 0 ? await readSource(join(root, 'sum.js')) : source }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
