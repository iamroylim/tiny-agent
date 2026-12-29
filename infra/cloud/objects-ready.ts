import { setTimeout as delay } from 'node:timers/promises'
import { bucket } from '../../src/cloud/objects.ts'
import { checkObjects } from './check-objects.ts'

const { TINY_S3_URL, TINY_BUCKET, TINY_S3_ID, TINY_S3_SECRET } = process.env
if (!TINY_S3_URL || !TINY_BUCKET || !TINY_S3_ID || !TINY_S3_SECRET) {
  throw new Error('Missing S3 connection settings.')
}
const objects = await bucket(TINY_S3_URL, TINY_BUCKET, TINY_S3_ID, TINY_S3_SECRET)
const deadline = Date.now() + 60_000
const timeout = setTimeout(() => {
  console.error('S3 readiness timed out.')
  process.exit(1)
}, 75_000)
try {
  for (;;) {
    try {
      await checkObjects(objects)
      console.log('S3 conditional create, read and delete verified.')
      break
    } catch (error) {
      if (Date.now() >= deadline || (error as NodeJS.ErrnoException)?.code === 'ERR_ASSERTION') throw error
      await delay(1000)
    }
  }
} catch (error) {
  const name = error instanceof Error ? error.name : 'Error'
  const message = (error as NodeJS.ErrnoException)?.code === 'ERR_ASSERTION' && error instanceof Error
    ? error.message.split('\n')[0] : name
  console.error('S3 readiness failed · ' + message)
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
  objects.close()
}
