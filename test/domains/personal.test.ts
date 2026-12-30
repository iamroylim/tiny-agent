import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { control } from '../../src/control/server.ts'
import { claim, dispatchDaily, migrate } from '../../src/infra/db.ts'
import { lab } from '../../src/infra/bootstrap.ts'
import { saveProfile } from '../../src/domains/personal/calendar.ts'
import { processJob } from '../../src/worker/runner.ts'
import { localTime } from '../../src/domains/personal/agent.ts'

const dir = await mkdtemp(join(tmpdir(),'ta-personal-'))
let s:Awaited<ReturnType<typeof lab>>, server:Server, origin:string
const original = process.env.OPENAI_BASE_URL
const replies:unknown[] = []
const requests:{messages:{role:string,content:string}[],tools:{function:{name:string}}[]}[] = []
const provider = createServer(async (req,res)=>{
  const data=[]
  for await (const chunk of req) data.push(chunk)
  requests.push(JSON.parse(Buffer.concat(data).toString()))
  res.end(JSON.stringify({choices:[{message:replies.shift()}]}))
})
async function listen(app:Server) {
  app.listen(0,'127.0.0.1')
  await once(app,'listening')
  const address=app.address()
  assert.ok(address && typeof address!=='string')
  return 'http://127.0.0.1:'+address.port
}
before(async()=>{
  process.env.OPENAI_BASE_URL=await listen(provider)
  s=await lab(dir)
  await migrate(s.db)
  server=control(s,'openai:stub')
  origin=await listen(server)
})
after(async()=>{
  if (original === undefined) delete process.env.OPENAI_BASE_URL
  else process.env.OPENAI_BASE_URL=original
  for (const app of [server,provider]) {app?.close(); app?.closeAllConnections()}
  await s?.close()
  await rm(dir,{recursive:true,force:true})
})
async function api(path:string,input?:object,status=200,key:string=randomUUID()) {
  const response=await fetch(origin+path,input && {method:'POST',headers:{
    'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(input)})
  const data=await response.json()
  assert.equal(response.status,status,data.error)
  return data
}
const session=()=>({id:randomUUID(),revision:0})
const lesson=(days=2)=>({mode:'personal',task:'收到教练来信',session:session(),
  personal:{kind:'lesson',start:localTime(Date.now()+days*86400_000)}})
async function run(id:string,status='done') {
  const job=await claim(s.db,'personal-worker',60000)
  assert.ok(job)
  assert.equal(job.id,id)
  const result=processJob(s,job)
  if (['waiting','paused'].includes(status)) await assert.rejects(result,{name:'Error'})
  else await result
  const state=await api('/runs/'+id)
  assert.equal(state.status,status)
  return state
}
const approve=(id:string,call:string,allow=true,status=200)=>api('/runs/'+id+'/approve',{id:call,allow},status)

test('个人模式沿用调用预算、单步、审批和轨迹，冻结偏好，不读取项目提示或便签',async()=>{
  await api('/memory',{revision:0,note:'仅供代码项目使用'})
  const input={...lesson(),debug:'step'},key=randomUUID()
  const {id}=await api('/runs',input,201,key)
  assert.equal((await api('/runs',input,201,key)).id,id)
  await api('/runs',{...input,personal:{kind:'agenda'}},409,key)
  const profile=await api('/personal/profile',{revision:0,travelMinutes:50,daily:null})
  assert.equal(profile.revision,1)
  await api('/personal/profile',{revision:0,travelMinutes:75,daily:null},409)
  const paused=await run(id,'paused')
  assert.equal(paused.turns[0].call.name,'agenda')
  assert.equal(paused.personal.travelMinutes,30)
  assert.equal(paused.source,'')
  assert.equal(paused.model,'offline')
  const context=await api('/runs/'+id+'/context/1')
  assert.deepEqual(context.tools.map((t:{function:{name:string}})=>t.function.name),['agenda','book'])
  assert.doesNotMatch(JSON.stringify(context.messages),/sum\.js|仅供代码项目使用|先复现|small coding tasks/)
  assert.equal(context.report.window,128000)
  await api('/runs/'+id+'/resume',{epoch:paused.epoch})
  const waiting=await run(id,'waiting')
  assert.equal(waiting.approval.tool,'book')
  assert.match(waiting.approval.after,/30 分钟/)
  assert.equal((await api('/personal')).calendar.length,0)
  await approve(id,'old',true,409)
  await approve(id,waiting.approval.id)
  await approve(id,waiting.approval.id,true,409)
  const done=await run(id)
  assert.equal(done.epoch,3)
  assert.equal(done.session.head,id)
  assert.match(done.answer,/已写入/)
  assert.ok(done.attempts.every((a:{sandbox_id:unknown})=>a.sandbox_id===null))
  const state=await api('/personal')
  assert.equal(state.calendar.length,1)
  assert.equal(Date.parse(state.calendar[0].start),Date.parse(input.personal.start)-1800_000)
  const flow=await api('/runs/'+id+'/flow')
  assert.equal(flow.run.mode,'personal')
  assert.equal(flow.storage.fileCount,0)
  const trace=await api('/traces/'+id)
  assert.ok(trace.spans.some((s:{name:string})=>s.name==='book'))
  assert.match(await (await fetch(origin+'/personal/calendar.ics')).text(),/BEGIN:VEVENT[\s\S]*网球课/)
  await api('/runs/'+id+'/undo',{revision:1},409)
  await api('/runs',{mode:'agent',task:'跨模式',session:{...input.session,revision:1}},409)
  await api('/runs/'+id+'/files',undefined,404)
})

test('两个会话均已提议相同时段，批准第二项时重新验冲突',async()=>{
  const first=lesson(3)
  const a=await api('/runs',first,201)
  const b=await api('/runs',{...first,session:session()},201)
  const pendingA=await run(a.id,'waiting'), pendingB=await run(b.id,'waiting')
  await approve(a.id,pendingA.approval.id)
  await approve(b.id,pendingB.approval.id)
  assert.match((await run(a.id)).answer,/已写入/)
  assert.match((await run(b.id)).answer,/冲突/)
  assert.equal((await api('/personal')).calendar.length,2)
})

test('日历写入后对象存储故障，新 Worker 重放相同调用只拿回一条回执',async()=>{
  const {id}=await api('/runs',lesson(4),201)
  const pending=await run(id,'waiting')
  await approve(id,pending.approval.id)
  const job=await claim(s.db,'old',60000)
  assert.ok(job)
  const unavailable={...s.objects, async put(){throw new Error('offline')}}
  await assert.rejects(processJob({...s,objects:unavailable},job),/unavailable/)
  const list=async()=> (await s.db.query('SELECT * FROM tiny_personal_calendar WHERE run_id=$1',[id])).rows
  const first=await list()
  assert.equal(first.length,1)
  assert.equal(first[0].id,pending.approval.id)
  await s.db.query('UPDATE tiny_runs SET lease_until=now() WHERE id=$1',[id])
  const done=await run(id)
  assert.equal(done.epoch,3)
  assert.match(done.answer,/已写入/)
  assert.deepEqual(await list(),first)
})

test('拒绝、只读、静默和非法输入均不写日历',async()=>{
  const before=(await api('/personal')).calendar.length
  const {id}=await api('/runs',lesson(5),201)
  const waiting=await run(id,'waiting')
  await approve(id,waiting.approval.id,false)
  assert.match((await run(id)).answer,/拒绝/)
  const ro=await api('/runs',{...lesson(5),permission:'read-only'},201)
  assert.deepEqual((await run(ro.id)).runtime.enabledTools,['agenda'])
  const noise=await api('/runs',{...lesson(),personal:{kind:'noise'}},201)
  const quiet=await run(noise.id)
  assert.equal(quiet.answer,'NO_REPLY')
  assert.equal(quiet.turns.length,0)
  await api('/runs',{...lesson(),files:{}},409)
  await api('/runs',{...lesson(),mode:'exercise'},400)
  await api('/runs',{...lesson(),personal:{kind:'daily'}},400)
  await api('/runs',{...lesson(),personal:{kind:'lesson',start:'2020-01-01T10:00:00Z'}},409)
  assert.equal((await api('/personal')).calendar.length,before)
})

test('个人会话续聊使用共享网关与历史，模型擅自要求读项目文件会被拒绝',async()=>{
  const input={...lesson(),personal:{kind:'agenda'}}
  const {id}=await api('/runs',input,201)
  const agenda=await run(id)
  assert.match(agenda.answer,/网球课/)
  assert.deepEqual(agenda.runtime.enabledTools,['agenda'])
  replies.push({tool_calls:[{id:'external',type:'function',function:{name:'read_file',arguments:'{"path":"a.js"}'}}]},
    {content:'无权读取文件'})
  const followup=await api('/runs',{mode:'personal',personal:{kind:'chat'},task:'还有什么？',
    session:{...input.session,revision:1}},201)
  const chat=await run(followup.id)
  assert.equal(chat.turns[0].result.status,'denied')
  assert.deepEqual(requests[0].tools.map(t=>t.function.name),['agenda','book'])
  assert.ok(requests[0].messages.some(m=>m.role==='assistant' && m.content===agenda.answer))
  assert.doesNotMatch(JSON.stringify(requests[0].messages),/仅供代码项目使用|sum\.js/)
})

test('每日任务按上海时间调度，宕机合并补跑且并发触发只入队一次',async()=>{
  const now=Date.parse('2090-01-01T08:00:00+08:00')
  const {profile}=await api('/personal')
  const next=await saveProfile(s.db,{...profile,daily:'09:00'},now)
  assert.equal(await dispatchDaily(s.db,now),undefined)
  const later=now+4*86400_000+3600_000
  const ids=await Promise.all([dispatchDaily(s.db,later),dispatchDaily(s.db,later)])
  const unique=new Set(ids.filter(Boolean))
  assert.equal(unique.size,1)
  assert.equal(await dispatchDaily(s.db,later),undefined)
  const daily=await run([...unique][0]!)
  assert.equal(daily.answer,'NO_REPLY')
  assert.equal(daily.permission,'read-only')
  await saveProfile(s.db,{...next,daily:null},later)
  assert.equal(await dispatchDaily(s.db,later+86400_000),undefined)
})

test('模型把查询说成写入时，以实际查询和数据库记录为准',async()=>{
  const {id}=await api('/runs',{mode:'personal',task:'查一下有空时安排读书会',personal:{kind:'chat'},session:session()},201)
  const range={start:'2098-02-03T14:00+08:00',end:'2098-02-03T15:00+08:00'}
  replies.push({tool_calls:[{id:'r',type:'function',function:{name:'agenda',arguments:JSON.stringify(range)}}]},
    {content:'已经为你添加了读书会'})
  const result=await run(id)
  assert.equal(result.booking,undefined)
  assert.match(result.answer,/仅查询，未写入/)
  assert.doesNotMatch(result.answer,/已经为你添加/)
  assert.equal(result.turns[0].result.status,'ok')
})

test('模型直接提议 book 也要查冲突和审批，获批后无需模型编写回执',async()=>{
  const base={mode:'personal',task:'请安排线上读书会',personal:{kind:'chat'}}
  const input={title:'线上读书会',start:'2098-02-03T14:00+08:00',end:'2098-02-03T15:00+08:00'}
  const proposal={tool_calls:[{id:'b',type:'function',function:{name:'book',arguments:JSON.stringify(input)}}]}
  const {id}=await api('/runs',{...base,session:session()},201)
  const before=requests.length
  replies.push(proposal)
  const pending=await run(id,'waiting')
  assert.equal(pending.booking,undefined)
  await approve(id,pending.approval.id)
  const done=await run(id)
  assert.equal(done.booking.id,pending.approval.id)
  assert.equal(done.answer,done.turns[0].result.text)
  assert.equal(requests.length,before+1)
  const other=await api('/runs',{...base,session:session()},201)
  replies.push(proposal)
  const conflict=await run(other.id)
  assert.match(conflict.answer,/冲突/)
  assert.equal(conflict.booking,undefined)
})

test('模型零工具直接编造已写入日历时，必须拦截并标记未验证、不发布虚假回复', async () => {
  const before = (await api('/personal')).calendar.length
  const sess = session()
  const { id } = await api('/runs', {
    mode: 'personal', task: '帮我添加明天上午十点开会', personal: { kind: 'chat' }, session: sess,
  }, 201)
  // Covers English confirmation followed by a follow-up question and Chinese "我把...添加到日历了。".
  replies.push(
    { content: "You're booked for tomorrow. Would you like a reminder?" },
    { content: '我把会议添加到日历了。' },
  )
  const result = await run(id)
  assert.equal(result.booking, undefined)
  assert.equal(result.verification.status, 'failed')
  assert.equal(result.published, false)
  assert.equal(result.session.head, null)
  assert.match(result.answer, /未检测到已批准的日历写入回执/)
  assert.doesNotMatch(result.answer, /已写入本地日历|添加到日历了|You're booked/)
  assert.equal((await api('/personal')).calendar.length, before)

  // Legitimate Chinese clarification questions must pass through without triggering receipt repair/rejection.
  for (const clarification of ['你想把会议安排在几点？', '要我把这次会议添加到日历吗？']) {
    const qSess = session()
    const { id: qId } = await api('/runs', {
      mode: 'personal', task: '帮我安排会议', personal: { kind: 'chat' }, session: qSess,
    }, 201)
    replies.push({ content: clarification })
    const qRes = await run(qId)
    assert.equal(qRes.answer, clarification)
    assert.equal(qRes.verification.status, 'not_required')
    assert.equal(qRes.published, true)
  }
})
