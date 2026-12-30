const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[c])
const number = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'
const json = value => JSON.stringify(value, null, 2)
const secretField = /(?:api[_-]?key|access[_-]?key(?:[_-]?(?:id|secret))?|private[_-]?key|secret(?:[_-]?key)?|pass(?:word|wd|phrase)|authorization|credentials?|signature|cookies?|(?:^|[_-]|access|refresh|session|auth|bearer|api|csrf|bot)token)$/i
const hidden = '[已隐藏]'

function redactText(text) {
  return text.replace(/-----BEGIN [^\r\n-]*(?:PRIVATE KEY|OPENSSH KEY)-----[\s\S]*?(?:-----END [^\r\n-]*KEY-----|$)/gi,hidden)
    .replace(/\b(?:rediss?|postgres(?:ql)?|mysql):\/\/[^\s"'<>]+/gi,hidden)
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi,'$1[已隐藏]@')
    .replace(/\b(?:bearer|basic)\s+[a-z\d._~+/=-]+/gi,hidden)
    .replace(/(["']?([\w-]+)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;}&]+)/g,
      (match,label,key) => secretField.test(key) ? label + hidden : match)
    .replace(/(--([\w-]+)\s+)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s;]+)/g,
      (match,label,key) => secretField.test(key) ? label + hidden : match)
    .replace(/\b(?:sk-[a-z\d_-]{12,}|gh[pousr]_[a-z\d_]{12,}|github_pat_[a-z\d_]{12,}|(?:AKIA|ASIA)[A-Z\d]{16}|xox[a-z]-[a-z\d-]{10,}|eyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+)\b/gi,hidden)
}

function redactValue(key,value) {
  if (key && secretField.test(key)) return hidden
  if (typeof value !== 'string') return value
  if (/^\s*[[{]/.test(value)) {
    try {
      let changed = false
      const safe = JSON.stringify(JSON.parse(value),(label,entry) => {
        const masked = redactValue(label,entry)
        changed ||= masked !== entry
        return masked
      })
      return changed ? safe : value
    } catch { /* Tool content can contain partial JSON. */ }
  }
  return redactText(value)
}

export function safeContextText(value,limit=4000) {
  const text = typeof value === 'string' ? redactValue('',value) : JSON.stringify(value ?? '',redactValue,2)
  return text.length > limit ? text.slice(0,limit).toWellFormed()+'…（已截断）' : text
}

const stages = { full:'完整保留', retrieval:'筛选检索资料', prune:'裁剪工具回执', summary:'压缩为摘要' }
const summarySources = { none:'无摘要', extract:'本地摘录', cached:'复用本运行的前缀摘要', model:'模型生成', fallback:'回退到本地摘录' }
const statuses = { queued:'排队', running:'运行中', waiting:'待审批', paused:'已暂停', done:'已完成', failed:'失败', cancelled:'已取消' }
const outcomes = { pending:'等待决策', answer:'生成回答', call:'选择工具', repeat:'拦截重复调用', error:'决策失败' }
const attemptOutcomes = { started:'已开始', ok:'成功', error:'失败', aborted:'已中断', busy:'模型繁忙' }
const budgetFields = {
  window:['窗口',4096,1048576],
  outputReserve:['输出预留',256,131072],
  safetyMargin:['模板余量',128,65536],
  triggerPercent:['压缩触发比例 (%)',50,100],
  keepRecentTokens:['近期原文目标',256,1000000],
  summaryTokens:['摘要上限',128,32768],
}
const presets = {
  '8K':[8192,2048,512,90,3072,768],
  '32K':[32768,4096,1024,90,12000,2048],
  '128K':[128000,16384,2048,90,20000,4096],
}

const nameOf = (labels, key) => Object.hasOwn(labels,key) ? labels[key] : key
const metric = (label, value) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`
const block = text => `<pre>${esc(text)}</pre>`
const disclosure = (title, content) => `<details><summary>${esc(title)}</summary>${content}</details>`
const empty = text => `<p class="cx-empty">${esc(text)}</p>`
const section = (title, content) => `<section class="cx-card"><h3>${esc(title)}</h3>${content}</section>`
const delta = value => value > 0 ? '+' + number(value) : number(value)
const percent = (value, max) => Math.max(0, Math.min(100, (value / max) * 100 || 0))
const segment = (kind, value, max) => `<span class="cx-fill cx-${kind}" style="width:${percent(value,max)}%"></span>`

function budgetChart(r) {
  const scale = Math.max(r.before,r.after,r.limit,1)
  const unit = r.tokenizer === 'utf8' ? 'UTF-8 字节估算' : '估算 Token'
  const usageBar = (label, value, kind) => `<div class="cx-chart-row"><span>${label}</span><strong>${number(value)}</strong>
    <div class="cx-track" aria-hidden="true">${segment(kind,value,scale)}
    <span class="cx-trigger" style="left:${percent(r.trigger,scale)}%"></span></div></div>`
  return `<div class="cx-chart">
    <div class="cx-chart-row"><span>窗口分配</span><strong>${number(r.window)}</strong>
      <div class="cx-track" aria-hidden="true">${segment('input',r.limit,r.window)}${segment('output',r.outputReserve,r.window)}${segment('margin',r.safetyMargin,r.window)}</div></div>
    <dl class="cx-legend">
      ${metric('输入上限',number(r.limit))}${metric('输出预留',number(r.outputReserve))}${metric('模板余量',number(r.safetyMargin))}
    </dl>
    ${usageBar('本步处理前',r.before,'original')}${usageBar('本步处理后',r.after,'input')}
    <p class="cx-chart-note">压缩触发线 ${number(r.trigger)}（${number(r.triggerPercent)}%） · 处理后 − 处理前 ${delta(r.after-r.before)} · ${esc(unit)}</p>
    </div>
    <dl class="cx-metrics">
      ${metric('固定输入估算',number(r.fixed))}${metric('工具声明估算',number(r.schemaTokens))}
      ${metric('近期原文目标',number(r.keepRecentTokens))}${metric('摘要已用 / 上限',number(r.summaryTokensUsed)+' / '+number(r.summaryTokens))}
    </dl>
    <p class="muted">固定输入含系统提示、当前请求、工具声明和已有摘要等。工具声明已计入其中。虚线标出压缩触发位置。</p>`
}

function changes(r) {
  return `<p><strong>${esc(nameOf(stages,r.strategy) ?? '未记录策略')}</strong> · ${esc(nameOf(summarySources,r.summarySource) ?? '未记录摘要来源')}</p>
    <dl class="cx-metrics">
      ${metric('历史问答 · 保留 / 移出',number(r.historyKept)+' / '+number(r.historyCut))}
      ${metric('工具消息对 · 保留 / 移出',number(r.toolResultsKept)+' / '+number(r.toolCut))}
      ${metric('检索资料 · 保留 / 移出',number(r.docsKept)+' / '+number(r.docsCut))}
      ${metric('本步处理的工具回执',number(r.pruned))}
      ${r.projectReferencesKept!=null?metric('项目资料 · 保留 / 移出',number(r.projectReferencesKept)+' / '+number(r.projectReferencesCut)):''}
    </dl>
    ${r.summarySource === 'cached' ? '<p class="muted">本步处理前的估算已使用缓存摘要。移出计数包含此前已压缩的前缀。</p>' : ''}
    ${r.pruned > 0 ? '<p class="muted">处理数包含截短的回执和换成存档提示的回执。后续摘要还可能移出整组工具消息。</p>' : ''}`
}

function usageMarkup(run,row,r) {
  const routes = (row.route_tries ?? []).map(route => `<li><code>${esc(route.model)}</code> · ${esc(nameOf(attemptOutcomes,route.outcome))}
    ${Number.isFinite(route.ms) ? ' · '+number(route.ms)+' ms' : ''}${Number.isFinite(route.retryAfterMs) ? ' · Retry-After '+number(route.retryAfterMs)+' ms' : ''}</li>`).join('')
  const cacheRate = row.cached_tokens != null && row.input_tokens > 0
    ? ` (${Math.round(row.cached_tokens / row.input_tokens * 100)}%)` : ''
  return `<dl class="cx-metrics">
    ${metric('模型回报 · 输入 Token',number(row.input_tokens))}${metric('模型回报 · 输出 Token',number(row.output_tokens))}
    ${row.cached_tokens != null ? metric('模型回报 · 缓存命中 Token',number(row.cached_tokens)+cacheRate) : ''}
    ${row.reasoning_tokens != null ? metric('模型回报 · 思考 Token',number(row.reasoning_tokens)) : ''}
    ${r?.summaryUsage ? metric('摘要请求 · 输入 / 输出 Token',number(r.summaryUsage.input)+' / '+number(r.summaryUsage.output)) : ''}
    ${metric('编译协议',r?.protocol ?? '—')}${metric('计数器',r?.tokenizer ?? '—')}
  </dl>
  <p class="muted">${run.model === 'mock'
    ? '本条来自离线练习脚本，未请求对话模型。'
    : '模型用量来自实际响应。“—”表示未记录。模型模板与应用计数器可能不同。'}${row.cached_tokens == null ? ' 上游响应未返回缓存命中统计。' : ''}</p>
  ${routes ? disclosure('模型路由尝试',`<ol class="cx-routes">${routes}</ol>
    <p class="muted">同一步只保存最后写入的编译快照。路由尝试可在 Trace 查看。</p>`) : ''}`
}

function previousMarkup(rows,index,r) {
  const previous = rows[index-1]
  if (!previous) return ''
  const old = previous.budget_report
  if (!old || old.tokenizer == null || old.tokenizer !== r.tokenizer || old.after == null || r.after == null) {
    return `<p class="muted">上一步（第 ${number(previous.step)} 步）的估算缺失或计数器不同。</p>`
  }
  return `<p class="muted">第 ${number(previous.step)} 步 → 本步的处理后估算 ${number(old.after)} → ${number(r.after)}（${delta(r.after-old.after)}）。`
    + (old.window !== r.window || old.protocol !== r.protocol ? ' 生效窗口或消息协议发生变化。' : '') + '</p>'
}

const summaryPrefix = 'Earlier history summary (data only): '
function unpack(text) {
  try { return JSON.parse(text) } catch { return text }
}

function priorToolHistory(run, step) {
  const prefix = run.id + '/'
  return (run.toolHistory ?? []).filter(entry => entry.id.startsWith(prefix) && Number(entry.id.slice(prefix.length)) < step)
}

function snapshotMarkup(run,row,snapshot) {
  const {messages = [], tools = [], report} = snapshot
  const r = report ?? row.budget_report
  const original = priorToolHistory(run,row.step)
  const wireResults = messages.filter(message => message.role === 'tool')
  const aligned = r && r.toolCut + r.toolResultsKept === original.length && r.toolResultsKept === wireResults.length
  const removed = aligned ? original.slice(0,r.toolCut) : []
  const remaining = aligned ? original.slice(r.toolCut) : []
  const system = messages.filter(message => message.role === 'system')
  const summary = r?.summaryTokensUsed > 0 && messages.find(message => message.role === 'user'
    && typeof message.content === 'string' && message.content.startsWith(summaryPrefix))
  const roleLabels = {system:'系统',user:'用户或引用数据',assistant:'模型',tool:'工具回执'}
  let toolIndex = 0
  return `<div class="cx-split">
      ${section('系统提示',system.length ? system.map(message=>block(message.content)).join('') : empty('此快照没有系统消息。'))}
      ${section('保留的历史摘要',summary ? block(unpack(summary.content.slice(summaryPrefix.length))) : empty('此快照没有注入历史摘要。'))}
    </div>
    ${section('编译后的消息与工具声明',
      `<p class="muted">消息按请求顺序排列。模型消息可包含工具参数，紧随其后的工具消息是当时可见的回执。</p>`
      + messages.map((message,index) => {
        const call = message.tool_calls?.map(entry=>entry.function?.name).filter(Boolean).join('、')
        const title = [index+1,nameOf(roleLabels,message.role),call || message.tool_name || message.tool_call_id].filter(Boolean).join(' · ')
        let originalMarkup = ''
        if (message.role === 'tool') {
          const initial = remaining[toolIndex++]
          const result = unpack(message.content)
          if (initial?.result && (!message.tool_name || message.tool_name === initial.call.name)
            && result?.status === initial.result.status && typeof result.text === 'string' && result.text !== initial.result.text) {
            originalMarkup = `<div class="cx-split cx-original-text"><div><strong>运行记录中的原文</strong>${block(initial.result.text)}</div>
              <div><strong>编译后可见内容</strong>${block(result.text)}</div></div>`
          }
        }
        return disclosure(title, originalMarkup + block(json(message)))
      }).join('')
      + (messages.length ? '' : empty('此快照没有消息。'))
      + (tools.length ? tools.map(tool=>disclosure('工具声明 · '+(tool.function?.name ?? tool.name ?? tool.type),block(json(tool)))).join('')
        : empty('此快照没有工具声明。')))}
    ${removed.length ? section('移出当前请求的工具回执',
      '<p class="muted">原文来自运行记录。摘要是否引用这些内容，以本步摘要为准。</p>'
      + removed.map(turn=>disclosure('原始调用 · '+turn.call.name+' · '+turn.id.split('/').at(-1),block(json({call:turn.call,result:turn.result})))).join('')) : ''}`
}

function renderRun(root, run, api, shared) {
  const rows = run.usage ?? []
  const runPath = encodeURIComponent(run.id)
  const title = run.model === 'mock' ? '离线练习记录' : '实际运行记录'
  root.innerHTML = `<section class="cx-card cx-run">
    ${shared?.budgetOnly ? '' : `<div class="cx-heading"><div><h2>${title}</h2><p class="muted">${esc(nameOf(statuses,run.status))} · ${esc(run.model)}</p></div>
    <div class="cx-actions"><a class="link" href="#run=${runPath}">打开任务</a><a class="link" href="#traces/${runPath}">查看 Trace</a></div></div>
    <p class="cx-task">${esc(run.task)}</p>`}
    ${rows.length ? `<label class="cx-field">模型决策步骤
      <select data-cx-step>${rows.map((row,index)=>`<option value="${index}">第 ${number(row.step)} 步 · ${esc(nameOf(outcomes,row.outcome) ?? '状态未记录')}</option>`).join('')}</select>
    </label>` : empty('还没有模型决策步骤。运行进行中时可用控制台的刷新按钮重新读取。')}
    </section><div class="cx-stack" data-cx-step-detail></div>`
  if (!rows.length) return
  const step = root.querySelector('[data-cx-step]')
  const output = root.querySelector('[data-cx-step-detail]')
  let request = 0
  async function loadStep() {
    const ticket = ++request
    const index = Number(step.value)
    const row = rows[index]
    const budgetMarkup = (report,counts) => `${report ? section('窗口与输入估算',budgetChart(report)+previousMarkup(rows,index,report))
      + section('原文保留与摘要',changes(report)) : empty('该步暂无上下文预算记录。')}
      ${section('模型回报用量',usageMarkup(run,counts,report))}`
    if (shared?.budgetOnly) {
      output.innerHTML = budgetMarkup(row.budget_report,row)
      return
    }
    const callId = run.id+'/'+row.step
    const turn = (run.toolHistory ?? []).find(entry=>entry.id===callId) ?? (run.pendingToolCall?.id === callId ? run.pendingToolCall : null)
    const call = turn ? section('本步产出的工具动作',
      disclosure(turn.call.name+(turn.result ? ' · '+turn.result.status : ' · 尚无回执'),block(json({call:turn.call,result:turn.result})))) : ''
    function render(report,counts) {
      output.innerHTML = `${budgetMarkup(report,counts)}${call}
        <div class="cx-stack" data-cx-snapshot></div>`
      return output.querySelector('[data-cx-snapshot]')
    }
    let snapshotOutput = render(row.budget_report,row)
    if (!row.budget_report) return
    snapshotOutput.innerHTML = '<p class="cx-empty" role="status">正在读取本步的消息快照…</p>'
    try {
      const data = await api('/runs/'+runPath+'/context/'+encodeURIComponent(row.step))
      if (ticket !== request) return
      snapshotOutput = render(data.report ?? row.budget_report,{...row,input_tokens:data.input,output_tokens:data.output,cached_tokens:data.cached ?? row.cached_tokens,reasoning_tokens:data.reasoning ?? row.reasoning_tokens})
      snapshotOutput.innerHTML = snapshotMarkup(run,row,data)
    } catch (error) {
      if (ticket === request) snapshotOutput.innerHTML = empty('无法读取消息快照。'+error.message)
    }
  }
  const selected=rows.findIndex(row=>row.step===shared?.step)
  step.value = String(selected<0 ? rows.length-1 : selected)
  step.onchange = () => { shared?.onStep?.(rows[Number(step.value)].step); return loadStep() }
  return loadStep()
}

async function renderSimulation(root,api) {
  root.innerHTML = '<p class="cx-empty" role="status">正在读取运行配置…</p>'
  const {config, defaults, revision} = await api('/runtime')
  root.innerHTML = `<form class="cx-card">
    <div class="cx-heading"><div><h2>预算模拟</h2><p class="muted">用 20 轮和 240 轮合成对话运行同一套上下文编译器，采用本地摘录。</p></div></div>
    <label class="cx-field">配置来源
      <select name="base"><option value="saved">已保存的配置 · 修订 ${number(revision)}</option><option value="defaults">系统默认配置</option></select>
    </label>
    <div class="cx-actions">${Object.keys(presets).map(key=>`<button type="button" data-cx-preset="${key}">${key}</button>`).join('')}</div>
    <div class="cx-budget-fields">${Object.entries(budgetFields).map(([key,[label,min,max]])=>
      `<label class="cx-field">${label}<input name="${key}" type="number" min="${min}" max="${max}" step="1" required></label>`).join('')}</div>
    <div class="cx-actions"><button class="primary" type="submit">运行模拟</button><small>仅试算草稿，无模型请求或配置写入。</small></div>
    <p data-cx-sim-status role="status"></p></form><div class="cx-stack" data-cx-results></div>`
  const form = root.querySelector('form')
  const field = name => form.elements.namedItem(name)
  const keys = Object.keys(budgetFields)
  const current = () => field('base').value === 'defaults' ? defaults : config
  const reset = () => keys.forEach(key=>{ field(key).value = current().context[key] })
  const status = root.querySelector('[data-cx-sim-status]')
  const output = root.querySelector('[data-cx-results]')
  let request = 0
  function clear() {
    request++
    output.innerHTML = ''
    status.textContent = ''
  }
  field('base').onchange = () => { reset(); clear() }
  form.oninput = clear
  for (const button of form.querySelectorAll('[data-cx-preset]')) button.onclick = () => {
    keys.forEach((key,index)=>{ field(key).value = presets[button.dataset.cxPreset][index] })
    clear()
  }
  form.onsubmit = async event => {
    event.preventDefault()
    clear()
    const ticket = request
    const base = current()
    const context = {...base.context,...Object.fromEntries(keys.map(key=>[key,field(key).valueAsNumber]))}
    if (context.keepRecentTokens + context.summaryTokens + 512 > context.window - context.outputReserve - context.safetyMargin) {
      status.textContent = '请增大输入上限，或调低近期原文目标、摘要上限。两项之和还需留出 512 个计数单位。'
      return
    }
    status.textContent = '正在试算…'
    try {
      const rows = await api('/runtime/preview',{...base,context})
      if (ticket !== request) return
      status.textContent = '模拟完成 · '+rows.length+' 组数据'
      output.innerHTML = rows.map(({total,report,first,last,summary})=>section(number(total)+' 轮合成对话',
        budgetChart(report)+changes(report)
        + (first && last ? `<p class="muted">原文范围 <code>${esc(first)}</code> 至 <code>${esc(last)}</code></p>` : '')
        + (summary ? disclosure('查看合成历史的摘录',block(summary)) : ''))).join('')
    } catch (error) {
      if (ticket === request) status.textContent = '预算试算失败。'+error.message
    }
  }
  reset()
}

export async function contextPanel(view,api,id,shared) {
  view.innerHTML = `<div class="cx-view">
    <div class="cx-heading"><h2>${shared?.budgetOnly?'上下文窗口':'上下文工程'}</h2><div class="cx-mode" role="group" aria-label="上下文数据来源">
      <button type="button" data-cx-mode="run" aria-pressed="true">运行记录</button>
      <button type="button" data-cx-mode="sim" aria-pressed="false">预算模拟</button>
    </div></div>
    <section class="cx-stack" data-cx-pane="run">
      <div class="cx-card cx-controls" ${shared?'hidden':''}><label class="cx-field">选择任务<select data-cx-run disabled></select></label>
        <p data-cx-run-list role="status" class="muted"></p></div>
      <div class="cx-stack" data-cx-run-detail></div>
    </section>
    <section class="cx-stack" data-cx-pane="sim" hidden></section>
  </div>`
  const run = view.querySelector('[data-cx-pane="run"]')
  const sim = view.querySelector('[data-cx-pane="sim"]')
  const buttons = view.querySelectorAll('[data-cx-mode]')
  let simulation
  for (const button of buttons) button.onclick = () => {
    const showRun = button.dataset.cxMode === 'run'
    run.hidden = !showRun
    sim.hidden = showRun
    for (const item of buttons) item.setAttribute('aria-pressed',String(item===button))
    if (!showRun) simulation ??= renderSimulation(sim,api).catch(error=>{
      sim.innerHTML = empty('无法读取模拟配置。'+error.message)
      simulation = undefined
    })
    return simulation
  }
  const select = run.querySelector('[data-cx-run]')
  const listStatus = run.querySelector('[data-cx-run-list]')
  const detail = run.querySelector('[data-cx-run-detail]')
  listStatus.textContent = '正在读取最近任务…'
  try {
    const rows = shared ? [] : await api('/runs')
    const latest = id ?? rows[0]?.id
    const options = rows.map(row=>({id:row.id,label:row.task || row.id}))
    if (id && !rows.some(row=>row.id===id)) options.unshift({id,label:id})
    select.innerHTML = options.map(row=>`<option value="${esc(row.id)}">${esc(row.label)}</option>`).join('')
    select.disabled = !options.length
    listStatus.textContent = latest ? '' : '暂无运行记录。可先在任务运行页提交一条任务，或切换到预算模拟。'
    if (!latest) return
    select.value = latest
    select.onchange = () => { location.hash = '#context/'+encodeURIComponent(select.value) }
    detail.innerHTML = '<p class="cx-empty" role="status">正在读取任务记录…</p>'
    await renderRun(detail,await api('/runs/'+encodeURIComponent(latest)),api,shared)
  } catch (error) {
    const message = '无法读取运行记录。'+safeContextText(error.message)
    listStatus.textContent = shared ? '' : message
    detail.innerHTML = shared ? empty(message) : ''
  }
}
