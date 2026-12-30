import { gunzipSync } from 'node:zlib'
import { isFilePath } from '../domains/project/path.js'
import type { RunRow } from '../infra/db.ts'
import { effectiveSettings } from '../infra/settings.ts'
import { builtInSkills } from '../domains/project/guidance.ts'
import { sampleFiles } from '../llm/model.ts'
import type { StorageClients } from '../infra/bootstrap.ts'
import type { SessionBase } from '../infra/sessions.ts'

// GET parameters: kind=pg|objects|sandbox, offset (default 0), limit (default 10, max 25).
// pg: table=runs (default) or one of pgTables.
// objects: objectPath selects a registered Run object. rows always contains the registry page.
// sandbox: view=files (default)|leases|tools. path selects a workspace file, fileOffset pages its text.
// Empty lists use rows: []; nextOffset is null on the last page. Invalid queries and unknown Runs return null.
export const pgTables = [
  'runs', 'sessions', 'run_events', 'model_calls', 'run_leases', 'child_runs',
  'trace_spans', 'stored_objects', 'trace_scores', 'project_prompts', 'knowledge_docs', 'memory_evidence',
  'debug_frames', 'debug_controls',
] as const

type Row = Record<string, unknown>
type Page = { rows: Row[], offset: number, nextOffset: number | null, truncated: boolean }
type ReadStatus = 'read' | 'missing' | 'unavailable' | 'invalid' | 'too-large'
type WorkspaceSource = 'checkpoint' | 'initial' | 'none'
export type Inspection =
  | (Page & { kind: 'pg', table: typeof pgTables[number], tables: typeof pgTables })
  | (Page & { kind: 'objects', backend: 'local' | 's3' | 'oss',
      object: { objectPath: string, status: ReadStatus, value: unknown, truncated: boolean } | null })
  | (Page & { kind: 'sandbox', view: 'files' | 'leases' | 'tools', source: WorkspaceSource,
      status: ReadStatus, pending: unknown,
      file: { path: string, status: ReadStatus | 'redacted', text: string | null,
        nextOffset: number | null, truncated: boolean } | null })

const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const uuid = new RegExp('^' + uuidPattern + '$', 'i')
const objectPattern = new RegExp('^(checkpoints|model-inputs)/(' + uuidPattern + ')/(0|[1-9][0-9]{0,9})/(' + uuidPattern + ')[.]json[.]gz$')
const hidden = '[已隐藏]'
const maxContext = 32 * 1024 * 1024
const maxCheckpoint = 16 * 1024 * 1024
const maxInlineContext = 32 * 1024
const filePageSize = 16 * 1024

type RunRef = Pick<RunRow, 'id' | 'idempotency_key' | 'checkpoint_path' | 'steps_used' | 'parent_run_id'> & {
  parent_checkpoint_path: string | null
  base: SessionBase | null
}

const leases = 'SELECT * FROM run_leases WHERE run_id=$1 ORDER BY lease_version DESC'
const toolSpans = "SELECT * FROM trace_spans WHERE trace_id=$1 AND kind='tool' ORDER BY started_at,id"
const tables: Record<typeof pgTables[number], string> = {
  runs: 'SELECT * FROM runs WHERE id=$1',
  sessions: 'SELECT s.* FROM sessions s JOIN runs r ON r.session_id=s.id WHERE r.id=$1',
  run_events: 'SELECT * FROM run_events WHERE run_id=$1 ORDER BY seq DESC',
  debug_frames: 'SELECT * FROM debug_frames WHERE run_id=$1 ORDER BY seq DESC',
  debug_controls: 'SELECT * FROM debug_controls WHERE run_id=$1',
  model_calls: 'SELECT * FROM model_calls WHERE run_id=$1 ORDER BY step DESC',
  run_leases: leases,
  child_runs: 'SELECT * FROM child_runs WHERE run_id=$1 ORDER BY call_id, child_id',
  trace_spans: 'SELECT * FROM trace_spans WHERE trace_id=$1 ORDER BY started_at,id',
  stored_objects: 'SELECT * FROM stored_objects WHERE run_id=$1 ORDER BY created_at DESC,object_path',
  trace_scores: 'SELECT * FROM trace_scores WHERE trace_id=$1 ORDER BY name',
  project_prompts: `SELECT p.* FROM project_prompts p JOIN runs r
    ON r.frozen_inputs #> '{prompt,version}' = to_jsonb(p.version) WHERE r.id=$1`,
  knowledge_docs: `SELECT d.* FROM knowledge_docs d WHERE
    EXISTS (SELECT 1 FROM memory_evidence e WHERE e.run_id=$1 AND e.doc_id=d.id)
    OR EXISTS (SELECT 1 FROM runs r WHERE r.id=$1 AND r.frozen_inputs->'retrievedDocs' @> jsonb_build_array(jsonb_build_object('id',d.id)))
    ORDER BY d.id`,
  memory_evidence: 'SELECT * FROM memory_evidence WHERE run_id=$1 ORDER BY doc_id,span_id',
}

const registry = `SELECT o.*, o.object_path IS NOT DISTINCT FROM r.checkpoint_path AS active
  FROM stored_objects o JOIN runs r ON r.id=o.run_id
  WHERE r.id=$1 AND o.object_path ~ ('^(checkpoints|model-inputs)/'||r.id::text||'/'||o.lease_version::text||'/${uuidPattern}[.]json[.]gz$')
  ORDER BY active DESC,o.created_at DESC,o.object_path`

function record(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

function secretKey(key: string, value: unknown) {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (name === 'tokenizer' && /^(?:o200k_base|cl100k_base|utf8)$/.test(String(value))) return false
  if (typeof value === 'number' && /^(?:token(?:count|limit)|(?:max|total|estimated|actual|cached|uncached|reasoning|input|output|prompt|completion|summary|history|tool|system|context|retrieval|budget|message|check|response|request|cache|schema|keeprecent)*tokens(?:used|count|limit|before|after)?)$/.test(name)) return false
  return /(?:authorization|password|passwd|passphrase|privatekey|secret|apikey|accesskey|sshkey|credential|signature|token|cookie|idempotency|inboxkey|connectionstring|endpoint|dsn|webhook|clientkey|sessionkey|socketpath|hostpath|(?:sandbox|toolprocess|envd)(?:key|auth|url|addr))/.test(name)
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

function cleanText(text: string, idempotencyKey: string) {
  if (idempotencyKey && (idempotencyKey.length >= 8 || text === idempotencyKey)) text = text.replaceAll(idempotencyKey, hidden)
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

export function sanitizer(idempotencyKey: string, size: number, stringLimit = 12_000) {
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
        ? hidden : cleanText(text, idempotencyKey)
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
      const name = cleanText(key, idempotencyKey)
      if ((fileMap || /[./]/.test(name)) && privatePath(name)) {
        edits++
        entries.push([hidden, hidden])
      } else if (item !== null && (secretKey(key, item) || name !== key
        || privateFile && /^(?:path|file|filename|command|before|after|content|text|result|output|receipt)$/i.test(key)
        || Array.isArray(item) && /^(?:header|env|cookie)s?$/i.test(String(fields.name ?? '')))) {
        edits++
        entries.push([name, hidden])
      } else {
        entries.push([name, walk(item, depth + 1, /^(?:files|initialFiles|initial_files)$/.test(key))])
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

function page(rows: Row[], offset: number, limit: number, idempotencyKey: string): Page {
  let truncated = false
  const visible = rows.slice(0, limit).map(row => {
    const safe = sanitizer(idempotencyKey, 16_000)
    const value = safe.walk(row) as Row
    truncated ||= safe.truncated
    return value
  })
  return { rows: visible, offset, nextOffset: rows.length > limit ? offset + limit : null, truncated }
}

async function readObject(objectStore: StorageClients['objectStore'], objectPath: string) {
  try {
    return decode(await objectStore.get(objectPath), objectPath.startsWith('model-inputs/') ? maxContext : maxCheckpoint)
  } catch (error) {
    const issue = error as { code?: string, name?: string, status?: number, $metadata?: { httpStatusCode?: number } }
    const missing = ['ENOENT', 'NoSuchKey', 'NotFound', 'NoSuchObject'].some(code => code === issue?.code || code === issue?.name)
      || (issue?.status ?? issue?.$metadata?.httpStatusCode) === 404
    return { status: missing ? 'missing' : 'unavailable', value: null } as const
  }
}

async function registered(db: StorageClients['db'], id: string, objectPath: string) {
  const match = objectPattern.exec(objectPath)
  if (match?.[2] !== id) return false
  const { rowCount } = await db.query('SELECT 1 FROM stored_objects WHERE run_id=$1 AND object_path=$2 AND lease_version::text=$3',
    [id, objectPath, match[3]])
  return !!rowCount
}

async function inspectCheckpoint(storage: StorageClients, id: string, objectPath: string, valid: (loopState: Row) => boolean) {
  const absent = { status: 'missing', checkpoint: undefined } as const
  if (!objectPath.startsWith('checkpoints/') || !await registered(storage.db, id, objectPath)) return absent
  const { value, status } = await readObject(storage.objectStore, objectPath)
  if (status !== 'read') return { status, checkpoint: undefined }
  const checkpoint = record(value)
  const loopState = record(checkpoint?.loopState)
  if (!checkpoint || loopState?.id !== id || !valid(loopState)) return { status: 'invalid' as const, checkpoint: undefined }
  return { status, checkpoint }
}

async function workspace(storage: StorageClients, run: RunRef) {
  if (run.checkpoint_path !== null) {
    return { source: 'checkpoint' as const,
      ...await inspectCheckpoint(storage, run.id, run.checkpoint_path, state => state.stepsUsed === run.steps_used) }
  }
  if (run.parent_run_id !== null || run.base?.checkpointPath !== undefined) {
    const path = run.base?.checkpointPath
    if (!path || run.base?.headRunId !== run.parent_run_id || path !== run.parent_checkpoint_path || !run.parent_run_id) {
      return { source: 'initial' as const, status: 'missing' as const, checkpoint: undefined }
    }
    return { source: 'initial' as const,
      ...await inspectCheckpoint(storage, run.parent_run_id, path, state => record(state.stopResult)?.reason === 'done') }
  }
  return { source: 'initial' as const, status: 'read' as const,
    checkpoint: { files: run.base?.initialFiles ?? sampleFiles } }
}

function fileView(path: string, text: unknown, offset: number, idempotencyKey: string) {
  if (typeof text !== 'string') return { path, status: 'missing', text: null, nextOffset: null, truncated: false } as const
  const safe = sanitizer(idempotencyKey, maxCheckpoint, maxCheckpoint)
  // JSON files use the same structural redaction as database and object fields.
  let redacted = cleanText(text, idempotencyKey)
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

export async function inspectRun(storage: StorageClients, id: string, params: URLSearchParams): Promise<Inspection | null> {
  const kind = params.get('kind')
  if (!uuid.test(id) || kind !== 'pg' && kind !== 'objects' && kind !== 'sandbox') return null
  const extras = kind === 'pg' ? ['table'] : kind === 'objects' ? ['objectPath'] : ['view', 'path', 'fileOffset']
  for (const key of params.keys()) {
    if (!['kind', 'offset', 'limit', ...extras].includes(key) || params.getAll(key).length !== 1) return null
  }
  const offset = count(params.get('offset'), 0, 0, 100_000)
  const limit = count(params.get('limit'), 10, 1, 25)
  const fileOffset = count(params.get('fileOffset'), 0, 0, maxCheckpoint)
  if (offset === undefined || limit === undefined || fileOffset === undefined) return null
  const table = pgTables.find(table => table === (params.get('table') ?? 'runs'))
  const view = params.get('view') ?? 'files'
  const objectPath = params.get('objectPath')
  const path = params.get('path')
  if (kind === 'pg' && !table || !['leases', 'tools', 'files'].includes(view)
    || objectPath !== null && (objectPath.length > 120 || objectPattern.exec(objectPath)?.[2] !== id.toLowerCase())
    || path !== null && (view !== 'files' || !workspacePath(path))
    || params.has('fileOffset') && path === null) return null

  const { db, objectStore } = storage
  const { rows: [run] } = await db.query<RunRef>(`SELECT r.id,r.idempotency_key,r.checkpoint_path,r.steps_used,r.parent_run_id,
    r.frozen_inputs->'base' AS base,p.checkpoint_path AS parent_checkpoint_path FROM runs r
    LEFT JOIN runs p ON p.id=r.parent_run_id AND p.session_id=r.session_id AND p.status='done'
    WHERE r.id=$1`, [id])
  if (!run) return null
  const loadRows = async (sql: string) =>
    (await db.query<Row>(sql + ' LIMIT $2 OFFSET $3', [run.id, limit + 1, offset])).rows
  const present = (rows: Row[]) => page(rows, offset, limit, run.idempotency_key)

  if (kind === 'pg' && table) {
    const rows = await loadRows(tables[table])
    if (table === 'model_calls') {
      for (const row of rows.slice(0, limit)) {
        if (Buffer.isBuffer(row.model_input_gzip)) {
          row.model_input_gzip = { bytes: row.model_input_gzip.byteLength, ...decode(row.model_input_gzip, maxInlineContext) }
        }
      }
    }
    return { kind, table, tables: pgTables, ...present(rows) }
  }

  if (kind === 'objects') {
    let object = null
    if (objectPath !== null) {
      if (!await registered(db, run.id, objectPath)) return null
      const result = await readObject(objectStore, objectPath)
      const data = record(result.value)
      const valid = objectPath.startsWith('model-inputs/')
        ? Array.isArray(data?.messages) && Array.isArray(data?.tools)
        : record(data?.loopState)?.id === run.id
      const status = result.status === 'read' && !valid ? 'invalid' : result.status
      const safe = sanitizer(run.idempotency_key, 48_000)
      object = { objectPath, status, value: status === 'read' ? safe.walk(result.value) : null, truncated: safe.truncated }
    }
    return { kind, backend: storage.storageBackend, ...present(await loadRows(registry)), object }
  }

  if (view === 'leases') {
    return { kind: 'sandbox', view, source: 'none', status: 'read', pending: null, file: null,
      ...present(await loadRows(leases)) }
  }

  const { source, status, checkpoint } = await workspace(storage, run)
  if (view === 'tools') {
    const loopState = source === 'checkpoint' ? record(checkpoint?.loopState) : undefined
    const toolHistory = Array.isArray(loopState?.toolHistory) ? loopState.toolHistory : []
    const rows = await loadRows(toolSpans)
    for (const row of rows.slice(0, limit)) {
      const step = typeof row.id === 'string' && /^lease-\d+\/t(\d+)$/.exec(row.id)
      const execution = step && toolHistory.find(entry => record(entry)?.id === run.id + '/' + step[1])
      row.receipt = execution && record(record(execution)?.call)?.name === row.name ? execution : null
    }
    const safe = sanitizer(run.idempotency_key, 16_000)
    const pending = safe.walk(loopState?.pendingToolCall ?? null)
    const result = present(rows)
    return { kind: 'sandbox', view, source, status, pending, file: null, ...result,
      truncated: result.truncated || safe.truncated }
  }

  const files = record(checkpoint?.files)
  const safeStatus = status === 'read' && !files ? 'invalid' : status
  const paths = Object.keys(files ?? {}).sort().filter(workspacePath)
  const isPrivate = (path: string) => privatePath(path) || cleanText(path, run.idempotency_key) !== path
  const rows = paths.slice(offset, offset + limit + 1).map(path => isPrivate(path)
    ? { path: hidden, status: 'redacted' } : { path, status: 'read' })
  const file = path === null ? null : isPrivate(path)
    ? { path: hidden, status: 'redacted' as const, text: null, nextOffset: null, truncated: false }
    : files && Object.hasOwn(files, path) ? fileView(path, files[path], fileOffset, run.idempotency_key)
    : { path, status: safeStatus === 'read' ? 'missing' as const : safeStatus,
      text: null, nextOffset: null, truncated: false }
  return { kind: 'sandbox', view: 'files', source, status: safeStatus, pending: null, file, ...present(rows) }
}

export async function inspectGuidance(storage: StorageClients, run: RunRow) {
  const settings = effectiveSettings(run.frozen_inputs)
  const safe = sanitizer(run.idempotency_key, 180_000, 16_384)
  const result = run.checkpoint_path
    ? await inspectCheckpoint(storage, run.id, run.checkpoint_path, state => state.stepsUsed === run.steps_used)
    : null
  const loopState = record(result?.checkpoint?.loopState)
  const toolHistory = Array.isArray(loopState?.toolHistory) ? loopState.toolHistory : []
  const value = safe.walk({
    project: loopState?.projectGuidance ?? null,
    note: run.shared_note, documents: run.frozen_inputs.retrievedDocs ?? [],
    enabled: settings.enabledTools.includes('load_skill'), ask: settings.askTools.includes('load_skill'),
    calls: toolHistory.filter(entry => record(record(entry)?.call)?.name === 'load_skill'),
    builtInSkills,
  })
  return { kind: 'guidance', status: result?.status ?? 'absent', value, truncated: safe.truncated }
}
