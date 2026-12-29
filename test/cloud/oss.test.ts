import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ossObjects } from '../../src/infra/oss.ts'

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
  for (const status of ['Enabled','Suspended']) await assert.rejects(ossObjects(client,status),/never-versioned/)
  const objects = await ossObjects(client,'new')
  await objects.put('state/a',Buffer.from('original'))
  await assert.rejects(objects.put('state/a',Buffer.from('changed')),{status:409})
  assert.equal(Buffer.from(await objects.get('state/a')).toString(),'original')
  await objects.remove('state/a')
  assert.equal(writes.size,0)
})
