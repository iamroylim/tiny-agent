import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createApiServer } from '../api/server.ts'
import { startWorker } from '../worker/worker.ts'
import { connectLocalStorage, connectCloudStorage } from '../infra/bootstrap.ts'

const role = process.argv[2]
if (!['dev', 'api', 'worker'].includes(role)) throw new Error('Choose dev, api or worker.')
const isDev = role === 'dev'
const storage = isDev
  ? await connectLocalStorage(process.env.TINY_DEV_DIR || join(homedir(), '.local', 'state', 'tiny-agent', 'dev'), process.env.TINY_DEV_REDIS)
  : await connectCloudStorage()
const model = process.env.TINY_MODEL || (isDev ? 'qwen3:4b-instruct' : 'mock')
const apiServer = role !== 'worker' ? createApiServer(storage, model) : undefined
const port = Number(process.env.TINY_PORT || 4317)
apiServer?.listen(port, process.env.TINY_BIND || '127.0.0.1', () => {
  console.log('Tiny Agent · http://127.0.0.1:' + port, isDev ? '· PGlite + local files' : (storage.storageBackend === 'oss' ? '· PostgreSQL + OSS' : '· PostgreSQL + S3'), '·', model)
})
const parsedConcurrency = Number(process.env.TINY_WORKER_CONCURRENCY)
const concurrency = Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= 64
  ? parsedConcurrency : (isDev ? 1 : 4)
const stopWorker = role === 'api' ? undefined
  : startWorker(storage, isDev ? 'dev' : hostname() + '-' + process.pid, 15000, { concurrency })

async function shutdown() {
  apiServer?.close()
  apiServer?.closeAllConnections()
  await stopWorker?.()
  await storage.close()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
