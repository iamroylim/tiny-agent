export const names = {
  control:'Control', worker:'Worker · Runtime', memory:'指令 · 记忆 · Skills', context:'上下文编译',
  model:'模型网关', llm:'LLM · 模型端点', guard:'循环保护', tools:'工具与权限', sandbox:'沙箱 · envd',
  pg:'PG', redis:'Redis', objects:'对象存储',
}
export const states={queued:'排队中',running:'运行中',paused:'已打断',waiting:'待审批',done:'已完成',failed:'失败',cancelled:'已取消'}

// Resolve against the installed source. Old recordings do not contain historical source files.
export const phases={
  queued:['接收任务','control','cloud/db',"await event(tx, rows[0].id, 'queued'"],
  claim:['领取租约','worker','cloud/db',"await event(tx, job.id, 'claim'"],
  reserve:['预留决策步数','worker','runtime',"observe?.('reserve'"],
  recover:['从检查点接管调用','worker','runtime',"observe?.('recover'"],
  context:['组装消息与工具','context','context','return {messages:messages(ctx,protocol,reasoningReplay)'],
  request:['发起模型请求','model','model','const res = await request('],
  response:['接收模型响应','llm','model',"await emit({ kind: 'response'"],
  compare:['比较工具签名','guard','runtime','if (blocked)'],
  pending:['保存待执行调用','worker','runtime',"observe?.('pending'"],
  permission:['检查工具权限','tools','cloud/worker','if (!enabled)'],
  sandbox:['沙箱返回回执','sandbox','cloud/worker','const out = await env.execute('],
  result:['接收工具结果','tools','runtime',"observe?.('result'"],
  saved:['提交工具结果','worker','runtime',"observe?.('saved'"],
  stop:['结束运行循环','worker','runtime',"observe?.('stop'"],
  waiting:['等待人工审批','tools','cloud/worker',"await release(db,job,'waiting'"],
  approval:['记录审批决定','control','cloud/db',"choice ? 'approval'"],
  paused:['打断任务','control','cloud/db',"pause?'paused':'resumed'"],
  resumed:['重新入队','control','cloud/db',"pause?'paused':'resumed'"],
  handoff:['让出租约','worker','cloud/worker',"await event(tx,id,'handoff'"],
  cancelled:['取消任务','control','cloud/db',"choice ? 'approval'"],
  undone:['撤销本轮发布','control','cloud/db',"await event(tx,id,'undone'"],
  done:['发布完成','pg','cloud/db','await event(tx, job.id, status'],
  failed:['记录失败','pg','cloud/db','await event(tx, job.id, status'],
}
export const breakable=['reserve','recover','compare','pending','result','saved','stop']
export const title=phase=>phases[phase]?.[0]??phase
const references={
  'run.steps':'run.steps++','run.turns.length':'run.turns.push','run.pending':'run.pending = {',
  'run.pending.id':'run.pending = {','run.end.reason':'run.end = {','limits.maxSteps':'if (run.steps >=',
  'limits.stallLimit':'if (progress(','limits.repeatLimit':'const prior =',prior:'const prior =',
  last:'const last =','last.length':'const blocked =',matches:'const matches =',candidate:'const candidate =',
  blocked:'if (blocked)',连续相同提议:'const matches =',count:'count = seen.has',distinct:'distinct:seen.size',
  next:'next = await decide','next.name':'function signature','next.args':'function signature',
  result:'run.turns.push',call:'await execute(run.pending.call)',
}
export const origin=(sources,phase,variable)=>{
  const [,,file,anchor]=variable && Object.hasOwn(references,variable)
    ? [null,null,'runtime',references[variable]] : phases[phase]??[]
  const lines=sources[file]?.split('\n')??[]
  return {file,lines,line:lines.findIndex(line=>line.includes(anchor))}
}
const reasons={repeat:'相同工具与参数连续出现，已在执行前拦截。',stalled:'连续多次没有新证据，已停止。',budget:'用完决策步数，停止请求模型。',done:'已把回答写入检查点，等待最终提交。'}
export function describe(frame,run) {
  if (frame.legacy) return frame.detail
  const s=frame.payload.state??{}
  switch(frame.phase) {
    case 'queued': return 'Control 已将消息与本轮配置写入数据库，等待 Worker 领取。'
    case 'claim': return '本次领取的编号是 epoch '+frame.epoch+'。旧 Worker 失去这次运行的写入权。'
    case 'reserve': return '先记录决策步数，再决定下一步。此时还没有增加已完成的工具次数。'
    case 'context': return '组装了 '+s.messageCount+' 条消息。估算输入从 '+s.report?.before+' 到 '+s.report?.after+' Token。'+(run.model==='offline'?'离线练习不会发送给 LLM。':'')
    case 'request': return '网关选择了 '+s.packet?.provider+'，这是本步第 '+s.attempt+' 次尝试。点击连线查看实际请求体。'
    case 'response': return '模型响应的可见字段按协议取样。省略 '+s.packet?.omitted+' 帧，不包含模型的内部思考。'
    case 'compare': return s.blocked?'最近 '+s.prior+' 次调用都与本次相同。即将终止循环，本次不会进入沙箱。':'检查最近 '+s.prior+' 次调用。历史长度不足或存在不同签名，本次通过重复检查。'
    case 'pending': return '调用 ID、工具和参数已写入检查点。恢复时沿用该 ID，仍要检查权限。'
    case 'permission': return !s.enabled?'配置禁用了该工具。':s.ask?'此工具需要授权，只有当前调用与审批记录匹配才能执行。':'该工具已启用，无需本次人工审批。'
    case 'sandbox': return 'envd 已返回结果。Worker 接下来校验工作区变更。'
    case 'result': return '工具已返回，结果还未写入 run.turns。此时查看 pending 可以找到对应调用。'
    case 'saved': return '结果已追加到 run.turns，pending 已清空。下一步会检查是否有新证据。'
    case 'recover': return '从已保存的 pending 恢复，沿用调用 ID，不重复扣除决策步数。'
    case 'waiting': return 'Worker 已释放租约。去对话页检查修改并批准或拒绝本次调用。'
    case 'stop': return reasons[s.end?.reason]??'已保存本轮结束原因。'
    case 'done': case 'failed': return '最终状态已写入数据库。可回到上一帧查看结束原因，或打开运行透视核对记录。'
    default: return '本次状态变更已记入数据库。'
  }
}

export function pathsFor(frame,run) {
  if(frame.legacy) return []
  const {phase,epoch,step,status,snapshot,payload}=frame
  const {packet,attempt,pending,report,messages,tools,next,last,prior,matches,blocked,call,result,input,output,sandboxId,end,turns,enabled,ask,decision,permission,explicitSkill}=payload.state??{}
  const record={run_id:run.id,epoch,steps:step,status,snapshot}
  const edge=(a,b,short,data)=>({a,b,short,data})
  const checkpoint=[
    edge('worker','objects','保存快照',{key:snapshot,step,turns,pending,end}),
    edge('worker','pg','更新指针',record),
  ]
  switch(phase) {
    case 'queued':return [edge('control','pg','INSERT',{...record,session_id:run.sessionId,task:run.task,model:run.model})]
    case 'claim':return [edge('pg','worker','epoch '+epoch,record)]
    case 'recover':return [edge('objects','worker','恢复调用',{snapshot,pending})]
    case 'pending':return [edge('guard','worker','通过检查',{pending}),...checkpoint]
    case 'stop':return end?.reason==='repeat'?[edge('guard','worker','拒绝重复调用',end),...checkpoint]:checkpoint
    case 'reserve':case 'saved':return checkpoint
    case 'context':return [
      edge('worker','context','编译输入',report),
      ...(report?.projectReferencesKept || report?.sourcesKept ? [edge('memory','context','参考资料',{project:report.projectReferencesKept,sources:report.sourcesKept})]:[]),
      edge('context',run.model==='offline'?'worker':'model',payload.state.messageCount+' 条消息',{messages,tools}),
    ]
    case 'request':return [edge('model','llm','请求 #'+attempt,packet)]
    case 'response':return [edge('llm','model',packet.http?'HTTP '+packet.http:'传输异常',packet)]
    case 'compare':return [edge(explicitSkill||run.model==='offline'?'worker':'model','guard',next?.name??'提议',{next,last,prior,matches,blocked})]
    case 'permission':return [edge('worker','tools',call?.name??'工具',{call,enabled,ask,decision,permission})]
    case 'sandbox':return [edge('tools','sandbox',input?.call?.name??'执行',{sandboxId,...input}),edge('sandbox','tools','回执',{sandboxId,...output})]
    case 'result':return [edge('tools','worker',result?.status??'回执',{call,result})]
    default:return [edge(['waiting','done','failed','handoff'].includes(phase)?'worker':'control','pg',phase,{...record,...payload})]
  }
}

// Only named values from the captured frame can be watched. Never evaluate user expressions.
export function repeated(matches) {
  if(!Array.isArray(matches)) return
  return matches.length - matches.lastIndexOf(false)
}

export function variables(frame,settings) {
  const s=frame.payload?.state
  return {
    'run.steps':frame.step,'run.turns.length':s?.turns,'run.pending':s?.pending,
    'run.pending.id':s?.pending?.id,'run.end.reason':s?.end?.reason,
    'limits.maxSteps':settings.maxSteps,'limits.repeatLimit':settings.repeatLimit,'limits.stallLimit':settings.stallLimit,
    prior:s?.prior,'last.length':s?.last?.length,last:s?.last,next:s?.next,'next.name':s?.next?.name,
    'next.args':s?.next?.args,candidate:s?.candidate,matches:s?.matches,blocked:s?.blocked,连续相同提议:repeated(s?.matches),
    count:s?.count,distinct:s?.distinct,call:s?.call,result:s?.result,enabled:s?.enabled,
    ask:s?.ask,decision:s?.decision,attempt:s?.attempt,'packet.model':s?.packet?.model,
    'packet.http':s?.packet?.http,'report.after':s?.report?.after,'report.before':s?.report?.before,
    'job.epoch':frame.epoch,'job.status':frame.status,
  }
}
