import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAbortableOssTransport, wrapOssClient } from '../../src/infra/oss.ts'

test('OSS refuses versioned buckets, enforces conditional creation and preserves winning bytes',async () => {
  const writes = new Map<string,Buffer>()
  const client = {
    async getBucketVersioning(bucket:string) { return {status:200,versionStatus:bucket==='new'?undefined:bucket} },
    async put(key:string,body:Buffer,options:{headers:Record<string,string>}) {
      assert.equal(options.headers['x-oss-forbid-overwrite'],'true')
      if (writes.has(key)) throw Object.assign(new Error('FileAlreadyExists'),{status:409})
      writes.set(key,body)
    },
    async get(key:string) { return {content:writes.get(key)} },
    async delete(key:string) { writes.delete(key) },
  }
  for (const status of ['Enabled','Suspended']) await assert.rejects(wrapOssClient(client,status),/never-versioned/)
  const objects = await wrapOssClient(client,'new')
  await objects.put('state/a',Buffer.from('original'))
  await assert.rejects(objects.put('state/a',Buffer.from('changed')),{status:409})
  assert.equal(Buffer.from(await objects.get('state/a')).toString(),'original')
  await objects.remove('state/a')
  assert.equal(writes.size,0)
})

test('OSS abortable transport cancels underlying HTTP requests on per-call abort and close()', async t => {
  let closedSockets = 0
  let arrived = Promise.withResolvers<void>()
  const server = createServer((req, _res) => {
    arrived.resolve()
    req.socket.once('close', () => { closedSockets++ })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const url = `http://127.0.0.1:${addr.port}/object`

  // 1. Per-call AbortSignal aborts the actual HTTP socket.
  const transport = createAbortableOssTransport()
  const ac = new AbortController()
  const first = transport.runWithSignal(ac.signal, () => transport.urllib.request(url, { method: 'GET' }))
  await arrived.promise
  ac.abort(new DOMException('cancelled', 'AbortError'))
  await assert.rejects(first, { name: 'AbortError' })

  // 2. close() cancels in-flight transport requests and tears down keep-alive agents.
  arrived = Promise.withResolvers<void>()
  const second = transport.runWithSignal(undefined, () => transport.urllib.request(url, { method: 'GET' }))
  await arrived.promise
  transport.close()
  await assert.rejects(second, { name: 'AbortError' })
  // Allow socket close event to fire on server.
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(closedSockets >= 2, `expected both aborted sockets closed, got ${closedSockets}`)
})
