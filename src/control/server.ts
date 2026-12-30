import { debugSources, debugView, debugCommand } from '../observability/debug.ts'
import { inspectRun, inspectGuidance } from '../observability/inspection.ts'
import { flowView } from '../observability/flow.ts'
import { modelFetch, ollamaEndpoint } from '../llm/gateway.ts'
import { projectDownload, projectFilesSchema, unifiedDiff } from '../domains/project/files.ts'
import { projectShellAvailable, shellAvailable } from '../sandbox/index.ts'
import { previewBudget } from '../observability/context-lab.ts'
import { ContextOverflow } from '../core/context.ts'
import { allToolNames } from '../core/tools.ts'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { studio } from './studio-api.ts'
import { InvalidSuite } from '../observability/evals.ts'
import { bounds, defaults, effectiveSettings, readSettings, saveSettings } from './settings.ts'
import { sessionView } from './sessions.ts'
import { NoRoute, routeFor } from '../llm/router.ts'
import { action, Conflict, dispatchDaily, interrupt, submit, undo, type Job } from '../infra/db.ts'
import { personalInput } from '../domains/personal/agent.ts'
import { calendar } from '../domains/personal/ical.ts'
import { exportCalendar, personalView, saveProfile } from '../domains/personal/calendar.ts'
import { baseFiles, baseSource, collect, readContext, readSnapshot, StorageUnavailable } from '../infra/objects.ts'
import type { Services } from '../worker/runner.ts'

const assets = new Map([['/','index.html'],['/topology','topology.html'],['/execution.html','execution.html']])
for (const file of ['runs.js','studio.js','memory.js','team.js','inspect.js','runtime.js','trace.js','personal.js','flow.js','data-view.js','context-view.js','workbench.js','guide.js','debugger.js','debug-data.js','debug-scene.js']) assets.set('/'+file,'scripts/'+file)
for (const file of ['studio.css','personal.css','flow.css','context-view.css','agent.css','debug.css']) assets.set('/'+file,'styles/'+file)
for (const file of ['three.module.js','three.core.js']) assets.set('/vendor/'+file,'../node_modules/three/build/'+file)
assets.set('/project-path.js','../src/domains/project/path.js')
const revision = z.int().min(0)
const task = z.strictObject({ task: z.string().trim().min(1).max(32000).refine(s=>s.isWellFormed() && !s.includes('\0')),
  mode:z.enum(['agent','exercise','personal']).optional(), files:projectFilesSchema.optional(), personal:personalInput.optional(),
  debug:z.enum(['normal','step','handoff','inspect']).optional(), runtimeRevision:revision.optional(), session:z.strictObject({id:z.uuid().toLowerCase(),revision}).optional(),
  permission:z.enum(['ask','read-only']).optional() })
const choice = z.strictObject({ id: z.string().max(100), allow: z.boolean() })
const note = z.strictObject({ note: z.string().max(1000), revision: z.int().min(0) })
class Invalid extends Error {}
function storageFailure(error:unknown) {
  if (error instanceof StorageUnavailable) return null
  throw error
}

async function body(req: IncomingMessage, limit=65536) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Invalid()
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) throw new Invalid()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

function follow({ db, bus }: Services, res: ServerResponse, job: Pick<Job,'id'|'status'|'epoch'|'steps'>, cursor: number) {
  const { id } = job
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' })
  res.write(': connected\nretry: 700\n\n')
  let busy = false
  async function flush() {
    if (busy || res.destroyed) return
    busy = true
    try {
      const { rows } = await db.query('SELECT seq,kind,detail,at FROM tiny_events WHERE run_id=$1 AND seq>$2 ORDER BY seq', [id, cursor])
      for (const row of rows) {
        cursor = row.seq
        if (!res.write('id: ' + cursor + '\ndata: ' + JSON.stringify(row) + '\n\n')) break
      }
    } catch { res.end() } finally { busy = false }
  }
  const off = bus.listen(run => { if (run === id) void flush() })
  let behindDelta = false
  let behindThinking = false
  let preferDelta = false
  function send(eventName:'delta'|'thinking', frame:{epoch:number,step:number,attempt:number,chunk:string}, replace=false) {
    if (res.destroyed || frame.epoch < job.epoch ||
        (frame.epoch === job.epoch && (job.status!=='running' || frame.step < job.steps))) return
    if (res.writableNeedDrain) {
      if (eventName === 'thinking') behindThinking = true
      else behindDelta = true
      return
    }
    const ok = res.write('event: '+eventName+'\ndata: '+JSON.stringify({...frame,replace})+'\n\n')
    if (!ok) preferDelta = eventName === 'thinking'
  }
  function flushChannel(eventName:'delta'|'thinking') {
    if (eventName === 'thinking') {
      behindThinking = false
      const thought = bus.previewThinking(id)
      if (thought) send('thinking',thought,true)
    } else {
      behindDelta = false
      const prefix = bus.preview(id)
      if (prefix) send('delta',prefix,true)
    }
  }
  function catchUp(wantThinking:boolean, wantDelta:boolean) {
    const order: ('delta'|'thinking')[] = preferDelta ? ['delta','thinking'] : ['thinking','delta']
    for (const ch of order) if (ch === 'thinking' ? wantThinking : wantDelta) flushChannel(ch)
  }
  const offDelta = bus.onDelta(id,(epoch,chunk,step,attempt,gap)=>{
    if (!gap && !behindDelta) send('delta',{epoch,chunk,step,attempt})
  })
  const offThinking = bus.onThinking(id,(epoch,chunk,step,attempt,gap)=>{
    if (!gap && !behindThinking) send('thinking',{epoch,chunk,step,attempt})
  })
  res.on('drain',()=>{ if (behindThinking || behindDelta) catchUp(behindThinking, behindDelta) })
  catchUp(true, true)
  const timer = setInterval(flush, 1500)
  const ping = setInterval(() => res.write(': alive\n\n'), 15000)
  res.once('close', () => { off(); offDelta(); offThinking(); clearInterval(timer); clearInterval(ping) })
  void flush()
}

export function control(services: Services, model: string) {
  const { db, bus, objects } = services
  const server = createServer(async (req, res) => {
    function json(status: number, data: unknown) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    try {
      const host = req.headers.host || ''
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ||
          (req.headers.origin && req.headers.origin !== 'http://' + host)) return json(403, { error: '仅限本机同源访问' })
      const path = new URL(req.url!, 'http://localhost').pathname
      const get = req.method === 'GET'
      const post = req.method === 'POST'
      if (get && assets.has(path)) {
        const name = assets.get(path)!
        const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html'
        const scripts = name === 'topology.html' || name === 'execution.html' ? "'unsafe-inline'" : "'self'"
        res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src " + scripts + "; connect-src 'self'; frame-ancestors 'none'" })
        return res.end(readFileSync(new URL('../../web/' + name, import.meta.url)))
      }
      if (get && path === '/guide') {
        const names = ['README','01-first-run','02-runtime','03-context','04-memory','05-tools','06-cloud']
        return json(200,names.map(name=>readFileSync(new URL('../../docs/beginner/'+name+'.md',import.meta.url),'utf8')))
      }
      if (get && path === '/health') {
        await db.query('SELECT 1')
        let agentReady = model !== 'offline'
        try {
          routeFor(model,true)
          if (agentReady && !model.startsWith('openai:') && !model.startsWith('route:')) {
            const url = ollamaEndpoint(process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434', '/api/show')
            const response = await modelFetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({model}),signal:AbortSignal.timeout(2500),redirect:'error'})
            agentReady = response.ok
            await response.body?.cancel()
          }
        } catch { agentReady = false }
        return json(200, { model, agentReady, personal:true, redis: bus.ready, database: services.backend ?? 'lab' })
      }
      if (get && path === '/runtime') {
        return json(200, { ...await readSettings(db), defaults, bounds, model, tools:allToolNames, shell:shellAvailable(), projectShell:projectShellAvailable() })
      }
      if (post && path === '/runtime/preview') return json(200,previewBudget(await body(req)))
      if (post && path === '/runtime') return json(200, await saveSettings(db, await body(req)))
      if (get && path === '/personal') return json(200,await personalView(db))
      if (post && path === '/personal/profile') return json(200,await saveProfile(db,await body(req)))
      if (get && path === '/personal/calendar.ics') {
        const events = await exportCalendar(db)
        if (!events.length) return json(404,{error:'本地日历暂无日程'})
        const data = calendar(events)
        res.writeHead(200,{'content-type':'text/calendar; charset=utf-8','cache-control':'no-store',
          'content-disposition':'attachment; filename="personal.ics"'})
        return res.end(data)
      }
      if (get && path === '/memory') {
        const { rows } = await db.query("SELECT note,revision FROM tiny_memory WHERE scope='project'")
        return json(200, rows[0] ?? { note: '', revision: 0 })
      }
      if (post && path === '/memory') {
        const input = note.parse(await body(req))
        const { rows } = await db.query(`INSERT INTO tiny_memory(scope,note,revision)
          SELECT 'project',$1,1 WHERE $2::int=0 OR EXISTS (SELECT 1 FROM tiny_memory WHERE scope='project' AND revision=$2)
          ON CONFLICT(scope) DO UPDATE SET note=$1,revision=tiny_memory.revision+1
          WHERE tiny_memory.revision=$2 RETURNING note,revision`, [input.note, input.revision])
        if (!rows.length) throw new Conflict('便签已更新，请重新读取')
        return json(200, rows[0])
      }
      if (get && path === '/runs') {
        const { rows } = await db.query(`SELECT id,LEFT(task,2000) AS task,status,epoch,steps,created_at,session_id,model,
          COALESCE(context->>'mode','exercise') AS mode,verification,published FROM tiny_runs ORDER BY created_at DESC LIMIT 100`)
        return json(200, rows)
      }
      if (post && path === '/runs') {
        const key = z.string().trim().min(1).max(100).parse(req.headers['idempotency-key'])
        if (key.startsWith('daily:')) throw new Invalid()
        const parsed = task.safeParse(await body(req,14*1024*1024))
        if (!parsed.success) return json(400,{error:parsed.error.issues[0]?.path[0]==='files'
          ? '文件名、类型、大小或路径不符合工作区要求，检查是否包含隐藏文件、凭据或冲突路径。' : '请检查任务内容及配置。'})
        const input = parsed.data
        const mode = input.mode ?? (model === 'offline' ? 'exercise' : 'agent')
        if ((mode === 'personal') !== !!input.personal) throw new Invalid()
        const chat = mode === 'agent' || input.personal?.kind === 'chat'
        if (chat && model === 'offline') return json(503,{error:'尚未接入生成模型，无法开始对话。'})
        const id = await submit(db, key, input.task, chat ? model : 'offline', input.session,
          input.permission, input.runtimeRevision, input.debug,{mode,files:input.files,personal:input.personal})
        bus.emit(id, 'submit')
        return json(201, { id })
      }
      if ((get || post) && /^\/(traces|library|batches)(\/|$)/.test(path)) {
        const data = await studio(db, path, model, post ? () => body(req) : undefined)
        return data ? json(200,data) : json(404,{error:'记录不存在'})
      }
      if (get && path === '/debug/sources') return json(200,debugSources())
      const debug = path.match(/^\/runs\/([^/]+)\/debug$/)
      if (debug && (get || post)) {
        const id = z.uuid().parse(debug[1]).toLowerCase()
        const data = post ? await debugCommand(db,id,await body(req)) :
          await debugView(services,id,new URL(req.url!, 'http://localhost').searchParams)
        return data ? json(200,data) : json(404,{error:'没有找到这次运行或调试帧'})
      }
      const inspection = path.match(/^\/runs\/([^/]+)\/inspect$/)
      if (get && inspection) {
        const id = z.uuid().parse(inspection[1]).toLowerCase()
        const params = new URL(req.url!, 'http://localhost').searchParams
        const kind = params.get('kind')
        if (kind === 'redis' || kind === 'guidance') {
          if (Array.from(params.keys()).some(key => params.getAll(key).length !== 1 ||
              (key !== 'kind' && !(kind==='redis' && key==='before')))) return json(400,{error:'无效的查看参数'})
          const {rows:[job]}=await db.query<Job & {inbox_key:string}>('SELECT * FROM tiny_runs WHERE id=$1',[id])
          if (!job) return json(404,{error:'未找到任务'})
          const result = kind==='redis' ? await bus.inspectLive(id,params.get('before') ?? undefined) :
            await inspectGuidance(services,job)
          return result ? json(200,result) : json(400,{error:'无效的查看参数'})
        }
        const result = await inspectRun(services,id,params)
        return result ? json(200,result) : json(404,{error:'未找到本次运行的对应数据'})
      }
      const detail = path.match(/^\/runs\/([^/]+)\/context\/(\d+)$/)
      if (get && detail) {
        const id = z.uuid().parse(detail[1])
        const step = z.coerce.number().int().positive().max(100000).parse(detail[2])
        const {rows:[row]} = await db.query(`SELECT context_report,context_key,context_payload,input_tokens,output_tokens,cached_tokens,reasoning_tokens
          FROM tiny_dispatches WHERE run_id=$1 AND step=$2`,[id,step])
        const payload = row && await readContext(objects,row)
        if (!payload) return json(404,{error:'此步没有可查看的上下文'})
        return json(200,{...payload,report:row.context_report,input:row.input_tokens,output:row.output_tokens,cached:row.cached_tokens,reasoning:row.reasoning_tokens})
      }
      const match = path.match(/^\/runs\/([^/]+)(?:\/(approve|cancel|events|pause|resume|step|undo|files|download|diff|flow))?$/)
      if (!match) return json(404, { error: '未知接口' })
      const id = z.uuid().parse(match[1])
      if (post && (match[2] === 'pause' || match[2] === 'resume' || match[2] === 'step' || match[2] === 'undo')) {
        const input = await body(req)
        let stopEpoch: number | undefined
        if (match[2] === 'undo') await undo(db,id,z.strictObject({revision}).parse(input).revision)
        else {
          const epoch = z.strictObject({epoch:revision}).parse(input).epoch
          await interrupt(db,id,match[2] === 'pause',epoch,match[2]==='step')
          if (match[2] === 'pause') stopEpoch = epoch
        }
        bus.emit(id, match[2], stopEpoch)
        return json(200, { id })
      }
      if (post && (match[2] === 'approve' || match[2] === 'cancel')) {
        const input = await body(req)
        const decision = match[2] === 'approve' ? choice.parse(input) : undefined
        let checkpoint: string | undefined
        if (decision?.allow) {
          const {rows:[row]} = await db.query("SELECT snapshot FROM tiny_runs WHERE id=$1 AND status='waiting' AND approval->>'id'=$2",[id,decision.id])
          if (!row?.snapshot) throw new Conflict('审批已变化，请刷新')
          checkpoint = row.snapshot
          const {run} = await readSnapshot(objects,row.snapshot)
          if (run.id !== id || run.pending?.id !== decision.id) throw new Conflict('审批与检查点不匹配')
        }
        const epoch = await action(db,id,decision ? {...decision,snapshot:checkpoint} : undefined)
        bus.emit(id, match[2], match[2] === 'cancel' ? epoch : undefined)
        return json(200, { id })
      }
      if (!get) throw new Invalid()
      if (match[2] === 'flow') {
        const result = await flowView(services,id)
        return result ? json(200,result) : json(404,{error:'未找到任务'})
      }
      const job = (await db.query<Job>('SELECT * FROM tiny_runs WHERE id=$1', [id])).rows[0]
      if (!job) return json(404, { error: '未找到任务' })
      if (match[2] === 'events') {
        const cursor = z.coerce.number().int().min(0).max(2147483647).parse(req.headers['last-event-id'] ?? 0)
        return follow(services, res, {id,status:job.status,epoch:job.epoch,steps:job.steps}, cursor)
      }
      const mode = job.context.mode ?? 'exercise'
      if (match[2] === 'files' || match[2] === 'download' || match[2] === 'diff') {
        if (mode !== 'agent') return json(404,{error:'此任务没有项目工作区'})
        const head = new URL(req.url!,'http://localhost').searchParams.has('head') && job.session_id
        const currentFiles = head ? await baseFiles(objects,(await sessionView(db,head,false)).base)
          : job.snapshot ? projectFilesSchema.parse((await readSnapshot(objects,job.snapshot)).files)
          : await baseFiles(objects,job.context.base)
        if (match[2] === 'files') return json(200,currentFiles)
        if (match[2] === 'diff') {
          const initial = await baseFiles(objects,job.context.base)
          return json(200,{diff:unifiedDiff(initial,currentFiles)})
        }
        const archive = projectDownload(currentFiles)
        res.writeHead(200,{'content-type':'application/gzip','cache-control':'no-store',
          'content-disposition':'attachment; filename="tiny-'+id.slice(0,8)+'.tar.gz"'})
        return res.end(archive)
      }
      if (match[2]) throw new Invalid()
      const snapshot = job.snapshot ? await readSnapshot(objects,job.snapshot).catch(storageFailure) : null
      const source = mode !== 'exercise' && !job.snapshot ? '' : job.snapshot ? snapshot?.source ?? null : await baseSource(objects,job.context.base).catch(storageFailure)
      const turns = snapshot?.run.turns ?? []
      const pending = snapshot?.run.pending
      const attempts = (await db.query(`SELECT worker,epoch,outcome,sandbox_id,sandbox_bound_at,sandbox_closed_at
        FROM tiny_attempts WHERE run_id=$1 ORDER BY epoch`,[id])).rows
      const current = job.session_id && await sessionView(db,job.session_id)
      const session = current && { id:current.id, revision:current.revision, head:current.head, active:current.active,
        history:current.base.history, source:mode !== 'exercise' ? '' : current.head === id ? source : await baseSource(objects,current.base).catch(storageFailure) }
      const events = (await db.query('SELECT seq,kind,detail,at FROM tiny_events WHERE run_id=$1 ORDER BY seq', [id])).rows
      const usage = (await db.query('SELECT step,input_tokens,output_tokens,cached_tokens,reasoning_tokens,outcome,routes,context_report FROM tiny_dispatches WHERE run_id=$1 ORDER BY step', [id])).rows
      const runtime = effectiveSettings(job.context)
      const booking = mode === 'personal' && (await db.query(
        'SELECT id,title,starts_at AS start,ends_at AS "end" FROM tiny_personal_calendar WHERE run_id=$1',[id])).rows[0]
      const { status, epoch, task: prompt, steps, answer, approval, verification, published } = job
      const reasoning = snapshot?.run.end?.reasoning
      const finalVerification = verification ?? snapshot?.run.verification ?? null
      const budget = snapshot?.run.budget ?? null
      json(200, { id, mode, personal:job.context.personal, booking:booking || undefined, task: prompt, model: job.model, status, epoch, steps, answer,
        verification: finalVerification, published: Boolean(published), budget,
        ...(reasoning ? { reasoning } : {}), source, approval, events, usage,
        session, runtime, turns, pending, attempts, debug:job.context.debug, singleStep:job.single_step,
        sourceUnavailable:source===null, permission:runtime.permission })
    } catch (error) {
      if (error instanceof ContextOverflow) return json(422,{error:'系统提示与工具声明已超过输入上限，请增大窗口或精简固定输入。'})
      if (error instanceof StorageUnavailable) return json(503,{error:'检查点暂不可读，请恢复对象存储后再批准'})
      if (error instanceof NoRoute) return json(503,{error:'本机模型路由未配置、格式无效或缺少所需能力'})
      if (error instanceof InvalidSuite) return json(400,{error:error.message})
      if (error instanceof Conflict) return json(409, { error: error.message })
      if (error instanceof SyntaxError || error instanceof Invalid || error instanceof z.ZodError) return json(400, { error: '请求格式错误' })
      json(503, { error: '服务暂不可用，请稍后重试' })
    }
  })
  const gc = setInterval(() => void collect(db, objects).catch(() => console.error('GC failed')), 60000).unref()
  const check = () => void dispatchDaily(db).then(id=>{ if (id) bus.emit(id,'submit') })
    .catch(()=>console.error('Daily agenda check unavailable'))
  server.once('listening',check)
  const timer = setInterval(check,15000).unref()
  server.on('close', () => { clearInterval(gc); clearInterval(timer) })
  return server
}
