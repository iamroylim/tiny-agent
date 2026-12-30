import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { runProcess } from './process.ts'
import { sourceLimit, streamLimit, validText } from './shell-workspace.ts'

const helper = '/usr/local/libexec/tiny-agent-firecracker-control'
const jailBase = '/srv/tinyfc'
const port = 5000
const frameLimit = 256 * 1024

export function firecrackerAvailable() {
  if (process.platform !== 'linux' || process.getuid?.() === 0) return false
  try {
    accessSync('/usr/bin/sudo', constants.X_OK)
    accessSync(helper, constants.X_OK)
    accessSync(jailBase, constants.X_OK)
    if (!statSync('/dev/kvm').isCharacterDevice() || !statSync(helper).isFile()) return false
    return spawnSync('/usr/bin/sudo', ['-n', '--', helper, 'probe'], {
      env: {}, stdio: 'ignore', timeout: 1_500, killSignal: 'SIGKILL',
    }).status === 0
  } catch {
    return false
  }
}

async function control(action: 'start' | 'stop', id: string) {
  // Keep control requests ordered even when the caller aborts during systemd startup.
  const output = await runProcess('/usr/bin/sudo', ['-n', '--', helper, action, id], {
    signal: AbortSignal.timeout(12_000),
  })
  if (output.exitCode !== 0) throw new Error('Firecracker service failed to ' + action + '.')
}

function exchange(path: string, request: string, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<Buffer | undefined>((resolve, reject) => {
    const socket = createConnection({ path, signal })
    let connected = false
    let size = 0
    let frame = Buffer.alloc(32)
    function finish(error?: Error, frame?: Buffer) {
      socket.destroy()
      if (signal.aborted) reject(signal.reason)
      else if (error) reject(error)
      else resolve(frame)
    }
    socket.once('connect', () => socket.write('CONNECT ' + port + '\n'))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (!connected && ['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code ?? '')) finish()
      else finish(error)
    })
    socket.once('close', () => finish(connected ? new Error('Firecracker guest closed the channel.') : undefined))
    socket.on('data', (chunk: Buffer) => {
      let rest = chunk
      while (rest.length) {
        const newline = rest.indexOf(10)
        const field = newline < 0 ? rest : rest.subarray(0, newline)
        if (size + field.length > frame.length) return finish(new Error('Oversized Firecracker frame.'))
        field.copy(frame, size)
        size += field.length
        if (newline < 0) return

        const line = frame.subarray(0, size)
        rest = rest.subarray(newline + 1)
        if (connected) {
          if (rest.length) return finish(new Error('Unexpected Firecracker frame.'))
          return finish(undefined, line)
        }
        if (!/^OK [0-9]+$/.test(line.toString('ascii'))) return finish(new Error('Invalid Firecracker vsock handshake.'))
        connected = true
        frame = Buffer.alloc(frameLimit)
        size = 0
        socket.write(request)
      }
    })
  })
}

function decodeStream(encoded: unknown) {
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(streamLimit / 3)) {
    throw new Error('Invalid Firecracker output.')
  }
  const data = Buffer.from(encoded, 'base64')
  if (data.length > streamLimit || data.toString('base64') !== encoded) throw new Error('Invalid Firecracker output.')
  return data.toString('utf8')
}

export async function runFirecracker(command: string, source: string, signal: AbortSignal) {
  const id = randomUUID()
  const path = jailBase + '/firecracker/' + id + '/root/v.sock'
  const request = JSON.stringify({ version: 1, id, command, source }) + '\n'
  let failed = false
  signal.throwIfAborted()
  try {
    await control('start', id)
    let frame: Buffer | undefined
    while (!(frame = await exchange(path, request, signal))) await delay(50, undefined, { signal })
    const response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame))
    if (!response || response.version !== 1 || response.id !== id) throw new Error('Invalid Firecracker guest reply.')
    if (response.error === 'timeout') throw new Error('Firecracker guest command timed out.')
    if (response.error === 'output') throw new Error('Sandbox output exceeds 16 KiB per stream.')
    if (response.error === 'workspace') throw new Error('Invalid Firecracker workspace result.')
    if (response.error || !Number.isInteger(response.exitCode) || response.exitCode < 0 || response.exitCode > 255 ||
        !validText(response.source, sourceLimit)) throw new Error('Invalid Firecracker result.')
    const stdout = decodeStream(response.stdout)
    const stderr = decodeStream(response.stderr)
    return { stdout, stderr, exitCode: response.exitCode, source: response.exitCode === 0 ? response.source : source }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await control('stop', id) }
    catch (error) {
      if (!failed) throw error
      console.error('Firecracker cleanup unconfirmed for', id)
    }
  }
}
