import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withLease, type LeasedRun } from '../infra/db.ts'
import { startToolProcess } from './tool-process.ts'

type ToolProcess = ReturnType<typeof startToolProcess>

// A sandbox is disposable. Its ID identifies one execution resource, never the workspace or approval.
export function createLeaseSandbox(db: Pool, run: LeasedRun, signal?: AbortSignal) {
  const id = randomUUID()
  const { id: runId, lease_version: leaseVersion } = run
  let toolProcess: ToolProcess | undefined
  let closing: Promise<void> | undefined
  let binding: Promise<void> | undefined
  const abort = () => { void toolProcess?.close().catch(() => {}) }
  signal?.addEventListener('abort', abort, { once: true })

  async function destroy() {
    signal?.removeEventListener('abort', abort)
    if (!binding) return
    // The last check can fail after an earlier call started the tool process.
    await binding.catch(() => {})
    await toolProcess?.close()
    // A late close can acknowledge only its own historical binding, even after lease loss.
    await db.query(`UPDATE run_leases SET sandbox_closed_at=clock_timestamp()
      WHERE run_id=$1 AND lease_version=$2 AND sandbox_id=$3 AND sandbox_closed_at IS NULL`, [runId, leaseVersion, id])
  }

  return {
    id,
    async execute(input: Parameters<ToolProcess['execute']>[0]) {
      if (closing) throw new Error('Sandbox closed.')
      signal?.throwIfAborted()
      const step = run.steps_used
      if (step < 1 || input.runId !== runId || input.leaseVersion !== leaseVersion || input.callId !== runId + '/' + step) {
        throw new Error('Sandbox call mismatch.')
      }
      const check = withLease(db, run, async tx => {
        const row = await tx.query(`UPDATE run_leases SET sandbox_id=$3,
          sandbox_bound_at=COALESCE(sandbox_bound_at,clock_timestamp())
          WHERE run_id=$1 AND lease_version=$2 AND outcome='running' AND sandbox_closed_at IS NULL
            AND (sandbox_id IS NULL OR sandbox_id=$3)
            AND EXISTS (SELECT 1 FROM runs WHERE id=$1 AND steps_used=$4)`, [runId, leaseVersion, id, step])
        if (!row.rowCount) throw new Error('Sandbox binding mismatch.')
      })
      binding = check
      await check
      signal?.throwIfAborted()
      if (closing) throw new Error('Sandbox closed.')
      toolProcess ??= startToolProcess()
      const result = await toolProcess.execute(input).catch(error => {
        signal?.throwIfAborted()
        throw error
      })
      signal?.throwIfAborted()
      return result
    },
    // A cleanup failure leaves closed_at unknown. Preserve any original execution error.
    close: () => closing ??= destroy().catch(() => console.error('Sandbox cleanup unconfirmed', runId, leaseVersion)),
  }
}
