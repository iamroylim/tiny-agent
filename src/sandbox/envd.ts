import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { deserialize, serialize } from 'node:v8'
import { z } from 'zod'
import type { Call, Result } from '../core/runtime.ts'
import type { ProjectFiles } from '../domains/project/files.ts'

type Input = { files?: ProjectFiles, baseFiles?: ProjectFiles, runId: string, epoch: number, callId: string, source: string, call: Call, approved: boolean }
type Output = { files?: ProjectFiles, result: Result, source: string }
type Request = { id: number, payload: Buffer }
type Reply = { id: number } & ({ output: Output } | { error: string })

const entry = fileURLToPath(import.meta.url)
const uuid = z.uuid()
const timeoutMs = 8_000
const cacheLimit = 256
const allowedTools = new Set(['list_files', 'read_file', 'edit_file', 'check_js'])

export function startEnvd() {
  const root = mkdtempSync(join(tmpdir(), 'tiny-envd-'))
  let child: ChildProcess
  try {
    child = fork(entry, ['--envd'], {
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
  child.on('disconnect', () => stop('envd disconnected.'))
  const closed = new Promise<void>((resolve, reject) => {
    function finish() {
      stop('envd exited.')
      clearTimeout(killTimer)
      try {
        rmSync(root, { recursive: true, force: true })
        resolve()
      } catch (error) { reject(error) }
    }
    child.once('exit', finish)
    child.on('error', () => {
      stop('envd process or IPC failed.')
      if (child.pid === undefined) finish()
    })
  })
  // The child may exit before its owner calls close().
  void closed.catch(() => {})

  return {
    async execute(input: Input): Promise<Output> {
      if (failure) throw new Error(failure)
      if (!uuid.safeParse(input.runId).success) throw new Error('Invalid runId UUID.')
      if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) throw new Error('Invalid epoch.')
      if (typeof input.callId !== 'string' || !input.callId.trim()) throw new Error('Invalid callId.')
      if (typeof input.source !== 'string' || !input.source.isWellFormed() || input.source.includes('\0') ||
          Buffer.byteLength(input.source) > 16 * 1024) throw new Error('Expected UTF-8 source up to 16 KiB.')
      if (typeof input.approved !== 'boolean' || typeof input.call?.name !== 'string') {
        throw new Error('Invalid call or approval.')
      }
      const { epoch, callId, source, call, approved } = input
      const payload = serialize({ files:input.files, baseFiles:input.baseFiles, runId: input.runId.toLowerCase(), epoch, callId, source, call, approved })
      if (input.files && payload.length > 10 * 1024 * 1024) throw new Error('Project exceeds IPC limit.')
      if (!input.files && payload.length > 64 * 1024) throw new Error('envd request exceeds 64 KiB.')
      if (pending.size >= 16) throw new Error('Too many pending envd requests.')
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          stop('envd request timed out.')
          child.kill('SIGKILL')
        }, timeoutMs)
        pending.set(id, reply => {
          pending.delete(id)
          clearTimeout(timer)
          if ('error' in reply) reject(new Error(reply.error))
          else resolve(reply.output)
        })
        try {
          child.send({ id, payload }, error => { if (error) stop('envd IPC send failed.') })
        } catch {
          stop('envd IPC send failed.')
        }
      })
    },

    close(): Promise<void> {
      stop('envd closed.')
      return closed
    },
  }
}

if (process.send && process.argv[1] === entry && process.argv[2] === '--envd') {
  const abort = new AbortController()
  process.once('disconnect', () => abort.abort())
  const { toolRunner } = await import('../core/tools.ts')
  type Cached = { input: Input, output: Promise<Output> }
  const runs = new Map<string, { epoch: number, calls: Map<string, Cached> }>()
  let cached = 0

  async function runTool({ call, source, approved, files, baseFiles }: Input): Promise<Output> {
    if (files) {
      const { executeProjectTool } = await import('../domains/project/files.ts')
      return { ...await executeProjectTool(files,call,approved,abort.signal,baseFiles), source:'' }
    }
    const root = mkdtempSync(join(process.cwd(), 'call-'))
    const file = join(root, 'sum.js')
    try {
      writeFileSync(file, source, { mode: 0o600 })
      const result: Result = allowedTools.has(call.name)
        ? await toolRunner(root, async () => approved, abort.signal)(call)
        : { status: 'denied', text: 'Tool unavailable in envd.' }
      return { result, source: readFileSync(file, 'utf8') }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  async function execute(input: Input): Promise<Output> {
    const { runId, epoch, callId } = input
    let run = runs.get(runId)
    if (run && epoch < run.epoch) throw new Error('Stale epoch.')
    if (run && epoch > run.epoch) {
      cached -= run.calls.size
      run.calls.clear()
      run.epoch = epoch
    }
    const hit = run?.calls.get(callId)
    if (hit) {
      if (!isDeepStrictEqual(hit.input, input)) throw new Error('callId reused with different input.')
      return hit.output
    }
    // Keep the current epoch's deduplication records until it is superseded.
    if (cached >= cacheLimit) {
      const old = [...runs.keys()].find(id => id !== runId)
      if (old) {
        cached -= runs.get(old)!.calls.size
        runs.delete(old)
      }
    }
    if (cached >= cacheLimit) throw new Error('envd cache is full.')
    if (!run) runs.set(runId, run = { epoch, calls: new Map() })
    const output = runTool(input).catch(() => { throw new Error('envd workspace failed.') })
    run.calls.set(callId, { input, output })
    cached++
    return output
  }

  process.on('message', async ({ id, payload }: Request) => {
    let reply: Reply
    try {
      reply = { id, output: await execute(deserialize(payload)) }
    } catch (error) {
      reply = { id, error: error instanceof Error ? error.message : 'envd request failed.' }
    }
    if (process.connected) process.send?.(reply, () => {})
  })
}
