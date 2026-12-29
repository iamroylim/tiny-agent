import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { owned, type Job } from '../infra/db.ts'
import { startEnvd } from './envd.ts'

type Envd = ReturnType<typeof startEnvd>

// A sandbox is disposable. Its ID identifies one execution resource, never the workspace or approval.
export function sandbox(db: Pool, job: Job, signal?: AbortSignal) {
  const id = randomUUID()
  const { id: runId, epoch } = job
  let env: Envd | undefined
  let closing: Promise<void> | undefined
  let binding: Promise<void> | undefined
  const abort = () => { void env?.close().catch(() => {}) }
  signal?.addEventListener('abort', abort, { once: true })

  async function destroy() {
    signal?.removeEventListener('abort', abort)
    if (!binding) return
    // The last check can fail after an earlier call opened envd.
    await binding.catch(() => {})
    await env?.close()
    // A late close can acknowledge only its own historical binding, even after lease loss.
    await db.query(`UPDATE tiny_attempts SET sandbox_closed_at=clock_timestamp()
      WHERE run_id=$1 AND epoch=$2 AND sandbox_id=$3 AND sandbox_closed_at IS NULL`, [runId, epoch, id])
  }

  return {
    id,
    async execute(input: Parameters<Envd['execute']>[0]) {
      if (closing) throw new Error('Sandbox closed.')
      signal?.throwIfAborted()
      if (job.steps < 1 || input.runId !== runId || input.epoch !== epoch || input.callId !== runId + '/' + job.steps) {
        throw new Error('Sandbox call mismatch.')
      }
      const check = owned(db, job, async tx => {
        const row = await tx.query(`UPDATE tiny_attempts SET sandbox_id=$3,
          sandbox_bound_at=COALESCE(sandbox_bound_at,clock_timestamp())
          WHERE run_id=$1 AND epoch=$2 AND outcome='running' AND sandbox_closed_at IS NULL
            AND (sandbox_id IS NULL OR sandbox_id=$3)
            AND EXISTS (SELECT 1 FROM tiny_runs WHERE id=$1 AND steps=$4)`, [runId, epoch, id, job.steps])
        if (!row.rowCount) throw new Error('Sandbox binding mismatch.')
      })
      binding = check
      await check
      signal?.throwIfAborted()
      if (closing) throw new Error('Sandbox closed.')
      env ??= startEnvd()
      const result = await env.execute(input).catch(error => {
        signal?.throwIfAborted()
        throw error
      })
      signal?.throwIfAborted()
      return result
    },
    // A cleanup failure leaves closed_at unknown. Preserve any original execution error.
    close: () => closing ??= destroy().catch(() => console.error('Sandbox cleanup unconfirmed', runId, epoch)),
  }
}
