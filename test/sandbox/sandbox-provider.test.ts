import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projectShellAvailable, runProjectShell, runShell, shellAvailable } from '../../src/sandbox/shell-sandbox.ts'
import { materialize } from '../../src/sandbox/shell-workspace.ts'

const input = { command: 'printf ready', source: 'const value = 1;\n', sessionId: 'session/A', runId: 'run/A', leaseVersion: 1, callId: 'run/A/1' }
const mac = process.platform === 'darwin' && process.getuid?.() !== 0
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function sandboxEnv(t: { after: (fn: () => void) => void }, provider?: string, nas?: string) {
  const previous = [process.env.TINY_SANDBOX_PROVIDER, process.env.TINY_SANDBOX_NAS_ROOT]
  function set(key: string, value: string | undefined) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  set('TINY_SANDBOX_PROVIDER', provider)
  set('TINY_SANDBOX_NAS_ROOT', nas)
  t.after(() => {
    set('TINY_SANDBOX_PROVIDER', previous[0])
    set('TINY_SANDBOX_NAS_ROOT', previous[1])
  })
}

test('shell requires an explicitly selected supported provider', async t => {
  sandboxEnv(t)
  assert.equal(shellAvailable(), false)
  await assert.rejects(runShell(input), /No enabled shell sandbox/)
  process.env.TINY_SANDBOX_PROVIDER = 'unavailable'
  assert.equal(shellAvailable(), false)
  await assert.rejects(runShell(input), /No enabled shell sandbox/)
  if (process.platform !== 'linux') {
    process.env.TINY_SANDBOX_PROVIDER = 'firecracker'
    assert.equal(shellAvailable(), false)
    await assert.rejects(runShell(input), /No enabled shell sandbox/)
  }
})

test('NAS versions are rebuilt from the supplied snapshot, including concurrent writers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tiny-nas-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const old = '\uFEFFold snapshot'
  const current = 'current snapshot'
  const folder = join(root, 'tiny-agent-sum-v1', hash(input.sessionId))
  const version = join(folder, hash(old) + '.js')
  assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => materialize(old, input.sessionId, root))),
    Array(8).fill(old))
  assert.equal(await readFile(version, 'utf8'), old)
  await writeFile(version, 'corrupted')
  assert.equal(await materialize(old, input.sessionId, root), old)
  assert.equal(await readFile(version, 'utf8'), old)
  assert.equal(await materialize(current, input.sessionId, root), current)
  assert.equal(await materialize(old, input.sessionId, root), old)
  assert.deepEqual((await readdir(folder)).sort(), [hash(old) + '.js', hash(current) + '.js'].sort())
  await symlink(root, join(root, 'tiny-agent-sum-v1', hash('linked-session')))
  await assert.rejects(materialize(current, 'linked-session', root), /Invalid sandbox NAS cache directory/)
  await assert.rejects(materialize(current, input.sessionId, 'relative'), /absolute directory/)
  await assert.rejects(materialize(current, input.sessionId, join(root, 'missing')), { code: 'ENOENT' })
  assert.equal(await materialize(current, null, join(root, 'missing')), current)
})

test('Seatbelt runs one shell call, bounds writes and denies host data, networking and forks', { skip: !mac }, async t => {
  sandboxEnv(t, 'seatbelt')
  assert.equal(shellAvailable(), true)
  const outside = await mkdtemp(join(tmpdir(), 'tiny-outside-test-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const secret = join(outside, 'fixture')
  await writeFile(secret, 'outside')
  let connections = 0
  const server = createServer(socket => { connections++; socket.destroy() })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  assert.deepEqual(await runShell({ ...input, command: "printf 'new\n' > sum.js; printf out; printf err >&2" }),
    { stdout: 'out', stderr: 'err', exitCode: 0, source: 'new\n' })
  assert.equal((await runShell({ ...input, command: 'exec /bin/cat sum.js' })).stdout, input.source)
  const read = await runShell({ ...input, command: 'exec /bin/cat ' + JSON.stringify(secret) })
  assert.notEqual(read.exitCode, 0)
  assert.equal(read.stdout, '')
  const write = await runShell({ ...input, command: 'printf changed > ' + JSON.stringify(secret) })
  assert.notEqual(write.exitCode, 0)
  assert.equal(await readFile(secret, 'utf8'), 'outside')
  assert.notEqual((await runShell({ ...input, command: 'printf x | /bin/cat' })).exitCode, 0)
  assert.notEqual((await runShell({ ...input, command: 'exec 3<>/dev/tcp/127.0.0.1/' + address.port })).exitCode, 0)
  assert.equal(connections, 0)
  const failed = await runShell({ ...input, command: 'printf partial > sum.js; exit 7' })
  assert.equal(failed.exitCode, 7)
  assert.equal(failed.source, input.source)
  await assert.rejects(runShell({ ...input, command: 'printf "%20000s" x' }), /output exceeds/)
  await assert.rejects(runShell({ ...input, command: 'printf "%20000s" x > sum.js' }), /Invalid sum.js/)
})

test('parallel Seatbelt epochs use private copies and abort discards candidate writes', { skip: !mac }, async t => {
  const mount = await mkdtemp(join(tmpdir(), 'tiny-shell-nas-test-'))
  const scratch = await mkdtemp(join(tmpdir(), 'tiny-shell-workspaces-test-'))
  const previous = process.env.TMPDIR
  process.env.TMPDIR = scratch
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  })
  t.after(() => rm(mount, { recursive: true, force: true }))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  sandboxEnv(t, 'seatbelt', mount)
  const signal = AbortSignal.timeout(350)
  const stale = assert.rejects(runShell({ ...input, command: 'printf late > sum.js; while :; do :; done', signal }),
    { name: 'TimeoutError' })
  const candidate = await runShell({ ...input, leaseVersion: 2, command: 'printf private > scratch; printf committed_candidate > sum.js' })
  assert.equal(candidate.source, 'committed_candidate')
  const next = await runShell({ ...input, runId: 'run/B', callId: 'run/B/1',
    command: 'test ! -e scratch && exec /bin/cat sum.js' })
  assert.equal(next.stdout, input.source)
  await stale
  assert.deepEqual(await readdir(scratch), [])
  const versions = join(mount, 'tiny-agent-sum-v1', hash(input.sessionId))
  assert.deepEqual(await readdir(versions), [hash(input.source) + '.js'])
  const published = await runShell({ ...input, source: candidate.source, runId: 'run/C', callId: 'run/C/1',
    command: 'exec /bin/cat sum.js' })
  assert.equal(published.stdout, candidate.source)
  assert.deepEqual((await readdir(versions)).sort(), [hash(input.source) + '.js', hash(candidate.source) + '.js'].sort())
})

test('Seatbelt multi-file project shell runs node --test on TS, returns validated edits, and blocks host/network/symlinks', { skip: !mac }, async t => {
  sandboxEnv(t, 'seatbelt')
  assert.equal(projectShellAvailable(), true)
  const outside = await mkdtemp(join(tmpdir(), 'tiny-proj-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const secret = join(outside, 'secret.txt')
  await writeFile(secret, 'host-secret')
  let connections = 0
  const srv = createServer(socket => { connections++; socket.destroy() })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => srv.close())
  const addr = srv.address()
  assert.ok(addr && typeof addr !== 'string')

  const files = {
    'package.json': JSON.stringify({ type: 'module' }),
    'src/math.ts': 'export function mul(a: number, b: number): number { return a * b }\n',
    'test/math.test.ts': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { mul } from '../src/math.ts'\ntest('mul', () => assert.equal(mul(3, 4), 12))\n",
  }
  const base = { sessionId: 'session/P', runId: 'run/P', leaseVersion: 1, callId: 'run/P/1', files }
  const testRun = await runProjectShell({ ...base, command: 'node --test test/math.test.ts' })
  assert.equal(testRun.exitCode, 0, testRun.stderr)
  assert.deepEqual(testRun.files, files)

  const edited = await runProjectShell({ ...base, command: "printf 'notes\\n' > README.md" })
  assert.equal(edited.exitCode, 0)
  assert.equal(edited.files['README.md'], 'notes\n')

  // Host read and network access remain blocked in project Seatbelt profile.
  const hostRead = await runProjectShell({ ...base, command: '/bin/cat ' + JSON.stringify(secret) })
  assert.notEqual(hostRead.exitCode, 0)
  assert.equal(hostRead.stdout, '')
  const net = await runProjectShell({
    ...base,
    command: `node -e "fetch('http://127.0.0.1:${addr.port}').then(()=>process.exit(0),()=>process.exit(42))"`,
  })
  assert.equal(net.exitCode, 42)
  assert.equal(connections, 0)

  // Forbidden files (.env) or symlinks created inside workspace are rejected on readback.
  await assert.rejects(runProjectShell({ ...base, command: "printf 'SECRET=1' > .env" }), /Invalid project file path/)
  await assert.rejects(
    runProjectShell({ ...base, command: `node -e "import('node:fs').then(fs => fs.symlinkSync('package.json', 'link.json'))"` }),
    /Symbolic links/,
  )
})

test('deployed Firecracker round trips via guest vsock and destroys finished or cancelled VMs', {
  skip: process.env.TINY_SANDBOX_FIRECRACKER_TEST !== '1',
}, async t => {
  sandboxEnv(t, 'firecracker')
  assert.equal(shellAvailable(), true, 'Run the integration test as the configured Linux worker account.')
  const jails = '/srv/tinyfc/firecracker'
  const before = (await readdir(jails)).sort()
  const output = await runShell({ ...input, command: 'cat sum.js; printf err >&2; printf guest > sum.js; id -u' })
  assert.deepEqual(output, { stdout: input.source + '65534\n', stderr: 'err', exitCode: 0, source: 'guest' })
  assert.deepEqual((await readdir(jails)).sort(), before)
  const timeout = runShell({ ...input, command: 'sleep 60' })
  await assert.rejects(timeout, /guest command timed out/)
  assert.deepEqual((await readdir(jails)).sort(), before)
  const aborted = new AbortController()
  const call = assert.rejects(runShell({ ...input, command: 'while :; do :; done', signal: aborted.signal }),
    { name: 'AbortError' })
  const timer = setTimeout(() => aborted.abort(), 150)
  try { await call } finally { clearTimeout(timer) }
  assert.deepEqual((await readdir(jails)).sort(), before)
})
