import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runProcess } from './process.ts'
import { freshProjectWorkspace, freshWorkspace, readProjectWorkspace, readSource, type WorkspaceFiles } from './shell-workspace.ts'

const launcher = '/usr/bin/bwrap'

let cachedBwrap: { available: boolean, mountProc: boolean } | undefined

function probeBwrap(): { available: boolean, mountProc: boolean } {
  if (cachedBwrap !== undefined) return cachedBwrap
  if (process.platform !== 'linux' || process.getuid?.() === 0) {
    return cachedBwrap = { available: false, mountProc: false }
  }
  const nodeReal = realpathSync(process.execPath)
  const nodePrefix = resolve(dirname(nodeReal), '..')
  const common = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--ro-bind-try', '/usr', '/usr',
    '--ro-bind-try', '/bin', '/bin',
    '--ro-bind-try', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind-try', '/etc', '/etc',
    '--ro-bind', nodePrefix, nodePrefix,
  ]
  const withProc = spawnSync(launcher, [...common, '--proc', '/proc', '--', nodeReal, '-e', ''], {
    env: {}, stdio: 'ignore', timeout: 2_000, killSignal: 'SIGKILL',
  })
  if (withProc.status === 0) return cachedBwrap = { available: true, mountProc: true }
  // Hardened containers mask subpaths of /proc so unprivileged userns cannot mount a fresh procfs;
  // omit /proc completely inside the sandbox when Node runs cleanly without it.
  const withoutProc = spawnSync(launcher, [...common, '--', nodeReal, '-e', ''], {
    env: {}, stdio: 'ignore', timeout: 2_000, killSignal: 'SIGKILL',
  })
  if (withoutProc.status === 0) return cachedBwrap = { available: true, mountProc: false }
  return cachedBwrap = { available: false, mountProc: false }
}

function baseArgs(root: string, readOnlyDirs: string[], allowWrite: boolean) {
  const { mountProc } = probeBwrap()
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--dev', '/dev',
    ...(mountProc ? ['--proc', '/proc'] : []),
    '--tmpfs', '/tmp',
  ]
  for (const dir of ['/usr', '/bin', '/lib', '/lib64', '/etc']) {
    args.push('--ro-bind-try', dir, dir)
  }
  for (const dir of new Set(readOnlyDirs)) {
    args.push('--ro-bind', dir, dir)
  }
  args.push(allowWrite ? '--bind' : '--ro-bind', root, root, '--chdir', root)
  return args
}

export function bwrapAvailable() {
  return probeBwrap().available
}

export async function runBwrapExec(
  argv: string[],
  root: string,
  readOnlyDirs: string[],
  writableDirs: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const nodeReal = realpathSync(process.execPath)
  const nodePrefix = resolve(dirname(nodeReal), '..')
  const ro = [...readOnlyDirs, nodePrefix]
  const args = baseArgs(root, ro, writableDirs.includes(root))
  for (const dir of new Set(writableDirs)) {
    if (dir !== root) args.push('--bind', dir, dir)
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) args.push('--setenv', key, value)
  }
  args.push('--', ...argv)
  return runProcess(launcher, args, { cwd: root, env: {}, signal })
}

export async function runBwrap(command: string, source: string, signal: AbortSignal) {
  const root = await freshWorkspace(source)
  try {
    const script = 'ulimit -c 0 && ulimit -f 64 && ulimit -t 3 && ulimit -n 64 || exit 125\n' + command
    const output = await runBwrapExec(
      ['/bin/bash', '--noprofile', '--norc', '-c', script],
      root, [], [root],
      { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, LC_ALL: 'C' },
      signal,
    )
    signal.throwIfAborted()
    return { ...output, source: output.exitCode === 0 ? await readSource(root + '/sum.js') : source }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export async function runBwrapProject(command: string, files: WorkspaceFiles, signal: AbortSignal) {
  const root = await freshProjectWorkspace(files)
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'tiny-bwrap-tmp-'))
  try {
    const nodeReal = realpathSync(process.execPath)
    const script = 'ulimit -c 0 && ulimit -f 4096 && ulimit -t 15 || exit 125\n' + command
    const output = await runBwrapExec(
      ['/bin/bash', '--noprofile', '--norc', '-c', script],
      root, [], [root, scratch],
      { PATH: `${dirname(nodeReal)}:/usr/bin:/bin`, HOME: scratch, TMPDIR: scratch, LC_ALL: 'C', NO_COLOR: '1', CI: '1' },
      signal,
    )
    signal.throwIfAborted()
    return { ...output, files: output.exitCode === 0 ? await readProjectWorkspace(root) : files }
  } finally {
    await Promise.allSettled([
      rm(root, { recursive: true, force: true }),
      rm(scratch, { recursive: true, force: true }),
    ])
  }
}
