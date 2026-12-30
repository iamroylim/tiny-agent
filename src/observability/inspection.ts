import { gunzipSync } from 'node:zlib'
import { isFilePath } from '../domains/project/path.js'
import type { Job } from '../infra/db.ts'
import { effectiveSettings } from '../control/settings.ts'
import { builtInSkills } from '../domains/project/guidance.ts'
import { fixture } from '../llm/model.ts'
import type { Services } from '../worker/runner.ts'

// GET parameters: kind=pg|objects|sandbox, offset (default 0), limit (default 10, max 25).
// pg: table=tiny_runs (default) or one of pgTables.
// objects: key selects a registered Run object. rows always contains the registry page.
// sandbox: view=files (default)|attempts|tools. path selects a workspace file, fileOffset pages its text.
// Empty lists use rows: []; nextOffset is null on the last page. Invalid queries and unknown Runs return null.
export const pgTables = [
  'tiny_runs', 'tiny_sessions', 'tiny_events', 'tiny_dispatches', 'tiny_attempts', 'tiny_child_runs',
  'tiny_spans', 'tiny_objects', 'tiny_scores', 'tiny_project_prompts', 'tiny_knowledge_docs', 'tiny_memory_evidence', 'tiny_debug_frames', 'tiny_debug_controls',
] as const

type Row = Record<string, unknown>
type Page = { rows: Row[], offset: number, nextOffset: number | null, truncated: boolean }
type ReadStatus = 'read' | 'missing' | 'unavailable' | 'invalid' | 'too-large'
type WorkspaceSource = 'checkpoint' | 'initial' | 'none'
export type Inspection =
  | (Page & { kind: 'pg', table: typeof pgTables[number], tables: typeof pgTables })
  | (Page & { kind: 'objects', backend: 'local' | 's3' | 'oss',
      object: { key: string, status: ReadStatus, value: unknown, truncated: boolean } | null })
  | (Page & { kind: 'sandbox', view: 'files' | 'attempts' | 'tools', source: WorkspaceSource,
      status: ReadStatus, pending: unknown,
      file: { path: string, status: ReadStatus | 'redacted', text: string | null,
        nextOffset: number | null, truncated: boolean } | null })

const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const uuid = new RegExp('^' + uuidPattern + '$', 'i')
const objectPattern = '(context-)?' + uuidPattern + '[.]json[.]gz'
const objectKey = new RegExp('^state/(' + uuidPattern + ')/(0|[1-9][0-9]{0,9})/' + objectPattern + '$')
const hidden = '[已隐藏]'
const maxContext = 32 * 1024 * 1024
const maxSnapshot = 16 * 1024 * 1024
const maxInlineContext = 32 * 1024
const filePageSize = 16 * 1024

type RunRef = {
  id: string, inbox_key: string, snapshot: string | null, steps: number, mode: string | null
  session_id: string | null, parent_run_id: string | null, parent_snapshot: string | null
  base: { key?: string, headId?: string, initial?: string, initialFiles?: unknown } | null
}

const attempts = 'SELECT * FROM tiny_attempts WHERE run_id=$1 ORDER BY epoch DESC'
const toolSpans = "SELECT * FROM tiny_spans WHERE trace_id=$1 AND kind='tool' ORDER BY started_at,id"
const tables: Record<typeof pgTables[number], string> = {
  tiny_runs: 'SELECT * FROM tiny_runs WHERE id=$1',
  tiny_sessions: 'SELECT s.* FROM tiny_sessions s JOIN tiny_runs r ON r.session_id=s.id WHERE r.id=$1',
  tiny_events: 'SELECT * FROM tiny_events WHERE run_id=$1 ORDER BY seq DESC',
  tiny_debug_frames: 'SELECT * FROM tiny_debug_frames WHERE run_id=$1 ORDER BY seq DESC',
  tiny_debug_controls: 'SELECT * FROM tiny_debug_controls WHERE run_id=$1',
  tiny_dispatches: 'SELECT * FROM tiny_dispatches WHERE run_id=$1 ORDER BY step DESC',
  tiny_attempts: attempts,
  tiny_child_runs: 'SELECT * FROM tiny_child_runs WHERE run_id=$1 ORDER BY call_id, child_id',
  tiny_spans: 'SELECT * FROM tiny_spans WHERE trace_id=$1 ORDER BY started_at,id',
  tiny_objects: 'SELECT * FROM tiny_objects WHERE run_id=$1 ORDER BY created_at DESC,key',
  tiny_scores: 'SELECT * FROM tiny_scores WHERE trace_id=$1 ORDER BY name',
  tiny_project_prompts: `SELECT p.* FROM tiny_project_prompts p JOIN tiny_runs r
    ON r.context #> '{prompt,version}' = to_jsonb(p.version) WHERE r.id=$1`,
  tiny_knowledge_docs: `SELECT d.* FROM tiny_knowledge_docs d WHERE
    EXISTS (SELECT 1 FROM tiny_memory_evidence e WHERE e.run_id=$1 AND e.doc_id=d.id)
    OR EXISTS (SELECT 1 FROM tiny_runs r WHERE r.id=$1 AND r.context->'docs' @> jsonb_build_array(jsonb_build_object('id',d.id)))
    ORDER BY d.id`,
  tiny_memory_evidence: 'SELECT * FROM tiny_memory_evidence WHERE run_id=$1 ORDER BY doc_id,span_id',
}

const registry = `SELECT o.*, o.key IS NOT DISTINCT FROM r.snapshot AS active
  FROM tiny_objects o JOIN tiny_runs r ON r.id=o.run_id
  WHERE r.id=$1 AND o.key ~ ('^state/'||r.id::text||'/'||o.epoch::text||'/'||'${objectPattern}$')
  ORDER BY active DESC,o.created_at DESC,o.key`

function record(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

function secretKey(key: string, value: unknown) {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (name === 'tokenizer' && /^(?:o200k_base|cl100k_base|utf8)$/.test(String(value))) return false
  if (typeof value === 'number' && /^(?:token(?:count|limit)|(?:max|total|estimated|actual|cached|uncached|reasoning|input|output|prompt|completion|summary|history|tool|system|context|retrieval|budget|message|check|response|request|cache|schema|keeprecent)*tokens(?:used|count|limit|before|after)?)$/.test(name)) return false
  return /(?:authorization|password|passwd|passphrase|privatekey|secret|apikey|accesskey|sshkey|credential|signature|token|cookie|idempotency|inboxkey|connectionstring|endpoint|dsn|webhook|clientkey|sessionkey|socketpath|hostpath|sandbox(?:key|auth|url|addr)|envd(?:key|auth|url|addr))/.test(name)
    || /^(?:auth|env|headers|url|uri|host|hostname|address|baseurl|databaseurl|redisurl|pgurl|bucket|socket|authkey)$/.test(name)
}

function privatePath(path: string) {
  return /(?:^|[/.\\\s])(?:\.env(?:[.\/\\]|$)|\.npmrc\b|\.netrc\b|\.pgpass\b|\.git-credentials\b|\.dockercfg\b|\.kube\b|kubeconfig\b|id_(?:rsa|dsa|ecdsa|ed25519)\b)/i.test(path)
    || /(?:^|[/._ -])(?:secrets?|credentials?|passwords?|tokens?|private[-_ ]?keys?|service[-_ ]?accounts?)(?:$|[/._ -])/i.test(path)
    || /\.(?:pem|key|p12|pfx|jks|keystore|tfstate)(?:$|[.\s])/i.test(path)
}

function workspacePath(path: string) {
  return isFilePath(path) || path.length <= 512 && !/[\\\p{C}]/u.test(path) && privatePath(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
}

function cleanText(text: string, inbox: string) {
  if (inbox && (inbox.length >= 8 || text === inbox)) text = text.replaceAll(inbox, hidden)
  return text.toWellFormed()
    .replace(/-----BEGIN [^\r\n-]*(?:PRIVATE KEY|OPENSSH KEY)-----[\s\S]*?(?:-----END [^\r\n-]*KEY-----|$)/gi, hidden)
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>\x60\\]+/gi, hidden)
    .replace(/(?:\b(?:\d{1,3}(?:\.\d{1,3}){3}|localhost|(?:[\da-z-]+\.)+[\da-z-]+)|\[[\da-f:]+\]):\d{2,5}\b/gi, hidden)
    .replace(/\b(?:bearer|basic)\s+[a-z\d._~+/=-]+/gi, hidden)
    .replace(/\b(?:sk-[a-z\d_-]{12,}|gh[pousr]_[a-z\d_]{12,}|github_pat_[a-z\d_]{12,}|(?:AKIA|ASIA)[A-Z\d]{16}|xox[a-z]-[a-z\d-]{10,}|eyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+)\b/gi, hidden)
    .replace(/(["']?([\w-]+)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;}&]+)/gi,
      (match, label: string, key: string, value: string) =>
        secretKey(key, /^(?:0|[1-9]\d*)$/.test(value) ? Number(value) : value) ? label + hidden : match)
    .replace(/((?:--)(?:[\w-]+)[ =]+)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s;]+)/gi,
      (match, label: string, value: string) => secretKey(label.trimEnd(), value) ? label + hidden : match)
}

function decode(bytes: Uint8Array, limit: number): { status: ReadStatus, value: unknown } {
  if (bytes.byteLength > limit + 65536) return { status: 'too-large', value: null }
  try {
    const text = gunzipSync(bytes, { maxOutputLength: limit }).toString('utf8')
    return { status: 'read', value: JSON.parse(text) }
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'too-large' : 'invalid', value: null }
  }
}

export function sanitizer(inbox: string, size: number, stringLimit = 12_000) {
  let truncated = false
  let remaining = size
  let edits = 0
  function stop() {
    truncated = true
    edits++
    return { truncated: true }
  }
  function walk(value: unknown, depth = 0, fileMap = false): unknown {
    if ((remaining -= 12) < 0 || depth > 24) return stop()
    if (typeof value === 'string') {
      let structured = false
      if (value.length <= maxContext && /^\s*[[{]/.test(value)) {
        let parsed: unknown
        try { parsed = JSON.parse(value) } catch { /* Keep ordinary source and partial JSON as text. */ }
        if (parsed !== undefined) {
          structured = true
          const previousEdits = edits
          const budget = remaining
          const safe = walk(parsed, depth + 1)
          remaining = budget
          if (edits !== previousEdits) value = JSON.stringify(safe)
        }
      }
      // A clipped nested JSON string can end in the middle of an escaped credential.
      const text = value as string
      const safe = structured ? text
        : /\\["'](?:[\w-]*(?:secret|token|password|key|authorization|credential|cookie)[\w-]*)\\["']\s*[:=]/i.test(text)
        ? hidden : cleanText(text, inbox)
      if (safe !== text) edits++
      const limit = Math.min(remaining, stringLimit)
      if (safe.length > limit) {
        truncated = true
        edits++
        remaining -= limit
        return { preview: safe.slice(0, limit).toWellFormed(), truncated: true, length: safe.length }
      }
      remaining -= safe.length
      return safe
    }
    if (Array.isArray(value)) {
      const items = []
      for (const item of value) {
        if (remaining < 16) {
          items.push(stop())
          break
        }
        items.push(walk(item, depth + 1))
      }
      return items
    }
    if (value instanceof Date) return value.toISOString()
    const fields = record(value)
    if (!fields) return value
    const path = fields.path ?? fields.file ?? fields.filename
    const callPath = record(record(fields.call)?.args)?.path ?? record(fields.input)?.path
    const privateFile = [path, callPath].some(path => typeof path === 'string' && privatePath(path))
    const entries: [string,unknown][] = []
    for (const [key, item] of Object.entries(fields)) {
      if (key.length > 512 || remaining < key.length + 32) {
        entries.push(['…', stop()])
        break
      }
      remaining -= key.length + 8
      const name = cleanText(key, inbox)
      if ((fileMap || /[./]/.test(name)) && privatePath(name)) {
        edits++
        entries.push([hidden, hidden])
      } else if (item !== null && (secretKey(key, item) || name !== key
        || privateFile && /^(?:path|file|filename|command|before|after|content|text|result|output|receipt)$/i.test(key)
        || Array.isArray(item) && /^(?:header|env|cookie)s?$/i.test(String(fields.name ?? '')))) {
        edits++
        entries.push([name, hidden])
      } else {
        entries.push([name, walk(item, depth + 1, /^(?:files|initialFiles|project_files)$/.test(key))])
      }
    }
    return Object.fromEntries(entries)
  }
  return { walk, get truncated() { return truncated }, get changed() { return edits > 0 } }
}

function count(input: string | null, fallback: number, min: number, max: number) {
  if (input === null) return fallback
  if (!/^\d{1,9}$/.test(input)) return
  const value = Number(input)
  if (value >= min && value <= max) return value
}

function page(rows: Row[], offset: number, limit: number, inbox: string): Page {
  let truncated = false
  const visible = rows.slice(0, limit).map(row => {
    const safe = sanitizer(inbox, 16_000)
    const value = safe.walk(row) as Row
    truncated ||= safe.truncated
    return value
  })
  return { rows: visible, offset, nextOffset: rows.length > limit ? offset + limit : null, truncated }
}

async function readObject(objects: Services['objects'], key: string) {
  try {
    return decode(await objects.get(key), objectKey.exec(key)?.[3] ? maxContext : maxSnapshot)
  } catch (error) {
    const issue = error as { code?: string, name?: string, status?: number, $metadata?: { httpStatusCode?: number } }
    const missing = ['ENOENT', 'NoSuchKey', 'NotFound', 'NoSuchObject'].some(code => code === issue?.code || code === issue?.name)
      || (issue?.status ?? issue?.$metadata?.httpStatusCode) === 404
    return { status: missing ? 'missing' : 'unavailable', value: null } as const
  }
}

async function registered(db: Services['db'], id: string, key: string) {
  const match = objectKey.exec(key)
  if (match?.[1] !== id) return false
  const { rowCount } = await db.query('SELECT 1 FROM tiny_objects WHERE run_id=$1 AND key=$2 AND epoch::text=$3',
    [id, key, match[2]])
  return !!rowCount
}

async function snapshot(services: Services, id: string, key: string, valid: (run: Row) => boolean) {
  const absent = { status: 'missing', state: undefined } as const
  if (objectKey.exec(key)?.[3] || !await registered(services.db, id, key)) return absent
  const { value, status } = await readObject(services.objects, key)
  if (status !== 'read') return { status, state: undefined }
  const state = record(value)
  const run = record(state?.run)
  if (!state || run?.id !== id || !valid(run)) return { status: 'invalid' as const, state: undefined }
  return { status, state }
}

async function workspace(services: Services, run: RunRef) {
  if (run.snapshot !== null) {
    return { source: 'checkpoint' as const, ...await snapshot(services, run.id, run.snapshot, data => data.steps === run.steps) }
  }
  if (run.parent_run_id !== null || run.base?.key !== undefined) {
    const key = run.base?.key
    if (!key || run.base?.headId !== run.parent_run_id || key !== run.parent_snapshot || !run.parent_run_id) {
      return { source: 'initial' as const, status: 'missing' as const, state: undefined }
    }
    return { source: 'initial' as const,
      ...await snapshot(services, run.parent_run_id, key, data => record(data.end)?.reason === 'done') }
  }
  const agent = run.mode === 'agent'
  return { source: 'initial' as const, status: 'read' as const,
    state: agent ? { files: run.base?.initialFiles ?? {} } : { source: run.base?.initial ?? fixture } }
}

function fileView(path: string, text: unknown, offset: number, inbox: string) {
  if (typeof text !== 'string') return { path, status: 'missing', text: null, nextOffset: null, truncated: false } as const
  const safe = sanitizer(inbox, maxSnapshot, maxSnapshot)
  // JSON files use the same structural redaction as database and object fields.
  let redacted = cleanText(text, inbox)
  if (/^\s*[[{]/.test(text)) {
    try {
      const masked = safe.walk(JSON.parse(text))
      redacted = safe.changed ? JSON.stringify(masked, null, 2) : text
    } catch { /* Ordinary source is already scrubbed as text. */ }
  }
  let end = Math.min(offset + filePageSize, redacted.length)
  if (/[\uD800-\uDBFF]/.test(redacted.charAt(end - 1))) end--
  const nextOffset = end < redacted.length ? end : null
  return { path, status: 'read' as const, text: redacted.slice(offset, end).toWellFormed(),
    nextOffset, truncated: nextOffset !== null || safe.truncated }
}

export async function inspectRun(services: Services, id: string, params: URLSearchParams): Promise<Inspection | null> {
  const kind = params.get('kind')
  if (!uuid.test(id) || kind !== 'pg' && kind !== 'objects' && kind !== 'sandbox') return null
  const extras = kind === 'pg' ? ['table'] : kind === 'objects' ? ['key'] : ['view', 'path', 'fileOffset']
  for (const key of params.keys()) {
    if (!['kind', 'offset', 'limit', ...extras].includes(key) || params.getAll(key).length !== 1) return null
  }
  const offset = count(params.get('offset'), 0, 0, 100_000)
  const limit = count(params.get('limit'), 10, 1, 25)
  const fileOffset = count(params.get('fileOffset'), 0, 0, maxSnapshot)
  if (offset === undefined || limit === undefined || fileOffset === undefined) return null
  const table = pgTables.find(table => table === (params.get('table') ?? 'tiny_runs'))
  const view = params.get('view') ?? 'files'
  const key = params.get('key')
  const path = params.get('path')
  if (kind === 'pg' && !table || !['attempts', 'tools', 'files'].includes(view)
    || key !== null && (key.length > 120 || objectKey.exec(key)?.[1] !== id.toLowerCase())
    || path !== null && (view !== 'files' || !workspacePath(path))
    || params.has('fileOffset') && path === null) return null

  const { db, objects, backend } = services
  const { rows: [run] } = await db.query<RunRef>(`SELECT r.id,r.inbox_key,r.snapshot,r.steps,r.session_id,r.parent_run_id,
    r.context->>'mode' AS mode,r.context->'base' AS base,p.snapshot AS parent_snapshot FROM tiny_runs r
    LEFT JOIN tiny_runs p ON p.id=r.parent_run_id AND p.session_id=r.session_id AND p.status='done'
    WHERE r.id=$1`, [id])
  if (!run) return null
  const loadRows = async (sql: string) =>
    (await db.query<Row>(sql + ' LIMIT $2 OFFSET $3', [run.id, limit + 1, offset])).rows
  const present = (rows: Row[]) => page(rows, offset, limit, run.inbox_key)

  if (kind === 'pg' && table) {
    const rows = await loadRows(tables[table])
    if (table === 'tiny_dispatches') {
      for (const row of rows.slice(0, limit)) {
        if (Buffer.isBuffer(row.context_payload)) {
          row.context_payload = { bytes: row.context_payload.byteLength, ...decode(row.context_payload, maxInlineContext) }
        }
      }
    }
    return { kind, table, tables: pgTables, ...present(rows) }
  }

  if (kind === 'objects') {
    let object = null
    if (key !== null) {
      if (!await registered(db, run.id, key)) return null
      const result = await readObject(objects, key)
      const data = record(result.value)
      const valid = objectKey.exec(key)?.[3]
        ? Array.isArray(data?.messages) && Array.isArray(data?.tools)
        : record(data?.run)?.id === run.id
      const status = result.status === 'read' && !valid ? 'invalid' : result.status
      const safe = sanitizer(run.inbox_key, 48_000)
      object = { key, status, value: status === 'read' ? safe.walk(result.value) : null, truncated: safe.truncated }
    }
    return { kind, backend: backend === 'oss' ? 'oss' : backend === 'cloud' || backend === 's3' ? 's3' : 'local',
      ...present(await loadRows(registry)), object }
  }

  if (view === 'attempts') {
    return { kind: 'sandbox', view, source: 'none', status: 'read', pending: null, file: null,
      ...present(await loadRows(attempts)) }
  }

  const { source, status, state } = await workspace(services, run)
  if (view === 'tools') {
    const current = source === 'checkpoint' ? record(state?.run) : undefined
    const turns = Array.isArray(current?.turns) ? current.turns : []
    const rows = await loadRows(toolSpans)
    for (const row of rows.slice(0, limit)) {
      const step = typeof row.id === 'string' && /^a\d+\/t(\d+)$/.exec(row.id)
      const turn = step && turns.find(turn => record(turn)?.id === run.id + '/' + step[1])
      row.receipt = turn && record(record(turn)?.call)?.name === row.name ? turn : null
    }
    const safe = sanitizer(run.inbox_key, 16_000)
    const pending = current?.pending === undefined ? null : safe.walk(current.pending)
    const result = present(rows)
    return { kind: 'sandbox', view, source, status, pending, file: null, ...result,
      truncated: result.truncated || safe.truncated }
  }

  const files = run.mode === 'personal' ? {} : run.mode === 'agent' ? record(state?.files)
    : typeof state?.source === 'string' ? { 'sum.js': state.source } : undefined
  const safeStatus = status === 'read' && !files ? 'invalid' : status
  const paths = Object.keys(files ?? {}).sort().filter(workspacePath)
  const isPrivate = (path: string) => privatePath(path) || cleanText(path, run.inbox_key) !== path
  const rows = paths.slice(offset, offset + limit + 1).map(path => isPrivate(path)
    ? { path: hidden, status: 'redacted' } : { path, status: 'read' })
  const file = path === null ? null : isPrivate(path)
    ? { path: hidden, status: 'redacted' as const, text: null, nextOffset: null, truncated: false }
    : files && Object.hasOwn(files, path) ? fileView(path, files[path], fileOffset, run.inbox_key)
    : { path, status: safeStatus === 'read' ? 'missing' as const : safeStatus,
      text: null, nextOffset: null, truncated: false }
  return { kind: 'sandbox', view: 'files', source, status: safeStatus, pending: null, file, ...present(rows) }
}

export async function inspectGuidance(services: Services, job: Job & { inbox_key:string }) {
  const settings=effectiveSettings(job.context)
  const safe=sanitizer(job.inbox_key,180_000,16_384)
  const checkpoint=job.snapshot ? await snapshot(services, job.id, job.snapshot, run=>run.steps===job.steps) : null
  const run=record(checkpoint?.state?.run)
  const turns=Array.isArray(run?.turns) ? run.turns : []
  const value=safe.walk({
    project:run?.projectGuidance ?? null,
    note:job.memory, documents:job.context.docs ?? [],
    enabled:settings.enabledTools.includes('load_skill'), ask:settings.askTools.includes('load_skill'),
    calls:turns.filter(turn=>record(record(turn)?.call)?.name==='load_skill'),
    builtInSkills,
  })
  return {kind:'guidance',status:checkpoint?.status ?? 'absent',value,truncated:safe.truncated}
}
