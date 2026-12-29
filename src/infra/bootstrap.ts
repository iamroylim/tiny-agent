import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Pool } from 'pg'
import { aliyun } from './oss.ts'
import { signals } from './bus.ts'
import { initKnowledge } from '../domains/memory/knowledge.ts'
import { migrate } from './db.ts'
import { files, bucket } from './objects.ts'

export async function lab(dir: string, redisServer?: string) {
  const { PGlite } = await import('@electric-sql/pglite')
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const pg = await PGlite.create(join(dir, 'pg'))
  const socket = await mkdtemp(join(tmpdir(), 'ta-'))
  const server = new PGLiteSocketServer({ db: pg, path: join(socket, '.s.PGSQL.5432') })
  await server.start()
  // PGlite has one backend. Serialize transactions through the same physical connection.
  const db = new Pool({ host: socket, port: 5432, user: 'postgres', database: 'postgres', max: 1, idleTimeoutMillis: 0 })
  // A private, disposable Redis shares the lifecycle of this Lab. No TCP port or persistence.
  const redisSocket = join(socket,'r.sock')
  const redis = redisServer ? spawn(redisServer, ['--port','0','--unixsocket',redisSocket,'--unixsocketperm','700',
    '--dir',socket,'--save','','--appendonly','no'],{stdio:'ignore'}) : undefined
  const exited = redis && new Promise<void>(resolve=>{
    redis.once('exit',()=>resolve())
    redis.once('error',()=>resolve())
  })
  const bus = signals(redis ? redisSocket : undefined)
  const objects = files(join(dir, 'objects'))
  async function close() {
    bus.close()
    if (redis) {
      redis.kill()
      await exited
    }
    await db.end()
    await server.stop()
    await pg.close()
    await rm(socket, { recursive: true, force: true })
  }
  try {
    if (redis) await once(redis,'spawn')
    await migrate(db)
    await initKnowledge(db)
    return { db, objects, bus, close }
  } catch (error) { await close(); throw error }
}

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error('Missing ' + name)
  return value
}

export async function cloud() {
  const connectionString = required('TINY_PG_URL')
  const backend = process.env.TINY_OBJECTS ?? 's3'
  if (!['s3','oss'].includes(backend)) throw new Error('Expected TINY_OBJECTS=s3 or oss')
  const objects = backend === 'oss'
    ? await aliyun(required('TINY_OSS_REGION'),required('TINY_BUCKET'),required('TINY_OSS_ID'),
      required('TINY_OSS_SECRET'),process.env.TINY_OSS_STS_TOKEN)
    : await bucket(required('TINY_S3_URL'),required('TINY_BUCKET'),required('TINY_S3_ID'),required('TINY_S3_SECRET'))
  const db = new Pool({ connectionString, max: 6, connectionTimeoutMillis: 3000 })
  db.on('error', () => console.error('PostgreSQL connection dropped'))
  try {
    await migrate(db)
    await initKnowledge(db)
    const bus = signals(process.env.TINY_REDIS_URL)
    return { db, bus, objects, backend: backend === 'oss' ? 'oss' : 'cloud', async close() { bus.close(); objects.close(); await db.end() } }
  } catch (error) {
    objects.close()
    await db.end()
    throw error
  }
}
