import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { deserialize, serialize } from 'node:v8'
import { z } from 'zod'
import type { ToolCall, ToolResult } from '../core/runtime.ts'
import type { ProjectFiles } from '../domains/project/files.ts'

type Input = { runId: string, leaseVersion: number, callId: string, call: ToolCall, approved: boolean, files: ProjectFiles, baseFiles?: ProjectFiles }
type Output = { files: ProjectFiles, result: ToolResult }
type Request = { id: number, payload: Buffer }
type Reply = { id: number } & ({ output: Output } | { error: string })

const entry = fileURLToPath(import.meta.url)
const uuid = z.uuid()
const timeoutMs = 8_000
const cacheLimit = 256

export function startToolProcess() {
  const root = mkdtempSync(join(tmpdir(), 'tiny-tool-'))
  let child: ChildProcess
  try {
    child = fork(entry, ['--tool-process'], {
      cwd: root, env: {}, execArgv: [], serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }

  const pending = new Map<number, (reply: Reply) => void>()
  let nextId = 0
  let failure: string | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined

  function stop(error: string) {
    if (failure) return
    failure = error
    for (const [id, finish] of pending) finish({ id, error })
    if (child.connected) child.disconnect()
    killTimer = setTimeout(() => child.kill('SIGKILL'), timeoutMs).unref()
  }

  child.on('message', (reply: Reply) => pending.get(reply.id)?.(reply))
  child.on('disconnect', () => stop('Tool process disconnected.'))
  const closed = new Promise<void>((resolve, reject) => {
    function finish() {
      stop('Tool process exited.')
      clearTimeout(killTimer)
      try {
        rmSync(root, { recursive: true, force: true })
        resolve()
      } catch (error) { reject(error) }
    }
    child.once('exit', finish)
    child.on('error', () => {
      stop('Tool process or IPC failed.')
      if (child.pid === undefined) finish()
    })
  })
  // The child may exit before its owner calls close().
  void closed.catch(() => {})

  return {
    async execute(input: Input): Promise<Output> {
      if (failure) throw new Error(failure)
      if (!uuid.safeParse(input.runId).success) throw new Error('Invalid runId UUID.')
      if (!Number.isSafeInteger(input.leaseVersion) || input.leaseVersion < 1) throw new Error('Invalid leaseVersion.')
      if (typeof input.callId !== 'string' || !input.callId.trim()) throw new Error('Invalid callId.')
      if (!input.files || typeof input.files !== 'object' ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(input.files))) {
        throw new Error('Invalid files. Expected a project file map.')
      }
      if (input.baseFiles !== undefined && (!input.baseFiles || typeof input.baseFiles !== 'object' ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(input.baseFiles)))) {
        throw new Error('Invalid baseFiles. Expected a project file map.')
      }
      if (typeof input.approved !== 'boolean' || typeof input.call?.name !== 'string') {
        throw new Error('Invalid call or approval.')
      }
      const { runId, leaseVersion, callId, call, approved, files, baseFiles } = input
      const payload = serialize({ runId: runId.toLowerCase(), leaseVersion, callId, call, approved, files, baseFiles })
      if (payload.length > 10 * 1024 * 1024) throw new Error('Project exceeds IPC limit.')
      if (pending.size >= 16) throw new Error('Too many pending tool process requests.')
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          stop('Tool process request timed out.')
          child.kill('SIGKILL')
        }, timeoutMs)
        pending.set(id, reply => {
          pending.delete(id)
          clearTimeout(timer)
          if ('error' in reply) reject(new Error(reply.error))
          else resolve(reply.output)
        })
        try {
          child.send({ id, payload }, error => { if (error) stop('Tool process IPC send failed.') })
        } catch {
          stop('Tool process IPC send failed.')
        }
      })
    },

    close(): Promise<void> {
      stop('Tool process closed.')
      return closed
    },
  }
}

if (process.send && process.argv[1] === entry && process.argv[2] === '--tool-process') {
  const abort = new AbortController()
  process.once('disconnect', () => abort.abort())
  const { executeProjectTool } = await import('../domains/project/files.ts')
  type Cached = { input: Input, output: Promise<Output> }
  const runs = new Map<string, { leaseVersion: number, calls: Map<string, Cached> }>()
  let cached = 0

  async function execute(input: Input): Promise<Output> {
    const { runId, leaseVersion, callId, files, baseFiles, call, approved } = input
    let run = runs.get(runId)
    if (run && leaseVersion < run.leaseVersion) throw new Error('Stale leaseVersion.')
    if (run && leaseVersion > run.leaseVersion) {
      cached -= run.calls.size
      run.calls.clear()
      run.leaseVersion = leaseVersion
    }
    const hit = run?.calls.get(callId)
    if (hit) {
      if (!isDeepStrictEqual(hit.input, input)) throw new Error('callId reused with different input.')
      return hit.output
    }
    // Never evict receipts for a live lease and allow its call IDs to be reused.
    if (cached >= cacheLimit) throw new Error('Tool process cache is full.')
    if (!run) runs.set(runId, run = { leaseVersion, calls: new Map() })
    const output = executeProjectTool(files, call, approved, abort.signal, baseFiles)
      .catch(() => { throw new Error('Tool workspace failed.') })
    run.calls.set(callId, { input, output })
    cached++
    return output
  }

  process.on('message', async ({ id, payload }: Request) => {
    let reply: Reply
    try {
      reply = { id, output: await execute(deserialize(payload)) }
    } catch (error) {
      reply = { id, error: error instanceof Error ? error.message : 'Tool process request failed.' }
    }
    if (process.connected) process.send?.(reply, () => {})
  })
}
