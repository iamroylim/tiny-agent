import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { ObjectStore } from '../../src/infra/object-store.ts'

export async function checkObjects(objectStore: ObjectStore) {
  const objectPath = '_tiny-check/' + randomUUID()
  const first = Buffer.from('tiny-agent S3 readiness A')
  const second = Buffer.from('tiny-agent S3 readiness B')
  try {
    const [a, b] = await Promise.allSettled([objectStore.put(objectPath, first), objectStore.put(objectPath, second)])
    if (a.status === 'rejected' && b.status === 'rejected') throw a.reason
    const [stored, loser] = a.status === 'fulfilled' ? [first, b] : [second, a]
    assert.equal(loser.status, 'rejected', 'Both competing conditional PUTs succeeded')
    const conflict = statusOf(loser.reason)
    if (conflict !== 412 && conflict !== 409) throw loser.reason
    await requireStatus(objectStore.put(objectPath, Buffer.from('unexpected overwrite')), 412,
      'A repeated conditional PUT must return HTTP 412')
    assert.deepEqual(Buffer.from(await objectStore.get(objectPath)), stored, 'The winning PUT body changed')
  } catch (error) {
    await objectStore.remove(objectPath).catch(() => {})
    throw error
  }
  await objectStore.remove(objectPath)
  await requireStatus(objectStore.get(objectPath), 404, 'The probe object is still readable after deletion')
}

function statusOf(error: unknown) {
  return (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
}

async function requireStatus(request: Promise<unknown>, status: number, message: string) {
  try {
    await request
  } catch (error) {
    if (statusOf(error) === status) return
    throw error
  }
  assert.fail(message)
}
