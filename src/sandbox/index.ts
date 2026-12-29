import { firecrackerAvailable, runFirecracker } from './firecracker.ts'
import { runSeatbelt, seatbeltAvailable } from './seatbelt.ts'
import { materialize, sourceLimit, validText } from './workspace.ts'

type ShellInput = {
  command: string
  source: string
  sessionId: string | null
  runId: string
  epoch: number
  callId: string
  signal?: AbortSignal
}

function provider() {
  switch (process.env.TINY_SANDBOX_PROVIDER) {
    case 'seatbelt':
      if (seatbeltAvailable()) return { run: runSeatbelt, timeout: 5_000 }
      break
    case 'firecracker':
      if (firecrackerAvailable()) return { run: runFirecracker, timeout: 20_000 }
      break
  }
}

export function shellAvailable(): boolean {
  return provider() !== undefined
}

// The Worker checks approval and owns publication of this candidate source.
export async function runShell(input: ShellInput): Promise<{ stdout: string, stderr: string, exitCode: number, source: string }> {
  input.signal?.throwIfAborted()
  if (!validText(input.command, 8 * 1024) || !input.command.trim()) throw new Error('Expected shell command up to 8 KiB.')
  if (!validText(input.source, sourceLimit)) throw new Error('Expected UTF-8 sum.js up to 16 KiB.')
  if (!validText(input.runId, 512) || !input.runId.trim() || !validText(input.callId, 512) || !input.callId.trim() ||
      !Number.isSafeInteger(input.epoch) || input.epoch < 1 ||
      (input.sessionId !== null && (!validText(input.sessionId, 512) || !input.sessionId.trim()))) {
    throw new Error('Invalid sandbox execution identity.')
  }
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
