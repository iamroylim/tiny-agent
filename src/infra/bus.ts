import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Redis } from 'ioredis'
import { modelTextLimit } from '../llm/model.ts'
import { modelReasoningLimit, utf8Delta } from '../llm/reasoning.ts'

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
type StreamChannel = 'text' | 'thinking'

// Signals reduce latency. All consumers also poll PostgreSQL.
export function signals(url?: string) {
  const events = new EventEmitter()
  events.setMaxListeners(0)
  // Keep one prefix per active answer/thinking stream so a late SSE subscriber can catch up.
  // Never assign these frames a database event ID or persist them in the run log.
  const previews = new Map<string,Preview>()
  const thinkingPreviews = new Map<string,Preview>()
  const latest = new Map<string,{ epoch:number, step:number, attempt:number, updated:number }>()
  const stopped = new Map<string,{ epoch:number, updated:number }>()
  const sweep = setInterval(()=>{
    const now = Date.now()
    for (const [id,value] of previews) if (now-value.updated>120_000) previews.delete(id)
    for (const [id,value] of thinkingPreviews) if (now-value.updated>120_000) thinkingPreviews.delete(id)
    for (const [id,value] of latest) if (now-value.updated>120_000) latest.delete(id)
    for (const [id,value] of stopped) if (now-value.updated>120_000) stopped.delete(id)
  },30_000).unref()

  function compareOrder(a: { epoch:number, step:number, attempt:number }, b: { epoch:number, step:number, attempt:number }) {
    return a.epoch-b.epoch || a.step-b.step || a.attempt-b.attempt
  }

  function invalidate(id: string, epoch?: number) {
    if (epoch !== undefined) {
      if (!Number.isSafeInteger(epoch) || epoch < 0) return 0
      if (epoch === 0) return 0
      if ((previews.get(id)?.epoch ?? 0) <= epoch) previews.delete(id)
      if ((thinkingPreviews.get(id)?.epoch ?? 0) <= epoch) thinkingPreviews.delete(id)
      const next = Math.max(stopped.get(id)?.epoch ?? 0, epoch)
      stopped.delete(id)
      stopped.set(id, { epoch: next, updated: Date.now() })
      return epoch
    }
    const target = Math.max(
      previews.get(id)?.epoch ?? 0,
      thinkingPreviews.get(id)?.epoch ?? 0,
      latest.get(id)?.epoch ?? 0,
      stopped.get(id)?.epoch ?? 0,
    )
    previews.delete(id)
    thinkingPreviews.delete(id)
    if (target > 0) {
      const next = Math.max(stopped.get(id)?.epoch ?? 0, target)
      stopped.delete(id)
      stopped.set(id, { epoch: next, updated: Date.now() })
    }
    return target
  }

  function receive(channel:StreamChannel, id:string, epoch:number, chunk:string, step:number, attempt:number, offset?:number) {
    if (!chunk || typeof chunk!=='string' || ![epoch,step,attempt].every(n=>Number.isSafeInteger(n) && n>0)) return
    const stoppedEpoch = stopped.get(id)?.epoch ?? 0
    if (epoch <= stoppedEpoch) return
    const incoming = { epoch, step, attempt }
    const newest = latest.get(id)
    if (newest && compareOrder(incoming, newest) < 0) return
    const store = channel === 'thinking' ? thinkingPreviews : previews
    const other = channel === 'thinking' ? previews : thinkingPreviews
    const limit = channel === 'thinking' ? modelReasoningLimit : modelTextLimit
    const eventPrefix = channel === 'thinking' ? 'thinking:' : 'delta:'
    const previous = store.get(id)
    const order = previous ? compareOrder(incoming, previous) : 1
    if (order<0) return
    const sibling = other.get(id)
    if (sibling && compareOrder(incoming, sibling) < 0) return
    const now = Date.now()
    // Advance cross-channel watermark and discard stale sibling preview so older attempts cannot resurrect.
    if (sibling && compareOrder(incoming, sibling) > 0) other.delete(id)
    if (!newest || compareOrder(incoming, newest) >= 0) {
      latest.delete(id)
      latest.set(id, { ...incoming, updated: now })
    }
    const prefix = order===0 ? previous!.chunk : ''
    // Redis Pub/Sub may drop frames across a disconnect. Never present a suffix as a full reply.
    if (offset!==undefined && offset!==prefix.length) {
      if (offset>prefix.length) events.emit(eventPrefix+id,epoch,chunk,step,attempt,true)
      return
    }
    if (Buffer.byteLength(prefix,'utf8')+utf8Delta(prefix,chunk)>limit) return
    store.delete(id)
    if (store.size>=24) store.delete(store.keys().next().value!)
    store.set(id,{epoch,step,attempt,chunk:prefix+chunk,updated:now})
    events.emit(eventPrefix+id,epoch,chunk,step,attempt)
    return prefix.length
  }
  const channel = 'tiny:wake'
  const topics = [channel, 'tiny:delta', 'tiny:thinking', 'tiny:cancel', 'tiny:stop']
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
    void sub.subscribe(...topics).then(count => {
      if (current === subscription) subscribed = count === topics.length
    }).catch(() => {})
  })
  sub?.on('message', (topic, data) => {
    if (topic === channel) return events.emit('wake', data)
    if (topic === 'tiny:cancel') return events.emit('cancel:' + data)
    try {
      const message = JSON.parse(data)
      if (message.sender === sender || typeof message.id !== 'string') return
      if (topic === 'tiny:stop') {
        invalidate(message.id, message.epoch)
        return
      }
      const { id, epoch, chunk, step, attempt } = message
      const ch: StreamChannel = topic === 'tiny:thinking' ? 'thinking' : 'text'
      receive(ch,id,epoch,chunk,step,attempt,message.offset)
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
    emit(id: string, kind: string, epoch?: number) {
      let stopEpoch = 0
      if (kind==='pause' || kind==='cancel') stopEpoch = invalidate(id, epoch)
      events.emit('wake', id)
      if (kind === 'cancel' || kind === 'pause') {
        events.emit('cancel:' + id)
        if (client?.status === 'ready') {
          const pipe = client.pipeline()
          if (epoch !== 0) {
            pipe.publish('tiny:stop', JSON.stringify(
              stopEpoch > 0 ? { sender, id, epoch: stopEpoch } : { sender, id },
            ))
          }
          pipe.publish('tiny:cancel', id)
          void pipe.exec().catch(() => {})
        }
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
      const offset = receive('text',id,epoch,chunk,step,attempt)
      if (offset!==undefined && client?.status === 'ready') {
        void client.publish('tiny:delta', JSON.stringify({sender, id, epoch, chunk, step, attempt, offset})).catch(() => {})
      }
    },
    thinking(id: string, epoch: number, chunk: string, step: number, attempt: number) {
      const offset = receive('thinking',id,epoch,chunk,step,attempt)
      if (offset!==undefined && client?.status === 'ready') {
        void client.publish('tiny:thinking', JSON.stringify({sender, id, epoch, chunk, step, attempt, offset})).catch(() => {})
      }
    },
    preview(id:string) {
      const frame=previews.get(id)
      if (!frame) return
      const {epoch,step,attempt,chunk}=frame
      return {epoch,step,attempt,chunk}
    },
    previewThinking(id:string) {
      const frame=thinkingPreviews.get(id)
      if (!frame) return
      const {epoch,step,attempt,chunk}=frame
      return {epoch,step,attempt,chunk}
    },
    onDelta(id: string, fn: (epoch: number, chunk: string, step: number, attempt: number, gap?:boolean) => void) {
      events.on('delta:' + id, fn)
      return () => { events.off('delta:' + id, fn) }
    },
    onThinking(id: string, fn: (epoch: number, chunk: string, step: number, attempt: number, gap?:boolean) => void) {
      events.on('thinking:' + id, fn)
      return () => { events.off('thinking:' + id, fn) }
    },
    listen(fn: (id: string) => void) {
      events.on('wake', fn)
      return () => { events.off('wake', fn) }
    },
    close() { clearInterval(sweep); previews.clear(); thinkingPreviews.clear(); latest.clear(); stopped.clear(); sub?.disconnect(); client?.disconnect() },
  }
}
export type Bus = ReturnType<typeof signals>
