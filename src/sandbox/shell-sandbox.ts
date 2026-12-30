import { bwrapAvailable, runBwrap, runBwrapProject } from './bwrap.ts'
import { firecrackerAvailable, runFirecracker } from './firecracker.ts'
import { runSeatbelt, runSeatbeltProject, seatbeltAvailable } from './seatbelt.ts'
import { materialize, sourceLimit, validText, type WorkspaceFiles } from './shell-workspace.ts'

export { discoverProjectTargets, runProjectCheck, type ProjectCheckKind, type ProjectCheckResult } from './project-check.ts'
export { workspaceDigest } from './shell-workspace.ts'

type ShellInput = {
  command: string
  source: string
  sessionId: string | null
  runId: string
  leaseVersion: number
  callId: string
  signal?: AbortSignal
}

type ProjectShellInput = Omit<ShellInput, 'source'> & {
  files: WorkspaceFiles
}

function provider() {
  switch (process.env.TINY_SANDBOX_PROVIDER) {
    case 'seatbelt':
      if (seatbeltAvailable()) return { run: runSeatbelt, runProject: runSeatbeltProject, timeout: 5_000, projectTimeout: 15_000 }
      break
    case 'bwrap':
      if (bwrapAvailable()) return { run: runBwrap, runProject: runBwrapProject, timeout: 5_000, projectTimeout: 15_000 }
      break
    case 'firecracker':
      if (firecrackerAvailable()) return { run: runFirecracker, runProject: undefined, timeout: 20_000, projectTimeout: 20_000 }
      break
  }
}

export function shellAvailable(): boolean {
  return provider() !== undefined
}

export function projectShellAvailable(): boolean {
  return provider()?.runProject !== undefined
}

function assertIdentity(input: Pick<ShellInput, 'command' | 'sessionId' | 'runId' | 'leaseVersion' | 'callId'>) {
  if (!validText(input.command, 8 * 1024) || !input.command.trim()) throw new Error('Expected shell command up to 8 KiB.')
  if (!validText(input.runId, 512) || !input.runId.trim() || !validText(input.callId, 512) || !input.callId.trim() ||
      !Number.isSafeInteger(input.leaseVersion) || input.leaseVersion < 1 ||
      (input.sessionId !== null && (!validText(input.sessionId, 512) || !input.sessionId.trim()))) {
    throw new Error('Invalid sandbox execution identity.')
  }
}

// The Worker checks approval and owns publication of this candidate source.
export async function runShell(input: ShellInput): Promise<{ stdout: string, stderr: string, exitCode: number, source: string }> {
  input.signal?.throwIfAborted()
  assertIdentity(input)
  if (!validText(input.source, sourceLimit)) throw new Error('Expected UTF-8 sum.js up to 16 KiB.')
  const selected = provider()
  if (!selected) throw new Error('No enabled shell sandbox is available.')
  const deadline = AbortSignal.timeout(selected.timeout)
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline
  const source = await materialize(input.source, input.sessionId, process.env.TINY_SANDBOX_NAS_ROOT)
  signal.throwIfAborted()
  const result = await selected.run(input.command, source, signal)
  signal.throwIfAborted()
  return result
}

// Multi-file isolated shell execution for Project Mode. Requires explicit Seatbelt or Bubblewrap provider.
export async function runProjectShell(input: ProjectShellInput): Promise<{ stdout: string, stderr: string, exitCode: number, files: WorkspaceFiles }> {
  input.signal?.throwIfAborted()
  assertIdentity(input)
  const selected = provider()
  if (!selected?.runProject) throw new Error('No enabled multi-file project shell sandbox is available.')
  const deadline = AbortSignal.timeout(selected.projectTimeout)
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline
  const result = await selected.runProject(input.command, input.files, signal)
  signal.throwIfAborted()
  return result
}
