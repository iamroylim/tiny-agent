import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runProcess } from './process.ts'
import { freshProjectWorkspace, freshWorkspace, readProjectWorkspace, readSource, type WorkspaceFiles } from './shell-workspace.ts'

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

function escapeSeatbeltString(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function projectProfile(readOnlyDirs: string[], writableDirs: string[], extraExec: string[]) {
  const execLiterals = [
    '/bin/bash', '/bin/sh', '/bin/cat', '/bin/ls', '/bin/mkdir', '/bin/rm', '/bin/mv', '/bin/cp', '/bin/test', '/bin/[',
    '/usr/bin/env', '/usr/bin/head', '/usr/bin/tail', '/usr/bin/grep', '/usr/bin/sed', '/usr/bin/wc',
    '/usr/bin/sort', '/usr/bin/uniq', '/usr/bin/cut', '/usr/bin/tr', '/usr/bin/diff', '/usr/bin/cmp',
    '/usr/bin/find', '/usr/bin/printf', '/usr/bin/true', '/usr/bin/false',
    ...extraExec,
  ].map(item => `"${escapeSeatbeltString(item)}"`).join(' ')
  const roSubpaths = [...new Set(readOnlyDirs)]
    .map(dir => `(subpath "${escapeSeatbeltString(dir)}")`).join('\n  ')
  const rwSubpaths = [...new Set(writableDirs)]
    .map(dir => `(subpath "${escapeSeatbeltString(dir)}")`).join('\n  ')
  return `
(version 1)
(deny default)
(allow process-fork)
(allow process-exec (literal ${execLiterals}))
(allow file-read-metadata)
(allow file-read*
  ${roSubpaths}
  ${rwSubpaths}
  (subpath "/usr/lib") (subpath "/System/Library") (subpath "/Library/Frameworks")
  (subpath "/usr/share") (subpath "/private/var/db") (subpath "/private/etc")
  (subpath "/bin") (subpath "/usr/bin")
  (literal "/" "/dev/null" "/dev/urandom" "/dev/zero"))
(allow file-write*
  ${rwSubpaths}
  (literal "/dev/null"))
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.system.logger"))
`
}

let cachedAvailable: boolean | undefined
export function seatbeltAvailable() {
  if (cachedAvailable !== undefined) return cachedAvailable
  if (process.platform !== 'darwin' || process.getuid?.() === 0) return cachedAvailable = false
  const probe = spawnSync(launcher, ['-D', 'WORK=/dev/null', '-p', profile, '/bin/bash', '--noprofile', '--norc', '-c', ':'], {
    env: {}, stdio: 'ignore', timeout: 1_000, killSignal: 'SIGKILL',
  })
  return cachedAvailable = probe.status === 0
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

export async function runSeatbeltExec(
  argv: string[],
  root: string,
  readOnlyDirs: string[],
  writableDirs: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const nodeReal = realpathSync(process.execPath)
  const nodePrefix = resolve(dirname(nodeReal), '..')
  const sbProfile = projectProfile([root, nodePrefix, ...readOnlyDirs], writableDirs, [nodeReal])
  return runProcess(launcher, ['-p', sbProfile, ...argv], { cwd: root, env, signal })
}

export async function runSeatbeltProject(command: string, files: WorkspaceFiles, signal: AbortSignal) {
  const root = await freshProjectWorkspace(files)
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'tiny-shell-tmp-'))
  try {
    const nodeReal = realpathSync(process.execPath)
    const nodePrefix = resolve(dirname(nodeReal), '..')
    const sbProfile = projectProfile([nodePrefix], [root, scratch], [nodeReal])
    const script = 'ulimit -c 0 && ulimit -f 4096 && ulimit -t 15 || exit 125\n' + command
    const output = await runProcess(launcher, ['-p', sbProfile, '/bin/bash', '--noprofile', '--norc', '-c', script], {
      cwd: root,
      env: { PATH: `${dirname(nodeReal)}:/usr/bin:/bin`, HOME: scratch, TMPDIR: scratch, LC_ALL: 'C', NO_COLOR: '1', CI: '1' },
      signal,
    })
    signal.throwIfAborted()
    return { ...output, files: output.exitCode === 0 ? await readProjectWorkspace(root) : files }
  } finally {
    await Promise.allSettled([
      rm(root, { recursive: true, force: true }),
      rm(scratch, { recursive: true, force: true }),
    ])
  }
}
