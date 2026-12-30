import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Redis } from 'ioredis'
import { modelTextLimit } from '../llm/model.ts'
import { modelReasoningLimit, utf8Delta } from '../llm/reasoning.ts'

const signalKey = (id: string) => 'tiny:run:' + id + ':signals'
const signalLimit = 64
const signalTtlSeconds = 300
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const signalKinds = new Set([
  'submit', 'approve', 'cancel', 'pause', 'resume', 'step', 'undo',
  'model', 'tool', 'stop', 'state', 'claim', 'skill.select',
])

type LiveSignal = { id: string, at: string, kind: string }
type SignalStreamView = {
  status: 'not-configured' | 'unavailable' | 'read'
  subscribed: boolean
  entries: LiveSignal[]
}

type StreamPreview = { leaseVersion: number, step: number, routeTry: number, chunk: string, updated: number }
type StreamOrder = { leaseVersion: number, step: number, routeTry: number }
type StreamChannel = 'text' | 'thinking'

// Signals reduce latency. All consumers also poll PostgreSQL.
export function createEventBus(url?: string) {
  const events = new EventEmitter()
  events.setMaxListeners(0)
  // Keep one prefix per active answer/thinking stream in process memory so a late SSE subscriber can catch up.
  // Never assign these frames a database event ID or persist them in the run log.
  const textPreviewByRun = new Map<string, StreamPreview>()
  const thinkingPreviewByRun = new Map<string, StreamPreview>()
  const latestStreamOrder = new Map<string, StreamOrder & { updated: number }>()
  const stoppedLeaseVersions = new Map<string, { leaseVersion: number, updated: number }>()
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, value] of textPreviewByRun) if (now - value.updated > 120_000) textPreviewByRun.delete(id)
    for (const [id, value] of thinkingPreviewByRun) if (now - value.updated > 120_000) thinkingPreviewByRun.delete(id)
    for (const [id, value] of latestStreamOrder) if (now - value.updated > 120_000) latestStreamOrder.delete(id)
    for (const [id, value] of stoppedLeaseVersions) if (now - value.updated > 120_000) stoppedLeaseVersions.delete(id)
  }, 30_000).unref()

  function compareOrder(a: StreamOrder, b: StreamOrder) {
    return a.leaseVersion - b.leaseVersion || a.step - b.step || a.routeTry - b.routeTry
  }

  function invalidate(id: string, leaseVersion?: number) {
    if (leaseVersion !== undefined) {
      if (!Number.isSafeInteger(leaseVersion) || leaseVersion <= 0) return 0
      if ((textPreviewByRun.get(id)?.leaseVersion ?? 0) <= leaseVersion) textPreviewByRun.delete(id)
      if ((thinkingPreviewByRun.get(id)?.leaseVersion ?? 0) <= leaseVersion) thinkingPreviewByRun.delete(id)
      const next = Math.max(stoppedLeaseVersions.get(id)?.leaseVersion ?? 0, leaseVersion)
      stoppedLeaseVersions.delete(id)
      stoppedLeaseVersions.set(id, { leaseVersion: next, updated: Date.now() })
      return leaseVersion
    }
    const target = Math.max(
      textPreviewByRun.get(id)?.leaseVersion ?? 0,
      thinkingPreviewByRun.get(id)?.leaseVersion ?? 0,
      latestStreamOrder.get(id)?.leaseVersion ?? 0,
      stoppedLeaseVersions.get(id)?.leaseVersion ?? 0,
    )
    textPreviewByRun.delete(id)
    thinkingPreviewByRun.delete(id)
    if (target > 0) {
      const next = Math.max(stoppedLeaseVersions.get(id)?.leaseVersion ?? 0, target)
      stoppedLeaseVersions.delete(id)
      stoppedLeaseVersions.set(id, { leaseVersion: next, updated: Date.now() })
    }
    return target
  }

  function receive(channel: StreamChannel, id: string, leaseVersion: number, chunk: string, step: number, routeTry: number, offset?: number) {
    if (!chunk || typeof chunk !== 'string' || ![leaseVersion, step, routeTry].every(n => Number.isSafeInteger(n) && n > 0)) return
    const stoppedVersion = stoppedLeaseVersions.get(id)?.leaseVersion ?? 0
    if (leaseVersion <= stoppedVersion) return
    const incoming: StreamOrder = { leaseVersion, step, routeTry }
    const newest = latestStreamOrder.get(id)
    if (newest && compareOrder(incoming, newest) < 0) return
    const store = channel === 'thinking' ? thinkingPreviewByRun : textPreviewByRun
    const other = channel === 'thinking' ? textPreviewByRun : thinkingPreviewByRun
    const limit = channel === 'thinking' ? modelReasoningLimit : modelTextLimit
    const eventPrefix = channel === 'thinking' ? 'thinking:' : 'delta:'
    const previous = store.get(id)
    const order = previous ? compareOrder(incoming, previous) : 1
    if (order < 0) return
    const sibling = other.get(id)
    if (sibling && compareOrder(incoming, sibling) < 0) return
    const now = Date.now()
    // Advance cross-channel watermark and discard stale sibling preview so older tries cannot resurrect.
    if (sibling && compareOrder(incoming, sibling) > 0) other.delete(id)
    if (!newest || compareOrder(incoming, newest) >= 0) {
      latestStreamOrder.delete(id)
      latestStreamOrder.set(id, { ...incoming, updated: now })
    }
    const prefix = order === 0 ? previous!.chunk : ''
    // Redis Pub/Sub may drop frames across a disconnect. Never present a suffix as a full reply.
    if (offset !== undefined && offset !== prefix.length) {
      if (offset > prefix.length) events.emit(eventPrefix + id, leaseVersion, chunk, step, routeTry, true)
      return
    }
    if (Buffer.byteLength(prefix, 'utf8') + utf8Delta(prefix, chunk) > limit) return
    store.delete(id)
    if (store.size >= 24) store.delete(store.keys().next().value!)
    store.set(id, { leaseVersion, step, routeTry, chunk: prefix + chunk, updated: now })
    events.emit(eventPrefix + id, leaseVersion, chunk, step, routeTry)
    return prefix.length
  }

  const wakeTopic = 'tiny:wake'
  const topics = [wakeTopic, 'tiny:text-delta', 'tiny:thinking-delta', 'tiny:lease-check', 'tiny:stream-stop']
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
    if (topic === wakeTopic) return events.emit('wake', data)
    if (topic === 'tiny:lease-check') return events.emit('lease-check:' + data)
    try {
      const message = JSON.parse(data)
      if (message.sender === sender || typeof message.id !== 'string') return
      if (topic === 'tiny:stream-stop') {
        invalidate(message.id, message.leaseVersion)
        return
      }
      const { id, leaseVersion, chunk, step, routeTry } = message
      const ch: StreamChannel = topic === 'tiny:thinking-delta' ? 'thinking' : 'text'
      receive(ch, id, leaseVersion, chunk, step, routeTry, message.offset)
    } catch { /* A live hint can be dropped. */ }
  })

  return {
    get ready() { return client?.status === 'ready' && sub?.status === 'ready' && subscribed },
    async inspectSignals(id: string, before?: string) {
      if (!uuidPattern.test(id) || (before !== undefined && !/^\d{1,20}-\d{1,20}$/.test(before))) return null
      const key = signalKey(id)
      const empty = { kind: 'redis', key, subscribed, rows: [], ttl: null, length: null, next: null }
      if (!client) return { ...empty, status: 'not-configured' }
      if (client.status !== 'ready') return { ...empty, status: 'unavailable' }
      try {
        const [ttl, length, records] = await Promise.all([
          client.ttl(key), client.xlen(key), client.xrevrange(key, before ? '(' + before : '+', '-', 'COUNT', signalLimit + 1),
        ])
        // The application only writes "kind". Do not expose other values from a shared Redis.
        const rows = records.slice(0, signalLimit).flatMap(([entryId, fields]) => {
          if (!/^\d{1,20}-\d{1,20}$/.test(entryId)) return []
          const kind = fields[0] === 'kind' && signalKinds.has(fields[1]) ? fields[1] : 'other'
          return [[entryId, ['kind', kind]]]
        })
        return { ...empty, status: 'read', ttl, length, rows, next: records.length > signalLimit ? rows.at(-1)?.[0] : null }
      } catch { return { ...empty, status: 'unavailable' } }
    },
    async readSignals(id: string): Promise<SignalStreamView> {
      if (!uuidPattern.test(id)) throw new TypeError('Expected a run UUID')
      const liveSub = sub?.status === 'ready' && subscribed
      if (!client) return { status: 'not-configured', subscribed: false, entries: [] }
      if (client.status !== 'ready') return { status: 'unavailable', subscribed: liveSub, entries: [] }
      try {
        const rows = await client.xrevrange(signalKey(id), '+', '-', 'COUNT', signalLimit)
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
    publishSignal(id: string, kind: string, leaseVersion?: number) {
      let stoppedVersion = 0
      if (kind === 'pause' || kind === 'cancel') stoppedVersion = invalidate(id, leaseVersion)
      events.emit('wake', id)
      if (kind === 'cancel' || kind === 'pause') {
        events.emit('lease-check:' + id)
        if (client?.status === 'ready') {
          const pipe = client.pipeline()
          if (leaseVersion !== 0) {
            pipe.publish('tiny:stream-stop', JSON.stringify(
              stoppedVersion > 0 ? { sender, id, leaseVersion: stoppedVersion } : { sender, id },
            ))
          }
          pipe.publish('tiny:lease-check', id)
          void pipe.exec().catch(() => {})
        }
      }
      if (client?.status !== 'ready') return
      const key = signalKey(id)
      void client.pipeline().xadd(key, 'MAXLEN', '~', signalLimit, '*', 'kind', kind)
        .expire(key, signalTtlSeconds).publish(wakeTopic, id).exec().catch(() => {})
    },
    onLeaseCheckRequested(id: string, fn: () => void) {
      events.on('lease-check:' + id, fn)
      return () => { events.off('lease-check:' + id, fn) }
    },
    publishTextDelta(id: string, leaseVersion: number, chunk: string, step: number, routeTry: number) {
      const offset = receive('text', id, leaseVersion, chunk, step, routeTry)
      if (offset !== undefined && client?.status === 'ready') {
        void client.publish('tiny:text-delta', JSON.stringify({ sender, id, leaseVersion, chunk, step, routeTry, offset })).catch(() => {})
      }
    },
    publishThinkingDelta(id: string, leaseVersion: number, chunk: string, step: number, routeTry: number) {
      const offset = receive('thinking', id, leaseVersion, chunk, step, routeTry)
      if (offset !== undefined && client?.status === 'ready') {
        void client.publish('tiny:thinking-delta', JSON.stringify({ sender, id, leaseVersion, chunk, step, routeTry, offset })).catch(() => {})
      }
    },
    getTextPreview(id: string) {
      const frame = textPreviewByRun.get(id)
      if (!frame) return
      const { leaseVersion, step, routeTry, chunk } = frame
      return { leaseVersion, step, routeTry, chunk }
    },
    getThinkingPreview(id: string) {
      const frame = thinkingPreviewByRun.get(id)
      if (!frame) return
      const { leaseVersion, step, routeTry, chunk } = frame
      return { leaseVersion, step, routeTry, chunk }
    },
    onTextDelta(id: string, fn: (leaseVersion: number, chunk: string, step: number, routeTry: number, gap?: boolean) => void) {
      events.on('delta:' + id, fn)
      return () => { events.off('delta:' + id, fn) }
    },
    onThinkingDelta(id: string, fn: (leaseVersion: number, chunk: string, step: number, routeTry: number, gap?: boolean) => void) {
      events.on('thinking:' + id, fn)
      return () => { events.off('thinking:' + id, fn) }
    },
    onWake(fn: (id: string) => void) {
      events.on('wake', fn)
      return () => { events.off('wake', fn) }
    },
    close() {
      clearInterval(sweep)
      textPreviewByRun.clear()
      thinkingPreviewByRun.clear()
      latestStreamOrder.clear()
      stoppedLeaseVersions.clear()
      sub?.disconnect()
      client?.disconnect()
    },
  }
}

export type EventBus = ReturnType<typeof createEventBus>
