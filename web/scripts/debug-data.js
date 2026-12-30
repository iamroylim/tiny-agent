export const names = {
  api: 'API Server', worker: 'Worker · Runtime', memory: '指令 · 记忆 · Skills', context: '上下文编译',
  model: '模型网关', llm: 'LLM · 模型端点', guard: '循环保护', tools: '工具与权限', sandbox: '沙箱 · 工具进程',
  pg: 'PG', redis: 'Redis', objects: '对象存储',
}
export const states = { queued: '排队中', running: '运行中', paused: '已打断', waiting: '待审批', done: '已完成', failed: '失败', cancelled: '已取消' }

// Resolve against the installed source. Old recordings do not contain historical source files.
export const phases = {
  queued: ['接收任务', 'api', 'db', "await appendRunEvent(tx, rows[0].id, 'queued'"],
  claim: ['领取租约', 'worker', 'db', "await appendRunEvent(tx, run.id, 'claim'"],
  'before-model': ['预留决策步数', 'worker', 'runtime', "captureDebugFrame?.('before-model')"],
  'recover-pending-tool': ['从检查点接管调用', 'worker', 'runtime', "captureDebugFrame?.('recover-pending-tool')"],
  context: ['组装消息与工具', 'context', 'context', 'return { messages: toMessages(ctx, protocol, reasoningReplay)'],
  request: ['发起模型请求', 'model', 'model', "await emit({ kind: 'request'"],
  response: ['接收模型响应', 'llm', 'model', "kind: 'response', provider, model, http"],
  'check-repeat-call': ['比较工具签名', 'guard', 'runtime', "captureDebugFrame?.('check-repeat-call'"],
  'pending-tool-saved': ['保存待执行调用', 'worker', 'runtime', "captureDebugFrame?.('pending-tool-saved')"],
  permission: ['检查工具权限', 'tools', 'worker', 'if (!enabled)'],
  sandbox: ['沙箱返回回执', 'sandbox', 'worker', 'const out = await sandbox.execute(input)'],
  'tool-result-received': ['接收工具结果', 'tools', 'runtime', "captureDebugFrame?.('tool-result-received'"],
  'tool-result-saved': ['提交工具结果', 'worker', 'runtime', "captureDebugFrame?.('tool-result-saved')"],
  'loop-ended': ['结束运行循环', 'worker', 'runtime', "captureDebugFrame?.('loop-ended')"],
  waiting: ['等待人工审批', 'tools', 'worker', 'await pauseForApproval(db, run, approvalRequest)'],
  approval: ['记录审批决定', 'api', 'db', "await appendRunEvent(tx, id, 'approval'"],
  paused: ['打断任务', 'api', 'db', "await appendRunEvent(tx, id, 'paused'"],
  resumed: ['重新入队', 'api', 'db', "await appendRunEvent(tx, id, 'resumed'"],
  requeued: ['释放租约并重新入队', 'worker', 'db', "await appendRunEvent(tx, run.id, 'requeued'"],
  handoff: ['让出租约', 'worker', 'worker', "await appendRunEvent(tx, id, 'handoff'"],
  cancelled: ['取消任务', 'api', 'db', "await appendRunEvent(tx, id, 'cancelled'"],
  undone: ['撤销本轮发布', 'api', 'db', "await appendRunEvent(tx, runId, 'undone'"],
  done: ['发布完成', 'pg', 'db', 'await appendRunEvent(tx, run.id, status,'],
  failed: ['记录失败', 'pg', 'db', 'await appendRunEvent(tx, run.id, status,'],
}
export const breakable = [
  'before-model', 'recover-pending-tool', 'check-repeat-call', 'pending-tool-saved',
  'tool-result-received', 'tool-result-saved', 'loop-ended',
]
export const title = phase => phases[phase]?.[0] ?? phase
const references = {
  'loopState.stepsUsed': 'loopState.stepsUsed++',
  'loopState.toolHistory.length': 'loopState.toolHistory.push',
  'loopState.pendingToolCall': 'loopState.pendingToolCall = {',
  'loopState.pendingToolCall.id': 'loopState.pendingToolCall = {',
  'loopState.stopResult.reason': 'loopState.stopResult = {',
  'limits.maxSteps': 'if (loopState.stepsUsed >= limits.maxSteps)',
  'limits.stallLimit': 'if (detectStall(loopState.toolHistory).repeatedResults >= limits.stallLimit)',
  'limits.repeatLimit': 'const prior = limits.repeatLimit - 1',
  prior: 'const prior = limits.repeatLimit - 1',
  recent: 'const recent = loopState.toolHistory.slice(-prior)',
  'recent.length': 'const blocked = recent.length === prior',
  matches: 'const matches = recent.map',
  candidate: 'const candidate = toolCallSignature(call)',
  blocked: 'if (blocked)',
  连续相同提议: 'const matches = recent.map',
  repeatedResults: 'repeatedResults = seen.has(evidence)',
  distinctResults: 'return { repeatedResults, distinctResults: seen.size }',
  next: 'modelOutput = await askModel({',
  'next.name': 'function toolCallSignature(',
  'next.args': 'function toolCallSignature(',
  result: 'loopState.toolHistory.push',
  call: 'const toolResult = await executeTool(call)',
}
export const origin = (sources, phase, variable) => {
  const [, , file, anchor] = variable && Object.hasOwn(references, variable)
    ? [null, null, 'runtime', references[variable]] : phases[phase] ?? []
  const lines = sources[file]?.split('\n') ?? []
  return { file, lines, line: lines.findIndex(line => line.includes(anchor)) }
}
const reasons = {
  repeat: '相同工具与参数连续出现，已在执行前拦截。',
  stalled: '连续多次没有新证据，已停止。',
  budget: '用完决策步数，停止请求模型。',
  done: '已把回答写入检查点，等待最终提交。',
}
export function describe(frame, run) {
  if (frame.legacy) return frame.detail
  const s = frame.payload.state ?? {}
  switch (frame.phase) {
    case 'queued': return 'API Server 已将消息与本轮配置写入数据库，等待 Worker 领取。'
    case 'claim': return '本次领取的租约版本是 lease v' + frame.lease_version + '。旧 Worker 失去这次运行的写入权。'
    case 'before-model': return '先记录决策步数，再决定下一步。此时还没有增加已完成的工具次数。'
    case 'context': return '组装了 ' + s.messageCount + ' 条消息。估算输入从 ' + s.report?.before + ' 到 ' + s.report?.after + ' Token。' + (run.model === 'mock' ? '离线练习不会发送给 LLM。' : '')
    case 'request': return '网关选择了 ' + s.packet?.provider + '，这是本步第 ' + s.routeTry + ' 次路由尝试。点击连线查看实际请求体。'
    case 'response': return '模型响应的可见字段按协议取样。省略 ' + s.packet?.omitted + ' 帧，不包含模型的内部思考。'
    case 'check-repeat-call': return s.blocked ? '最近 ' + s.prior + ' 次调用都与本次相同。即将终止循环，本次不会进入沙箱。' : '检查最近 ' + s.prior + ' 次调用。历史长度不足或存在不同签名，本次通过重复检查。'
    case 'pending-tool-saved': return '调用 ID、工具和参数已写入检查点。恢复时沿用该 ID，仍要检查权限。'
    case 'permission': return !s.enabled ? '配置禁用了该工具。' : s.ask ? '此工具需要授权，只有当前调用与审批记录匹配才能执行。' : '该工具已启用，无需本次人工审批。'
    case 'sandbox': return '沙箱工具进程已返回结果。Worker 接下来校验工作区变更。'
    case 'tool-result-received': return '工具已返回，结果还未写入 loopState.toolHistory。此时查看 pendingToolCall 可以找到对应调用。'
    case 'tool-result-saved': return '结果已追加到 loopState.toolHistory，pendingToolCall 已清空。下一步会检查是否有新证据。'
    case 'recover-pending-tool': return '从已保存的 pendingToolCall 恢复，沿用调用 ID，不重复扣除决策步数。'
    case 'waiting': return 'Worker 已释放租约。去对话页检查修改并批准或拒绝本次调用。'
    case 'requeued': return 'Worker 优雅停机，已释放租约并重新入队等待接管。'
    case 'loop-ended': return reasons[s.stopResult?.reason] ?? '已保存本轮结束原因。'
    case 'done': case 'failed': return '最终状态已写入数据库。可回到上一帧查看结束原因，或打开运行透视核对记录。'
    default: return '本次状态变更已记入数据库。'
  }
}

export function pathsFor(frame, run) {
  if (frame.legacy) return []
  const { phase, lease_version: leaseVersion, step, status, checkpoint_path: checkpointPath, payload } = frame
  const {
    packet, routeTry, pendingToolCall, report, messages, tools, next, recent, prior, matches, blocked,
    call, result, input, output, sandboxId, stopResult, toolHistoryCount, enabled, ask, approvalAllowed, permission, explicitSkill,
  } = payload.state ?? {}
  const record = { run_id: run.id, lease_version: leaseVersion, steps_used: step, status, checkpoint_path: checkpointPath }
  const edge = (a, b, short, data) => ({ a, b, short, data })
  const checkpoint = [
    edge('worker', 'objects', '保存检查点', { objectPath: checkpointPath, step, toolHistoryCount, pendingToolCall, stopResult }),
    edge('worker', 'pg', '更新指针', record),
  ]
  switch (phase) {
    case 'queued': return [edge('api', 'pg', 'INSERT', { ...record, session_id: run.sessionId, task: run.task, model: run.model })]
    case 'claim': return [edge('pg', 'worker', 'lease v' + leaseVersion, record)]
    case 'recover-pending-tool': return [edge('objects', 'worker', '恢复调用', { checkpointPath, pendingToolCall })]
    case 'pending-tool-saved': return [edge('guard', 'worker', '通过检查', { pendingToolCall }), ...checkpoint]
    case 'loop-ended': return stopResult?.reason === 'repeat' ? [edge('guard', 'worker', '拒绝重复调用', stopResult), ...checkpoint] : checkpoint
    case 'before-model': case 'tool-result-saved': return checkpoint
    case 'context': return [
      edge('worker', 'context', '编译输入', report),
      ...(report?.projectReferencesKept || report?.docsKept ? [edge('memory', 'context', '参考资料', { project: report.projectReferencesKept, docs: report.docsKept })] : []),
      edge('context', run.model === 'mock' ? 'worker' : 'model', payload.state.messageCount + ' 条消息', { messages, tools }),
    ]
    case 'request': return [edge('model', 'llm', '路由尝试 #' + routeTry, packet)]
    case 'response': return [edge('llm', 'model', packet.http ? 'HTTP ' + packet.http : '传输异常', packet)]
    case 'check-repeat-call': return [edge(explicitSkill || run.model === 'mock' ? 'worker' : 'model', 'guard', next?.name ?? '提议', { next, recent, prior, matches, blocked })]
    case 'permission': return [edge('worker', 'tools', call?.name ?? '工具', { call, enabled, ask, approvalAllowed, permission })]
    case 'sandbox': return [edge('tools', 'sandbox', input?.call?.name ?? '执行', { sandboxId, ...input }), edge('sandbox', 'tools', '回执', { sandboxId, ...output })]
    case 'tool-result-received': return [edge('tools', 'worker', result?.status ?? '回执', { call, result })]
    default: return [edge(['waiting', 'done', 'failed', 'handoff', 'requeued'].includes(phase) ? 'worker' : 'api', 'pg', phase, { ...record, ...payload })]
  }
}

// Only named values from the captured frame can be watched. Never evaluate user expressions.
export function repeated(matches) {
  if (!Array.isArray(matches)) return
  return matches.length - matches.lastIndexOf(false)
}

export function variables(frame, settings) {
  const s = frame.payload?.state
  return {
    'loopState.stepsUsed': frame.step,
    'loopState.toolHistory.length': s?.toolHistoryCount,
    'loopState.pendingToolCall': s?.pendingToolCall,
    'loopState.pendingToolCall.id': s?.pendingToolCall?.id,
    'loopState.stopResult.reason': s?.stopResult?.reason,
    'limits.maxSteps': settings.maxSteps,
    'limits.repeatLimit': settings.repeatLimit,
    'limits.stallLimit': settings.stallLimit,
    prior: s?.prior,
    'recent.length': s?.recent?.length,
    recent: s?.recent,
    next: s?.next,
    'next.name': s?.next?.name,
    'next.args': s?.next?.args,
    candidate: s?.candidate,
    matches: s?.matches,
    blocked: s?.blocked,
    连续相同提议: repeated(s?.matches),
    repeatedResults: s?.repeatedResults,
    distinctResults: s?.distinctResults,
    call: s?.call,
    result: s?.result,
    enabled: s?.enabled,
    ask: s?.ask,
    approvalAllowed: s?.approvalAllowed,
    routeTry: s?.routeTry,
    'packet.model': s?.packet?.model,
    'packet.http': s?.packet?.http,
    'report.after': s?.report?.after,
    'report.before': s?.report?.before,
    'run.lease_version': frame.lease_version,
    'run.status': frame.status,
  }
}
