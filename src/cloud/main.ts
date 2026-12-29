import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { control } from './control.ts'
import { worker } from './worker.ts'
import { lab, cloud } from './lab.ts'

const role = process.argv[2]
if (!['lab', 'control', 'worker'].includes(role)) throw new Error('Choose lab, control or worker.')
const isLab = role === 'lab'
const services = isLab
  ? await lab(process.env.TINY_LAB_DIR || join(homedir(), '.local', 'state', 'tiny-agent', 'lab'), process.env.TINY_LAB_REDIS)
  : await cloud()
const model = process.env.TINY_MODEL || (isLab ? 'qwen3:4b-instruct' : 'offline')
const server = role !== 'worker' ? control(services, model) : undefined
const port = Number(process.env.TINY_PORT || 4317)
server?.listen(port, process.env.TINY_BIND || '127.0.0.1', () => {
  console.log('Tiny Agent · http://127.0.0.1:' + port, isLab ? '· PGlite + files' : (process.env.TINY_OBJECTS==='oss' ? '· PostgreSQL + OSS' : '· PostgreSQL + S3'), '·', model)
})
const stop = role === 'control' ? undefined : worker(services, isLab ? 'lab' : hostname() + '-' + process.pid)
async function shutdown() {
  server?.close()
  server?.closeAllConnections()
  await stop?.()
  await services.close()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
