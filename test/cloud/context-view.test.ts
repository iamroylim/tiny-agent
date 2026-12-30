import assert from 'node:assert/strict'
import { test } from 'node:test'
import { previewBudget } from '../../src/observability/context-preview.ts'
import { defaults } from '../../src/infra/settings.ts'
import { fitContextToBudget } from '../../src/core/context.ts'
import type { ToolExecution } from '../../src/core/runtime.ts'
import { contextPanel } from '../../web/scripts/context-view.js'

class View {
  private markup = ''
  private slots = new Map<string,View>()
  readonly dataset: Record<string,string> = {}
  readonly attributes = new Map<string,string>()
  value = ''
  hidden = false
  disabled = false
  textContent = ''
  onclick?: () => unknown
  onchange?: () => unknown
  oninput?: () => unknown
  onsubmit?: (event: {preventDefault: () => void}) => unknown

  private readonly scope: string

  constructor(scope = '') {
    this.scope = scope
  }

  set innerHTML(value: string) {
    this.markup = value
    this.slots.clear()
  }

  get innerHTML() { return this.markup }
  get valueAsNumber() { return Number(this.value) }

  querySelector(selector: string) {
    const target = selector.replace(/^\[|\]$/g,'')
    const source = this.markup || this.scope
    assert.ok(source.includes(target), 'Missing element: '+selector)
    if (!this.slots.has(selector)) this.slots.set(selector,new View(source))
    return this.slots.get(selector)!
  }

  querySelectorAll(selector: string) {
    const attribute = selector.slice(1,-1)
    const source = this.markup || this.scope
    return [...source.matchAll(new RegExp(attribute+'="([^"]+)"','g'))].map(match => {
      const element = this.querySelector('['+match[0]+']')
      const key = attribute.slice(5).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase())
      element.dataset[key] = match[1]
      return element
    })
  }

  readonly elements = { namedItem: (name: string) => this.querySelector('[name="'+name+'"]') }

  setAttribute(name: string,value: string) {
    this.attributes.set(name,value)
  }
}

test('run step shows the observed usage and safely compares a clipped tool result to the saved original', async () => {
  const task = '</option><img src=x onerror=boom()>'
  const id = 'run-test'
  const turn: ToolExecution = { id: id + '/1', call: { name: 'read_file', args: { path: 'data.txt' } },
    result: { status: 'ok', text: '<script>boom()</script>\n' + '一行观察文本。\n'.repeat(3500) } }
  const policy = { ...defaults.context, window: 8192, outputReserve: 2048, safetyMargin: 512, keepRecentTokens: 3072, summaryTokens: 768 }
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  const first = fitContextToBudget({ task, sharedNote: '', toolHistory: [] }, tools, 'openai', policy)
  const second = fitContextToBudget({ task, systemPrompt: task, sharedNote: '', toolHistory: [turn] }, tools, 'openai', policy)
  assert.equal(second.report.pruned, 1)
  const list = [{ id, task }]
  const usage = [
    { step: 1, outcome: 'call', input_tokens: null, output_tokens: null, cached_tokens: null, reasoning_tokens: null, budget_report: first.report },
    { step: 2, outcome: 'answer', input_tokens: 123, output_tokens: 0, cached_tokens: 98, reasoning_tokens: 42, budget_report: second.report },
  ]
  const calls: string[] = []
  const early = Promise.withResolvers<unknown>()
  const view = new View()
  await contextPanel(view, async (path: string) => {
    calls.push(path)
    if (path === '/runs') return list
    if (path === '/runs/' + id) return { id, task, usage, model: 'llm', status: 'done', toolHistory: [turn] }
    if (path.endsWith('/2')) return {...second,input:123,output:0,cached:98,reasoning:42}
    if (path.endsWith('/1')) return early.promise
    assert.fail(path)
  },id)
  assert.deepEqual(calls,['/runs','/runs/'+id,'/runs/'+id+'/context/2'])
  const run = view.querySelector('[data-cx-pane="run"]')
  assert.match(run.querySelector('[data-cx-run]').innerHTML,/&lt;img/)
  const detail = run.querySelector('[data-cx-run-detail]')
  assert.doesNotMatch(detail.innerHTML,/<img/)
  const output = detail.querySelector('[data-cx-step-detail]')
  assert.match(output.innerHTML,/模型回报 · 输入 Token<\/dt><dd>123/)
  assert.match(output.innerHTML,/模型回报 · 输出 Token<\/dt><dd>0/)
  assert.match(output.innerHTML,/模型回报 · 缓存命中 Token<\/dt><dd>98 \(80%\)/)
  assert.match(output.innerHTML,/模型回报 · 思考 Token<\/dt><dd>42/)
  assert.match(output.innerHTML,/第 1 步 → 本步/)
  const snapshot = output.querySelector('[data-cx-snapshot]').innerHTML
  assert.match(snapshot,/运行记录中的原文/)
  assert.match(snapshot,/编译后可见内容/)
  assert.match(snapshot,/omitted/)
  assert.match(snapshot,/&lt;script&gt;/)
  assert.doesNotMatch(snapshot,/<(?:script|img)\b/)
  const step = detail.querySelector('[data-cx-step]')
  step.value = '0'
  const pending = step.onchange!()
  step.value = '1'
  await step.onchange!()
  early.resolve({...first,input:null,output:null})
  await pending
  assert.match(output.innerHTML,/模型回报 · 输入 Token<\/dt><dd>123/)
})

test('unavailable payload leaves the run’s budget and cached summary provenance visible', async () => {
  const view = new View()
  await contextPanel(view,async (path:string)=>{
    if (path==='/runs') return []
    if (path === '/runs/older') return { id: 'older', status: 'waiting', model: 'mock', usage: [
      { step: 1, outcome: 'pending', input_tokens: null, output_tokens: null, budget_report: {
        ...defaults.context, summarySource: 'cached', before: 180, after: 180, limit: 320, trigger: 280, strategy: 'full',
      } },
    ] }
    assert.equal(path,'/runs/older/context/1')
    throw new Error('此步没有可查看的上下文')
  },'older')
  const run = view.querySelector('[data-cx-pane="run"]')
  const detail = run.querySelector('[data-cx-run-detail]')
  assert.match(detail.innerHTML,/离线练习记录/)
  const output = detail.querySelector('[data-cx-step-detail]')
  assert.match(output.innerHTML,/复用本运行的前缀摘要/)
  assert.match(output.innerHTML,/模型回报 · 输入 Token<\/dt><dd>—/)
  assert.match(output.querySelector('[data-cx-snapshot]').innerHTML,/此步没有可查看的上下文/)
})

test('simulation works without runs and sends the changed config to the real preview compiler', async () => {
  const current = {...defaults,systemPrompt:'当前运行配置'}
  const view = new View()
  let request: typeof defaults | undefined
  await contextPanel(view,async (path:string,body?:typeof defaults)=>{
    if (path==='/runs') return []
    if (path==='/runtime') return {config:current,defaults,revision:3}
    assert.equal(path,'/runtime/preview')
    assert.ok(body)
    request = body
    return previewBudget(body)
  })
  const sim = view.querySelector('[data-cx-pane="sim"]')
  const run = view.querySelector('[data-cx-pane="run"]')
  await view.querySelector('[data-cx-mode="sim"]').onclick!()
  assert.equal(sim.hidden,false)
  assert.equal(run.hidden,true)
  const form = sim.querySelector('form')
  form.querySelectorAll('[data-cx-preset]').find(button=>button.dataset.cxPreset==='8K')!.onclick!()
  form.elements.namedItem('triggerPercent').value = '80'
  await form.onsubmit!({preventDefault(){}})
  assert.equal(request?.systemPrompt,current.systemPrompt)
  assert.equal(request?.context.window,8192)
  assert.equal(request?.context.triggerPercent,80)
  const output = sim.querySelector('[data-cx-results]')
  assert.match(output.innerHTML,/20 轮合成对话/)
  assert.match(output.innerHTML,/240 轮合成对话/)
  assert.match(output.innerHTML,/查看合成历史的摘录/)
  assert.doesNotMatch(output.innerHTML,/模型回报/)
  await view.querySelector('[data-cx-mode="run"]').onclick!()
  assert.equal(sim.hidden,true)
  assert.equal(run.hidden,false)
  await view.querySelector('[data-cx-mode="sim"]').onclick!()
  assert.match(output.innerHTML,/240 轮合成对话/)
})
