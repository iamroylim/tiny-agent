import { contextPanel, safeContextText } from './context-view.js'
import { dataPanel } from './data-view.js'

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const exactTime = new Intl.DateTimeFormat('zh-CN', { dateStyle:'short', timeStyle:'medium', hour12:false })
const date = value => value ? exactTime.format(new Date(value)) : '—'
const tabs = { messages:'Message 列表', worker:'Worker', sandbox:'沙箱', pg:'PG', redis:'Redis', oss:'OSS', window:'窗口' }
const legacyTabs = { overview:'messages', objects:'oss', context:'window' }
const statuses = {
  queued:'排队中', running:'运行中', waiting:'待审批', paused:'已暂停', requeued:'已重新入队', done:'已完成',
  failed:'失败', cancelled:'已取消', expired:'租约已到期', pending:'等待模型结果',
  answer:'模型已回答', call:'模型请求工具', repeat:'拦截重复调用', tool:'模型请求工具',
  ok:'成功', denied:'已拒绝', error:'出错', interrupted:'已中断',
}
const roles = { user:'用户', assistant:'助手', tool:'工具', system:'系统', developer:'应用指令' }
const stepLocations = { pg:'PG 内联', object:'对象存储', missing:'尚无留档' }

const named = (names, value) => Object.hasOwn(names, value) ? names[value] : value
const status = value => named(statuses,value)
const empty = message => '<p class="flow-empty">' + esc(message) + '</p>'
const note = message => '<p class="flow-note">' + esc(message) + '</p>'
const evidence = (id, title, content) =>
  '<details data-evidence="' + esc(id) + '"><summary>' + title + '</summary><div class="flow-evidence">' + content + '</div></details>'
const facts = rows => '<dl class="flow-facts">' + rows.map(([label, value]) =>
  '<div><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>').join('') + '</dl>'

function updateRegion(target, html) {
  if (target.flowMarkup === html) return
  const opened = new Set(Array.from(target.querySelectorAll('details[open]'), node => node.dataset.evidence))
  const focused = target.contains(document.activeElement) ? document.activeElement.closest('details')?.dataset.evidence : null
  const scroll = target.querySelector('.flow-scroll')?.scrollTop ?? 0
  target.innerHTML = html
  target.flowMarkup = html
  for (const node of target.querySelectorAll('details[data-evidence]')) {
    node.open = opened.has(node.dataset.evidence)
    if (node.dataset.evidence === focused) node.querySelector('summary').focus({preventScroll:true})
  }
  const scrollable = target.querySelector('.flow-scroll')
  if (scrollable) scrollable.scrollTop = scroll
}

function workerMarkup({ run, worker, truncated }) {
  const { current, leaseExpiresAt, leases } = worker
  const summary = current ? facts([
    ['当前 Worker', current.worker], ['租约版本', 'lease v' + current.lease_version], ['租约截止', date(leaseExpiresAt)],
  ]) : note(run.status === 'running' ? '任务仍为运行中，当前没有有效租约。' : '当前没有 Worker 持有租约。')
  const history = leases.map(lease => evidence('lease-' + lease.lease_version,
    esc('lease v' + lease.lease_version + ' · ' + lease.worker + ' · ' + (current?.lease_version === lease.lease_version ? '持有租约' :
      lease.lease_version === run.leaseVersion && lease.outcome === 'running' ? '当前无有效租约' : status(lease.outcome))),
    facts([['领取时间', date(lease.started_at)], ['结束时间', date(lease.ended_at)]]))).join('')
  return '<h2>Worker 租约</h2>' + summary + '<div class="flow-section"><h3>领取记录</h3>' +
    (history ? '<div class="flow-attempts flow-scroll">' + history + '</div>' : empty('本轮尚无 Worker 领取记录。')) +
    (truncated.leases ? note('显示最近 40 次领取。') : '') + '</div>'
}

function messageList(messages, source) {
  return '<ol class="flow-messages flow-scroll">' + messages.map((m,i) => '<li>' +
    evidence(source + '-' + i, '<b>' + esc(named(roles,m.role) || '消息') + '</b>' +
      (m.name ? ' · ' + esc(m.name) : '') + (m.status ? ' · ' + esc(status(m.status)) : '') +
      '<span>' + esc(m.preview?.slice(0,92) || m.text?.slice(0,92) || '展开内容') + '</span>',
    '<pre>' + esc(m.text) + '</pre>') + '</li>').join('') + '</ol>'
}

function currentMessages(data) {
  return '<h2>本轮已提交记录</h2>' + note(data.storage.status === 'unavailable' ?
    '检查点暂不可读。当前显示 PG 中的任务和结果。' : data.storage.status === 'absent' ?
      '工具交换会在检查点提交后出现。' : '按顺序列出任务、已提交的工具交换和最终答复。') +
    (data.omittedMessages ? note('较早的 ' + data.omittedMessages + ' 条工具消息已省略。') : '') +
    (data.messages.length ? messageList(data.messages,'run') : empty('本轮暂无已提交记录。'))
}

function stepEvidence(stepRow, payload, mock) {
  const cachedNote = stepRow.cached != null ? ' · 缓存命中 ' + stepRow.cached.toLocaleString() + ' Token' : ''
  const reasoningNote = stepRow.reasoning != null ? ' · 思考 ' + stepRow.reasoning.toLocaleString() + ' Token' : ''
  const summary = note('留档：' + (stepLocations[stepRow.context] ?? '未知') + cachedNote + reasoningNote)
  if (!payload) return summary + empty('此步还没有可查看的模型输入。')
  const source = 'step-' + stepRow.step
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const tools = Array.isArray(payload.tools) ? payload.tools : []
  return summary + note(mock ? '此步是离线练习（mock），未请求对话模型。' :
    '按请求顺序显示此步最后留存的输入。请求失败或尚未完成时，留档可能在模型收到之前写入。') +
    (messages.length ? messageList(messages.slice(0,120).map(m => ({
      role:m?.role, name:safeContextText(m?.name ?? m?.tool_name ?? '',120),
      preview:safeContextText(m?.content || m?.tool_calls || '',92),
      text:safeContextText(m),
    })),source) : empty('本步归档中没有消息。')) +
    (messages.length > 120 ? note('显示前 120 条消息。') : '') +
    (tools.length ? evidence(source + '-tools','工具声明 · ' + tools.length,
      '<pre>' + esc(safeContextText(tools,16000)) + '</pre>') : '')
}

export async function flowPanel(view, api, id, initialTab) {
  let tab = Object.hasOwn(legacyTabs,initialTab) ? legacyTabs[initialTab] : initialTab
  if (!Object.hasOwn(tabs,tab)) tab = 'messages'
  const tabBar = Object.entries(tabs).map(([key,title])=>
    '<button type="button" data-open="' + key + '">' + title + '</button>').join('')
  view.innerHTML = `<div class="flow-page">
    <div class="flow-intro"><h1>运行透视</h1>
      <div class="flow-actions"><a class="link" data-flow-debug hidden>三维调试 ↗</a>
        <a class="link" data-flow-back hidden>返回任务 ↗</a></div></div>
    <div class="flow-toolbar panel"><label class="flow-picker">选择任务<select data-flow-run disabled><option>正在读取任务…</option></select></label>
      <div class="flow-actions"><label><input type="checkbox" data-flow-auto checked> 自动刷新</label>
        <button type="button" data-flow-refresh>刷新</button></div></div>
    <div class="flow-feedback"><span data-flow-feedback role="status"></span><span data-flow-timestamp></span></div>
    <div class="flow-tabs" role="group" aria-label="运行透视页签">${tabBar}</div>
    <div data-flow-detail></div>
  </div>`

  const find = name => view.querySelector('[data-flow-' + name + ']')
  const picker = find('run')
  const refreshButton = find('refresh')
  const auto = find('auto')
  const detail = find('detail')
  const feedback = find('feedback')
  const timestamp = find('timestamp')
  const buttons = view.querySelectorAll('.flow-tabs button')
  let selected = id ?? ''
  let recent = []
  let data, timer, inFlight, stepRequest, stepCache, panel, windowVersion
  let step = null
  const connected = () => view.isConnected && view.contains(picker) && !view.closest('#studio')?.hidden
  const runPath = () => '/runs/' + encodeURIComponent(selected)
  const flowHash = run => '#flow/' + encodeURIComponent(run) + '/' + tab
  const options = (select, entries, value) => {
    const next = entries.map(([key,label]) => '<option value="' + esc(key) + '">' + esc(label) + '</option>').join('')
    if (select.flowOptions !== next) {
      select.innerHTML = next
      select.flowOptions = next
    }
    select.value = value
  }

  function renderRuns() {
    const choices = recent.map(r => [r.id,
      safeContextText(r.task || r.id,160) + ' · ' + status(r.status) + ' · ' + date(r.created_at)])
    if (selected && !recent.some(r => r.id === selected)) {
      choices.unshift([selected, data ? safeContextText(data.run.task,160) + ' · ' + status(data.run.status) : selected])
    }
    options(picker, choices.length ? choices : [['','暂无运行']], selected)
    picker.disabled = !choices.length
    for (const [name,route] of [['back','#run='],['debug','#debug/']]) {
      const link = find(name)
      link.hidden = !selected
      if (selected) link.href = route + encodeURIComponent(selected)
    }
  }

  async function showStep() {
    const output = find('step-detail')
    const stepRow = data.steps.find(d => d.step === step) ?? data.steps.at(-1)
    const mock = data.run.model === 'mock'
    if (!stepRow) {
      stepRequest = null
      return updateRegion(output, empty('Worker 计入模型决策后，可以在这里选择步骤。'))
    }
    if (stepRow.context === 'missing') {
      stepRequest = null
      return updateRegion(output, stepEvidence(stepRow))
    }
    const key = JSON.stringify([selected, data.run.leaseVersion, stepRow.step, stepRow.context, stepRow.modelInputPath, stepRow.outcome])
    if (stepCache?.key === key && stepRow.outcome !== 'pending') {
      stepRequest = null
      return updateRegion(output, stepEvidence(stepRow, stepCache.payload, mock))
    }
    if (stepRequest?.key === key) return
    const request = stepRequest = { key }
    if (stepCache?.key !== key) updateRegion(output, empty('正在读取第 ' + stepRow.step + ' 步…'))
    try {
      const payload = await api(runPath() + '/context/' + stepRow.step)
      if (!connected() || request !== stepRequest) return
      stepCache = { key, payload }
      updateRegion(output, stepEvidence(stepRow, payload, mock))
    } catch {
      if (connected() && request === stepRequest) {
        updateRegion(output, stepEvidence(stepRow) + note('留档暂不可读取，可刷新重试。'))
      }
    } finally {
      if (request === stepRequest) stepRequest = null
    }
  }

  function drawMessages() {
    if (!find('messages')) {
      detail.innerHTML = `<div class="flow-columns">
        <section class="panel flow-block" data-flow-messages></section>
        <section class="panel flow-block"><div class="flow-step-heading"><h2>模型请求消息</h2>
          <label>选择步骤 <select data-flow-step></select></label></div>
          <div data-flow-step-detail></div>
        </section>
      </div>`
      find('step').onchange = event => { step = Number(event.target.value); void showStep() }
    }
    updateRegion(find('messages'), currentMessages(data))
    const entries = data.steps.map(d => [d.step, '第 ' + d.step + ' 步 · ' + status(d.outcome)])
    if (step != null && !data.steps.some(d => d.step === step)) step = null
    const picker = find('step')
    options(picker, entries.length ? entries : [['', '暂无步骤']], String(step ?? data.steps.at(-1)?.step ?? ''))
    picker.disabled = !entries.length
    void showStep()
  }

  function drawTab() {
    if (tab === 'window') {
      const version = JSON.stringify([selected, data?.run.status, data?.steps, data?.events.at(-1)?.seq])
      if (windowVersion === version || detail.querySelector('[data-cx-mode="sim"][aria-pressed="true"]')) return
      windowVersion = version
      const root = document.createElement('div')
      detail.replaceChildren(root)
      void contextPanel(root,api,selected||undefined,{budgetOnly:true,step,onStep:n=>{step=n}})
    } else if (!data) {
      return
    } else if (tab === 'messages') {
      drawMessages()
    } else if (tab === 'worker') {
      if (!find('worker')) detail.innerHTML = '<section class="panel flow-block" data-flow-worker></section>'
      updateRegion(find('worker'),workerMarkup(data))
    } else {
      panel ??= dataPanel(detail,api,runPath(),tab==='oss'?'objects':tab)
      void panel.refresh(data)
    }
  }

  function markTab() {
    for (const button of buttons) button.setAttribute('aria-pressed',String(button.dataset.open===tab))
  }

  function schedule() {
    clearTimeout(timer)
    if (connected() && auto.checked && !inFlight) timer = setTimeout(() => void refresh(),2500)
  }

  async function refresh(reloadList = false) {
    if (inFlight || !connected()) return
    clearTimeout(timer)
    inFlight = true
    refreshButton.disabled = true
    if (!data && !feedback.textContent) feedback.textContent = '正在读取运行记录…'
    try {
      if (reloadList || !selected) {
        try {
          recent = await api('/runs')
          if (!selected) selected = recent[0]?.id ?? ''
        } catch (error) {
          if (!selected) throw error
        }
        if (!connected()) return
        renderRuns()
      }
      if (!selected) {
        feedback.textContent = '暂无运行。可以打开窗口试算预算。'
        drawTab()
        return
      }
      const nextData = await api(runPath() + '/flow')
      if (!connected()) return
      if (!nextData?.run) throw new Error()
      data = nextData
      recent = recent.map(r=>r.id===data.run.id?{...r,status:data.run.status}:r)
      renderRuns()
      drawTab()
      feedback.textContent = ''
      timestamp.textContent = '上次读取 ' + date(data.observedAt)
    } catch {
      if (!connected()) return
      timestamp.textContent = ''
      feedback.textContent = data ? '本次刷新失败，页面保留上次读取的记录。' :
        '无法读取运行记录。可选择其他运行或刷新重试。'
    } finally {
      inFlight = false
      if (connected()) {
        refreshButton.disabled = false
        schedule()
      }
    }
  }

  picker.onchange = () => { location.hash = flowHash(picker.value) }
  for (const button of buttons) button.onclick = () => {
    const next = button.dataset.open
    if (next === tab) return
    tab = next
    panel = windowVersion = stepRequest = null
    detail.replaceChildren()
    markTab()
    if (selected) history.replaceState(history.state,'',flowHash(selected))
    drawTab()
  }
  auto.onchange = schedule
  refreshButton.onclick = () => {
    if (inFlight) return
    stepCache = windowVersion = null
    panel?.invalidate()
    void refresh(true)
  }
  markTab()
  await refresh(true)
}
