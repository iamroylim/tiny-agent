import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { debugSources, debugView, debugCommand } from '../observability/debug.ts'
import { inspectRun, inspectGuidance } from '../observability/inspection.ts'
import { flowView } from '../observability/flow.ts'
import { modelFetch, ollamaEndpoint } from '../llm/gateway.ts'
import { projectDownload, projectFilesSchema, unifiedDiff } from '../domains/project/files.ts'
import { projectShellAvailable, shellAvailable } from '../sandbox/shell-sandbox.ts'
import { previewBudget } from '../observability/context-preview.ts'
import { ContextOverflow } from '../core/context.ts'
import { allToolNames } from '../core/tools.ts'
import { handleObserveRoute } from './observe.ts'
import { InvalidSuite } from '../observability/evals.ts'
import { bounds, defaults, effectiveSettings, readSettings, saveSettings } from '../infra/settings.ts'
import { sessionView } from '../infra/sessions.ts'
import { NoAvailableRouteError, resolveModelRoute } from '../llm/router.ts'
import {
  applyApproval, cancelRun, Conflict, pauseRun, resumeRun, submitRun, undoSessionHead,
  type RunRow,
} from '../infra/db.ts'
import {
  deleteOrphanObjects, readCheckpoint, readModelInput, readSessionFiles, StorageUnavailable,
} from '../infra/checkpoints.ts'
import type { StorageClients } from '../infra/bootstrap.ts'

const assets = new Map([['/', 'index.html'], ['/topology', 'topology.html'], ['/execution.html', 'execution.html']])
for (const file of ['runs.js', 'studio.js', 'memory.js', 'team.js', 'inspect.js', 'runtime.js', 'trace.js', 'flow.js', 'data-view.js', 'context-view.js', 'workbench.js', 'guide.js', 'debugger.js', 'debug-data.js', 'debug-scene.js']) {
  assets.set('/' + file, 'scripts/' + file)
}
for (const file of ['studio.css', 'flow.css', 'context-view.css', 'agent.css', 'debug.css']) {
  assets.set('/' + file, 'styles/' + file)
}
for (const file of ['three.module.js', 'three.core.js']) assets.set('/vendor/' + file, '../node_modules/three/build/' + file)
assets.set('/project-path.js', '../src/domains/project/path.js')

const revision = z.int().min(0)
const runInputSchema = z.strictObject({
  task: z.string().trim().min(1).max(32000).refine(s => s.isWellFormed() && !s.includes('\0')),
  workspaceMode: z.enum(['project', 'demo']).optional(),
  files: projectFilesSchema.optional(),
  debug: z.enum(['off', 'pause-after-tool', 'expire-first-lease', 'break-on-start']).optional(),
  runtimeRevision: revision.optional(),
  session: z.strictObject({ id: z.uuid().toLowerCase(), revision }).optional(),
  permission: z.enum(['ask', 'read-only']).optional(),
})
const approvalSchema = z.strictObject({ id: z.string().max(100), allow: z.boolean() })
const noteSchema = z.strictObject({ note: z.string().max(1000), revision: z.int().min(0) })

class Invalid extends Error {}

function storageFailure(error: unknown) {
  if (error instanceof StorageUnavailable) return null
  throw error
}

async function readJsonBody(req: IncomingMessage, limit = 65536) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Invalid()
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) throw new Invalid()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

function followEvents(
  { db, eventBus }: StorageClients,
  res: ServerResponse,
  run: Pick<RunRow, 'id' | 'status' | 'lease_version' | 'steps_used'>,
  cursor: number,
) {
  const { id } = run
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' })
  res.write(': connected\nretry: 700\n\n')
  let busy = false
  async function flush() {
    if (busy || res.destroyed) return
    busy = true
    try {
      const { rows } = await db.query('SELECT seq,kind,detail,at FROM run_events WHERE run_id=$1 AND seq>$2 ORDER BY seq', [id, cursor])
      for (const row of rows) {
        cursor = row.seq
        if (!res.write('id: ' + cursor + '\ndata: ' + JSON.stringify(row) + '\n\n')) break
      }
    } catch { res.end() } finally { busy = false }
  }
  const offWake = eventBus.onWake(runId => { if (runId === id) void flush() })
  let behindDelta = false
  let behindThinking = false
  let preferDelta = false
  function send(eventName: 'delta' | 'thinking', frame: { leaseVersion: number, step: number, routeTry: number, chunk: string }, replace = false) {
    if (res.destroyed || frame.leaseVersion < run.lease_version
      || (frame.leaseVersion === run.lease_version && (run.status !== 'running' || frame.step < run.steps_used))) return
    if (res.writableNeedDrain) {
      if (eventName === 'thinking') behindThinking = true
      else behindDelta = true
      return
    }
    const ok = res.write('event: ' + eventName + '\ndata: ' + JSON.stringify({ ...frame, replace }) + '\n\n')
    if (!ok) preferDelta = eventName === 'thinking'
  }
  function flushChannel(eventName: 'delta' | 'thinking') {
    if (eventName === 'thinking') {
      behindThinking = false
      const thought = eventBus.getThinkingPreview(id)
      if (thought) send('thinking', thought, true)
    } else {
      behindDelta = false
      const prefix = eventBus.getTextPreview(id)
      if (prefix) send('delta', prefix, true)
    }
  }
  function catchUp(wantThinking: boolean, wantDelta: boolean) {
    const order: ('delta' | 'thinking')[] = preferDelta ? ['delta', 'thinking'] : ['thinking', 'delta']
    for (const ch of order) if (ch === 'thinking' ? wantThinking : wantDelta) flushChannel(ch)
  }
  const offDelta = eventBus.onTextDelta(id, (leaseVersion, chunk, step, routeTry, gap) => {
    if (!gap && !behindDelta) send('delta', { leaseVersion, chunk, step, routeTry })
  })
  const offThinking = eventBus.onThinkingDelta(id, (leaseVersion, chunk, step, routeTry, gap) => {
    if (!gap && !behindThinking) send('thinking', { leaseVersion, chunk, step, routeTry })
  })
  res.on('drain', () => { if (behindThinking || behindDelta) catchUp(behindThinking, behindDelta) })
  catchUp(true, true)
  const timer = setInterval(flush, 1500)
  const ping = setInterval(() => res.write(': alive\n\n'), 15000)
  res.once('close', () => { offWake(); offDelta(); offThinking(); clearInterval(timer); clearInterval(ping) })
  void flush()
}

export function createApiServer(storage: StorageClients, model: string) {
  const { db, eventBus, objectStore } = storage
  const server = createServer(async (req, res) => {
    function json(status: number, data: unknown) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    try {
      const host = req.headers.host || ''
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
        || (req.headers.origin && req.headers.origin !== 'http://' + host)) return json(403, { error: '仅限本机同源访问' })
      const path = new URL(req.url!, 'http://localhost').pathname
      const get = req.method === 'GET'
      const post = req.method === 'POST'

      if (get && assets.has(path)) {
        const name = assets.get(path)!
        const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html'
        const scripts = name === 'topology.html' || name === 'execution.html' ? "'unsafe-inline'" : "'self'"
        res.writeHead(200, {
          'content-type': type + '; charset=utf-8',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src " + scripts + "; connect-src 'self'; frame-ancestors 'none'",
        })
        return res.end(readFileSync(new URL('../../web/' + name, import.meta.url)))
      }
      if (get && path === '/guide') {
        const names = ['README', '01-first-run', '02-runtime', '03-context', '04-memory', '05-tools', '06-cloud']
        return json(200, names.map(name => readFileSync(new URL('../../docs/beginner/' + name + '.md', import.meta.url), 'utf8')))
      }
      if (get && path === '/health') {
        await db.query('SELECT 1')
        let modelReady = model !== 'mock'
        try {
          resolveModelRoute(model, true)
          if (modelReady && !model.startsWith('openai:') && !model.startsWith('route:')) {
            const url = ollamaEndpoint(process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434', '/api/show')
            const response = await modelFetch(url, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model }), signal: AbortSignal.timeout(2500), redirect: 'error',
            })
            modelReady = response.ok
            await response.body?.cancel()
          }
        } catch { modelReady = false }
        return json(200, { model, modelReady, redis: eventBus.ready, database: storage.database, objectStore: storage.storageBackend })
      }
      if (get && path === '/runtime') {
        return json(200, { ...await readSettings(db), defaults, bounds, model, tools: allToolNames, shell: shellAvailable(), projectShell: projectShellAvailable() })
      }
      if (post && path === '/runtime/preview') return json(200, previewBudget(await readJsonBody(req)))
      if (post && path === '/runtime') return json(200, await saveSettings(db, await readJsonBody(req)))

      if (get && path === '/memory') {
        const { rows } = await db.query("SELECT note,revision FROM shared_note WHERE scope='project'")
        return json(200, rows[0] ?? { note: '', revision: 0 })
      }
      if (post && path === '/memory') {
        const input = noteSchema.parse(await readJsonBody(req))
        const { rows } = await db.query(`INSERT INTO shared_note(scope,note,revision)
          SELECT 'project',$1,1 WHERE $2::int=0 OR EXISTS (SELECT 1 FROM shared_note WHERE scope='project' AND revision=$2)
          ON CONFLICT(scope) DO UPDATE SET note=$1,revision=shared_note.revision+1
          WHERE shared_note.revision=$2 RETURNING note,revision`, [input.note, input.revision])
        if (!rows.length) throw new Conflict('便签已更新，请重新读取')
        return json(200, rows[0])
      }

      if (get && path === '/runs') {
        const { rows } = await db.query(`SELECT id,LEFT(task,2000) AS task,status,lease_version,steps_used,created_at,session_id,model,
          COALESCE(frozen_inputs->>'workspaceMode','demo') AS workspace_mode,verification,published FROM runs ORDER BY created_at DESC LIMIT 100`)
        return json(200, rows)
      }
      if (post && path === '/runs') {
        const key = z.string().trim().min(1).max(100).parse(req.headers['idempotency-key'])
        const parsed = runInputSchema.safeParse(await readJsonBody(req, 14 * 1024 * 1024))
        if (!parsed.success) return json(400, {
          error: parsed.error.issues[0]?.path[0] === 'files'
            ? '文件名、类型、大小或路径不符合工作区要求，检查是否包含隐藏文件、凭据或冲突路径。'
            : '请检查任务内容及配置。',
        })
        const input = parsed.data
        const workspaceMode = input.workspaceMode ?? (model === 'mock' ? 'demo' : 'project')
        if (workspaceMode === 'project' && model === 'mock') return json(503, { error: '尚未接入生成模型，无法开始项目对话。' })
        const id = await submitRun(db, key, input.task, workspaceMode === 'project' ? model : 'mock', input.session,
          input.permission, input.runtimeRevision, input.debug, { workspaceMode, files: input.files })
        eventBus.publishSignal(id, 'submit')
        return json(201, { id })
      }

      if ((get || post) && /^\/(traces|library|batches)(\/|$)/.test(path)) {
        const data = await handleObserveRoute(db, path, model, post ? () => readJsonBody(req) : undefined)
        return data ? json(200, data) : json(404, { error: '记录不存在' })
      }
      if (get && path === '/debug/sources') return json(200, debugSources())
      const debug = path.match(/^\/runs\/([^/]+)\/debug$/)
      if (debug && (get || post)) {
        const id = z.uuid().parse(debug[1]).toLowerCase()
        const data = post
          ? await debugCommand(db, id, await readJsonBody(req))
          : await debugView(storage, id, new URL(req.url!, 'http://localhost').searchParams)
        return data ? json(200, data) : json(404, { error: '没有找到这次运行或调试帧' })
      }
      const inspection = path.match(/^\/runs\/([^/]+)\/inspect$/)
      if (get && inspection) {
        const id = z.uuid().parse(inspection[1]).toLowerCase()
        const params = new URL(req.url!, 'http://localhost').searchParams
        const kind = params.get('kind')
        if (kind === 'redis' || kind === 'guidance') {
          if (Array.from(params.keys()).some(k => params.getAll(k).length !== 1 || (k !== 'kind' && !(kind === 'redis' && k === 'before')))) {
            return json(400, { error: '无效的查看参数' })
          }
          const { rows: [run] } = await db.query<RunRow>('SELECT * FROM runs WHERE id=$1', [id])
          if (!run) return json(404, { error: '未找到任务' })
          const result = kind === 'redis'
            ? await eventBus.inspectSignals(id, params.get('before') ?? undefined)
            : await inspectGuidance(storage, run)
          return result ? json(200, result) : json(400, { error: '无效的查看参数' })
        }
        const result = await inspectRun(storage, id, params)
        return result ? json(200, result) : json(404, { error: '未找到本次运行的对应数据' })
      }
      const detail = path.match(/^\/runs\/([^/]+)\/context\/(\d+)$/)
      if (get && detail) {
        const id = z.uuid().parse(detail[1])
        const step = z.coerce.number().int().positive().max(100000).parse(detail[2])
        const { rows: [row] } = await db.query(`SELECT budget_report,model_input_path,model_input_gzip,input_tokens,output_tokens,cached_tokens,reasoning_tokens
          FROM model_calls WHERE run_id=$1 AND step=$2`, [id, step])
        const payload = row && await readModelInput(objectStore, row)
        if (!payload) return json(404, { error: '此步没有可查看的上下文' })
        return json(200, {
          ...payload, report: row.budget_report,
          input: row.input_tokens, output: row.output_tokens, cached: row.cached_tokens, reasoning: row.reasoning_tokens,
        })
      }

      const match = path.match(/^\/runs\/([^/]+)(?:\/(approve|cancel|events|pause|resume|step|undo|files|download|diff|flow))?$/)
      if (!match) return json(404, { error: '未知接口' })
      const id = z.uuid().parse(match[1])
      if (post && (match[2] === 'pause' || match[2] === 'resume' || match[2] === 'step' || match[2] === 'undo')) {
        const input = await readJsonBody(req)
        let stopLeaseVersion: number | undefined
        if (match[2] === 'undo') await undoSessionHead(db, id, z.strictObject({ revision }).parse(input).revision)
        else {
          const leaseVersion = z.strictObject({ leaseVersion: revision }).parse(input).leaseVersion
          if (match[2] === 'pause') {
            await pauseRun(db, id, leaseVersion)
            stopLeaseVersion = leaseVersion
          } else {
            await resumeRun(db, id, leaseVersion, { pauseAfterTool: match[2] === 'step' })
          }
        }
        eventBus.publishSignal(id, match[2], stopLeaseVersion)
        return json(200, { id })
      }
      if (post && (match[2] === 'approve' || match[2] === 'cancel')) {
        const input = await readJsonBody(req)
        if (match[2] === 'approve') {
          const decision = approvalSchema.parse(input)
          let checkpointPath: string | undefined
          if (decision.allow) {
            const { rows: [row] } = await db.query(
              "SELECT checkpoint_path FROM runs WHERE id=$1 AND status='waiting' AND approval_request->>'id'=$2",
              [id, decision.id],
            )
            if (!row?.checkpoint_path) throw new Conflict('审批已变化，请刷新')
            checkpointPath = row.checkpoint_path
            const { loopState } = await readCheckpoint(objectStore, row.checkpoint_path)
            if (loopState.id !== id || loopState.pendingToolCall?.id !== decision.id) throw new Conflict('审批与检查点不匹配')
          }
          await applyApproval(db, id, { ...decision, checkpointPath })
          eventBus.publishSignal(id, 'approve')
        } else {
          const leaseVersion = await cancelRun(db, id)
          eventBus.publishSignal(id, 'cancel', leaseVersion)
        }
        return json(200, { id })
      }
      if (!get) throw new Invalid()
      if (match[2] === 'flow') {
        const result = await flowView(storage, id)
        return result ? json(200, result) : json(404, { error: '未找到任务' })
      }
      const run = (await db.query<RunRow>('SELECT * FROM runs WHERE id=$1', [id])).rows[0]
      if (!run) return json(404, { error: '未找到任务' })
      if (match[2] === 'events') {
        const cursor = z.coerce.number().int().min(0).max(2147483647).parse(req.headers['last-event-id'] ?? 0)
        return followEvents(storage, res, { id, status: run.status, lease_version: run.lease_version, steps_used: run.steps_used }, cursor)
      }
      const workspaceMode = run.frozen_inputs.workspaceMode ?? 'demo'
      if (match[2] === 'files' || match[2] === 'download' || match[2] === 'diff') {
        if (match[2] === 'diff' && workspaceMode !== 'project') return json(404, { error: '此任务没有项目工作区' })
        const head = new URL(req.url!, 'http://localhost').searchParams.has('head') && run.session_id
        const files = head ? await readSessionFiles(objectStore, (await sessionView(db, head, false)).base)
          : run.checkpoint_path ? projectFilesSchema.parse((await readCheckpoint(objectStore, run.checkpoint_path)).files)
          : await readSessionFiles(objectStore, run.frozen_inputs.base)
        if (match[2] === 'files') return json(200, files)
        if (match[2] === 'diff') {
          const initial = await readSessionFiles(objectStore, run.frozen_inputs.base)
          return json(200, { diff: unifiedDiff(initial, files) })
        }
        const archive = projectDownload(files)
        res.writeHead(200, {
          'content-type': 'application/gzip', 'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="tiny-' + id.slice(0, 8) + '.tar.gz"',
        })
        return res.end(archive)
      }
      if (match[2]) throw new Invalid()
      const checkpoint = run.checkpoint_path ? await readCheckpoint(objectStore, run.checkpoint_path).catch(storageFailure) : null
      const files = workspaceMode !== 'demo'
        ? (checkpoint?.files ?? null)
        : run.checkpoint_path ? (checkpoint?.files ?? null)
        : await readSessionFiles(objectStore, run.frozen_inputs.base).catch(storageFailure)
      const filesUnavailable = workspaceMode !== 'demo'
        ? (run.checkpoint_path !== null && checkpoint === null)
        : files === null
      const toolHistory = checkpoint?.loopState.toolHistory ?? []
      const pendingToolCall = checkpoint?.loopState.pendingToolCall
      const leases = (await db.query(`SELECT worker,lease_version,outcome,sandbox_id,sandbox_bound_at,sandbox_closed_at
        FROM run_leases WHERE run_id=$1 ORDER BY lease_version`, [id])).rows
      const current = run.session_id && await sessionView(db, run.session_id)
      const session = current && {
        id: current.id, revision: current.revision, headRunId: current.headRunId, active: current.active,
        conversationHistory: current.base.conversationHistory,
        files: workspaceMode !== 'demo'
          ? null
          : current.headRunId === id ? files : await readSessionFiles(objectStore, current.base).catch(storageFailure),
      }
      const events = (await db.query('SELECT seq,kind,detail,at FROM run_events WHERE run_id=$1 ORDER BY seq', [id])).rows
      const usage = (await db.query('SELECT step,input_tokens,output_tokens,cached_tokens,reasoning_tokens,outcome,route_tries,budget_report FROM model_calls WHERE run_id=$1 ORDER BY step', [id])).rows
      const runtime = effectiveSettings(run.frozen_inputs)
      const { status, lease_version: leaseVersion, task: prompt, steps_used: stepsUsed, answer, approval_request: approvalRequest } = run
      const reasoning = checkpoint?.loopState.stopResult?.reasoning
      json(200, {
        id, workspaceMode, task: prompt, model: run.model, status, leaseVersion, stepsUsed, answer,
        verification: run.verification ?? checkpoint?.loopState.verification ?? null,
        published: Boolean(run.published),
        budgetUsage: checkpoint?.loopState.budgetUsage ?? null,
        ...(reasoning ? { reasoning } : {}),
        files, approvalRequest, events, usage, session, runtime,
        toolHistory, pendingToolCall, leases,
        debug: run.frozen_inputs.debug, pauseAfterTool: run.pause_after_tool,
        filesUnavailable, permission: runtime.permission,
      })
    } catch (error) {
      if (error instanceof ContextOverflow) return json(422, { error: '系统提示与工具声明已超过输入上限，请增大窗口或精简固定输入。' })
      if (error instanceof StorageUnavailable) return json(503, { error: '检查点暂不可读，请恢复对象存储后再批准' })
      if (error instanceof NoAvailableRouteError) return json(503, { error: '本机模型路由未配置、格式无效或缺少所需能力' })
      if (error instanceof InvalidSuite) return json(400, { error: error.message })
      if (error instanceof Conflict) return json(409, { error: error.message })
      if (error instanceof SyntaxError || error instanceof Invalid || error instanceof z.ZodError) return json(400, { error: '请求格式错误' })
      json(503, { error: '服务暂不可用，请稍后重试' })
    }
  })
  const gc = setInterval(() => void deleteOrphanObjects(db, objectStore).catch(() => console.error('GC failed')), 60000).unref()
  server.on('close', () => { clearInterval(gc) })
  return server
}
