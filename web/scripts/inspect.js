import { renderTeam } from './team.js'

const el = id => document.getElementById(id)
const format = value => JSON.stringify(value,null,2)
const strategies = {full:'完整输入',retrieval:'筛选资料',prune:'清理旧输出',summary:'历史摘要'}
let selected, request
export function inspect(view,api) {
  const run = view.run
  const select = el('inspect-step')
  if (selected !== run.id) {
    selected = run.id
    view.inspectStep = null
    el('inspect-request').open = false
  }
  renderTeam(el('team'), run.toolHistory)
  const rows = run.usage
  const last = rows.at(-1)
  const row = rows.find(r => r.step === view.inspectStep) ?? last
  const key = run.id + '/' + rows.length
  if (select.dataset.key !== key) {
    select.dataset.key = key
    select.replaceChildren(...rows.map(r => new Option('第 ' + r.step + ' 步', r.step)))
    select.disabled = !row
  }
  if (row) select.value = row.step
  select.onchange = () => { view.inspectStep = Number(select.value); inspect(view, api) }
  const r = row?.budget_report
  const box = el('inspect-summary')
  box.replaceChildren()
  function metric(title, value) {
    const wrap = document.createElement('div')
    const label = document.createElement('small')
    const number = document.createElement('strong')
    label.textContent = title
    number.textContent = value
    wrap.append(label, number)
    box.append(wrap)
  }
  let help = run.model === 'mock' ? '模拟脚本只演示组装过程，没有请求模型。' : '估算值包含工具定义，实际用量以模型返回为准。'
  if (r) {
    metric('压缩前 → 发送估算', r.before.toLocaleString() + ' → ' + r.after.toLocaleString())
    metric('输入上限 / 触发点', r.limit.toLocaleString() + ' / ' + r.trigger.toLocaleString())
    const cachedText = row.cached_tokens != null
      ? row.cached_tokens.toLocaleString() + (row.input_tokens > 0 ? ` (${Math.round(row.cached_tokens / row.input_tokens * 100)}%)` : '')
      : null
    const reasoningText = row.reasoning_tokens != null ? row.reasoning_tokens.toLocaleString() : null
    metric('实际输入 / 输出', (row.input_tokens ?? '—') + ' / ' + (row.output_tokens ?? '—')
      + (cachedText ? ` · 缓存 ${cachedText}` : '') + (reasoningText ? ` · 思考 ${reasoningText}` : ''))
    metric(strategies[r.strategy] ?? r.strategy, r.summaryTokensUsed + ' 摘要 Token')
    help += ` ${r.tokenizer} · 保留 ${r.historyKept} 轮问答、${r.toolResultsKept} 对工具记录，缩减 ${r.pruned} 份输出。`
  } else help = '本步尚未记录模型输入。'
  el('inspect-help').textContent = help
  const tool = row && (run.toolHistory ?? []).find(t => t.id === run.id + '/' + row.step)
  const pending = run.pendingToolCall?.id === run.id + '/' + row?.step ? run.pendingToolCall : null
  el('inspect-tool').textContent = format(tool ?? pending ?? '本步无已保存的工具请求')
  el('inspect-state').textContent = format({
    status: run.status, leaseVersion: run.leaseVersion, stepsUsed: run.stepsUsed,
    session: run.session?.id, headRunId: run.session?.headRunId, leases: run.leases,
    pendingToolCall: run.pendingToolCall, approvalRequest: run.approvalRequest,
  })
  const details = el('inspect-request')
  const target = el('inspect-context')
  const id = run.id + '/' + row?.step + '/' + (row?.route_tries?.length ?? 0) + '/' + row?.outcome + '/' + (r?.after ?? '')
  async function load() {
    if (!details.open || !r || target.dataset.key===id) return
    const ticket = request = {}
    target.textContent = '读取中…'
    try {
      const data = await api(view.path+'/context/'+row.step)
      if (ticket !== request) return
      target.dataset.key = id
      target.textContent = format(data)
    } catch (e) { if (ticket===request) target.textContent = e.message }
  }
  if (target.dataset.key!==id) {
    request = null
    target.textContent = r ? '' : '此步没有上下文快照'
    target.dataset.key = ''
  }
  details.ontoggle = load
  void load()
}
