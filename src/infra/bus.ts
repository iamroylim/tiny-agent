import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Redis } from 'ioredis'
import { modelTextLimit } from '../llm/model.ts'

const liveKey = (id: string) => 'tiny:live:' + id
const liveLimit = 64
const liveSeconds = 300
const readId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const signalKinds = new Set([
  'submit', 'approve', 'cancel', 'pause', 'resume', 'step', 'undo',
  'model', 'tool', 'stop', 'state', 'claim', 'skill.select',
])
type LiveSignal = { id: string, at: string, kind: string }
type LiveStream = {
  status: 'not-configured' | 'unavailable' | 'read'
  subscribed: boolean
  entries: LiveSignal[]
}

type Preview = { epoch:number, step:number, attempt:number, chunk:string, updated:number }

// Signals reduce latency. All consumers also poll PostgreSQL.
export function signals(url?: string) {
  const events = new EventEmitter()
  events.setMaxListeners(0)
  // Keep one prefix per active answer so a late SSE subscriber can catch up.
  // Never assign these frames a database event ID or persist them in the run log.
  const previews = new Map<string,Preview>()
  const sweep = setInterval(()=>{
    for (const [id,value] of previews) if (Date.now()-value.updated>120_000) previews.delete(id)
  },30_000).unref()

  function receive(id:string,epoch:number,chunk:string,step:number,attempt:number,offset?:number) {
    if (!chunk || typeof chunk!=='string' || ![epoch,step,attempt].every(n=>Number.isSafeInteger(n) && n>0)) return
    const previous = previews.get(id)
    const order = previous ? epoch-previous.epoch || step-previous.step || attempt-previous.attempt : 1
    if (order<0) return
    const prefix = order===0 ? previous!.chunk : ''
    // Redis Pub/Sub may drop frames across a disconnect. Never present a suffix as a full reply.
    if (offset!==undefined && offset!==prefix.length) {
      if (offset>prefix.length) events.emit('delta:'+id,epoch,chunk,step,attempt,true)
      return
    }
    if (prefix.length+chunk.length>modelTextLimit) return
    previews.delete(id)
    if (previews.size>=24) previews.delete(previews.keys().next().value!)
    previews.set(id,{epoch,step,attempt,chunk:prefix+chunk,updated:Date.now()})
    events.emit('delta:'+id,epoch,chunk,step,attempt)
    return prefix.length
  }
  const channel = 'tiny:wake'
  const sender = randomUUID()
  const client = url ? new Redis(url, {
    enableOfflineQueue: false, maxRetriesPerRequest: 0, connectTimeout: 1500, commandTimeout: 1500,
  }) : null
  const sub = client?.duplicate({ autoResubscribe: false })
  let subscription = 0
  let subscribed = false
  client?.on('error', () => {})
  sub?.on('error', () => {})
  sub?.on('close', () => {
    subscription++
    subscribed = false
  })
  sub?.on('ready', () => {
    const current = ++subscription
    void sub.subscribe(channel, 'tiny:delta', 'tiny:cancel').then(count => {
      if (current === subscription) subscribed = count === 3
    }).catch(() => {})
  })
  sub?.on('message', (topic, data) => {
    if (topic === channel) return events.emit('wake', data)
    if (topic === 'tiny:cancel') return events.emit('cancel:' + data)
    try {
      const message = JSON.parse(data)
      const { id, epoch, chunk, step, attempt } = message
      if (message.sender !== sender && typeof id === 'string') receive(id,epoch,chunk,step,attempt,message.offset)
    } catch { /* A live hint can be dropped. */ }
  })
  return {
    get ready() { return client?.status === 'ready' && sub?.status === 'ready' && subscribed },
    async inspectLive(id:string, before?:string) {
      if (!readId.test(id) || (before !== undefined && !/^\d{1,20}-\d{1,20}$/.test(before))) return null
      const key = liveKey(id)
      const empty = { kind:'redis', key, subscribed, rows:[], ttl:null, length:null, next:null }
      if (!client) return {...empty,status:'not-configured'}
      if (client.status !== 'ready') return {...empty,status:'unavailable'}
      try {
        const [ttl,length,records] = await Promise.all([
          client.ttl(key), client.xlen(key), client.xrevrange(key,before ? '('+before : '+','-','COUNT',liveLimit+1),
        ])
        // The application only writes "kind". Do not expose other values from a shared Redis.
        const rows = records.slice(0,liveLimit).flatMap(([entryId,fields])=>{
          if (!/^\d{1,20}-\d{1,20}$/.test(entryId)) return []
          const kind=fields[0]==='kind' && signalKinds.has(fields[1]) ? fields[1] : 'other'
          return [[entryId,['kind',kind]]]
        })
        return {...empty,status:'read',ttl,length,rows,next:records.length>liveLimit ? rows.at(-1)?.[0] : null}
      } catch { return {...empty,status:'unavailable'} }
    },
    async readLive(id: string): Promise<LiveStream> {
      if (!readId.test(id)) throw new TypeError('Expected a run UUID')
      if (!client) return { status: 'not-configured', subscribed: false, entries: [] }
      if (client.status !== 'ready') return { status: 'unavailable', subscribed: false, entries: [] }
      try {
        const rows = await client.xrevrange(liveKey(id), '+', '-', 'COUNT', liveLimit)
        const entries = rows.flatMap(([entryId, fields]) => {
          const time = /^(\d+)-\d+$/.exec(entryId)
          if (!time) return []
          const date = new Date(Number(time[1]))
          if (!Number.isFinite(date.getTime())) return []
          const kind = fields.findIndex((field, index) => index % 2 === 0 && field === 'kind')
          const value = fields[kind + 1]
          return [{
            id: entryId, at: date.toISOString(),
            kind: kind >= 0 && signalKinds.has(value) ? value : 'other',
          }]
        })
        return { status: 'read', subscribed: sub?.status === 'ready' && subscribed, entries: entries.reverse() }
      } catch {
        return { status: 'unavailable', subscribed: sub?.status === 'ready' && subscribed, entries: [] }
      }
    },
    emit(id: string, kind: string) {
      if (kind==='pause' || kind==='cancel') previews.delete(id)
      events.emit('wake', id)
      if (kind === 'cancel' || kind === 'pause') {
        events.emit('cancel:' + id)
        if (client?.status === 'ready') void client.publish('tiny:cancel', id).catch(() => {})
      }
      if (client?.status !== 'ready') return
      const key = liveKey(id)
      void client.pipeline().xadd(key, 'MAXLEN', '~', liveLimit, '*', 'kind', kind)
        .expire(key, liveSeconds).publish(channel, id).exec().catch(() => {})
    },
    onCancel(id: string, fn: () => void) {
      events.on('cancel:' + id, fn)
      return () => { events.off('cancel:' + id, fn) }
    },
    delta(id: string, epoch: number, chunk: string, step: number, attempt: number) {
      const offset = receive(id,epoch,chunk,step,attempt)
      if (offset!==undefined && client?.status === 'ready') {
        void client.publish('tiny:delta', JSON.stringify({sender, id, epoch, chunk, step, attempt, offset})).catch(() => {})
      }
    },
    preview(id:string) {
      const frame=previews.get(id)
      if (!frame) return
      const {epoch,step,attempt,chunk}=frame
      return {epoch,step,attempt,chunk}
    },
    onDelta(id: string, fn: (epoch: number, chunk: string, step: number, attempt: number, gap?:boolean) => void) {
      events.on('delta:' + id, fn)
      return () => { events.off('delta:' + id, fn) }
    },
    listen(fn: (id: string) => void) {
      events.on('wake', fn)
      return () => { events.off('wake', fn) }
    },
    close() { clearInterval(sweep); previews.clear(); sub?.disconnect(); client?.disconnect() },
  }
}
export type Bus = ReturnType<typeof signals>
