import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { flowPanel } from '../../web/scripts/flow.js'

class Element {
  private markup = ''
  private slots = new Map<string,Element>()
  private children: Element[] = []
  private readonly scope: string
  readonly dataset: Record<string,string> = {}
  readonly attributes = new Map<string,string>()
  readonly isConnected = true
  className = ''
  checked = true
  disabled = false
  hidden = false
  href = ''
  textContent = ''
  value = ''
  onclick?: () => unknown
  onchange?: (event: { target: Element }) => unknown

  constructor(scope = '') { this.scope = scope }

  get innerHTML() { return this.markup }

  set innerHTML(value: string) {
    this.markup = value
    this.slots.clear()
    this.children = []
  }

  querySelector(selector: string): Element | null {
    const attr = /^\[([\w-]+)(?:="([^"]+)")?\]$/.exec(selector)
    const source = this.markup || this.scope
    if (!attr) return null
    if (!source.includes(attr[2] ? attr[1]+'="'+attr[2]+'"' : attr[1])) {
      for (const child of [...this.slots.values(),...this.children]) {
        const match = child.querySelector(selector)
        if (match) return match
      }
      return null
    }
    if (!this.slots.has(selector)) this.slots.set(selector,new Element(attr[1]==='data-cx-pane'?source:''))
    return this.slots.get(selector)!
  }

  querySelectorAll(selector: string) {
    if (selector !== '.flow-tabs button') return []
    return [...this.markup.matchAll(/data-open="([^"]+)"/g)].map(([,key]) => {
      const button = this.querySelector('[data-open="'+key+'"]')!
      button.dataset.open = key
      return button
    })
  }

  replaceChildren(...children: Element[]) {
    this.innerHTML = ''
    this.children = children
  }

  contains(node: unknown) { return this.children.includes(node as Element) || [...this.slots.values()].includes(node as Element) }
  closest() { return null }
  setAttribute(name: string,value: string) { this.attributes.set(name,value) }
  slot(name: string) {
    const target = this.querySelector('[data-flow-'+name+']')
    assert.ok(target,name)
    return target
  }
  get firstChild() { return this.children[0] }
}

const id = '00000000-0000-4000-8000-000000000123'
const path = '/runs/'+id
const timestamp = '2026-12-28T02:00:00.000Z'
const malicious = '<img src=x onerror=boom()>'
const lease = { lease_version: 2, worker: malicious, outcome: 'running', started_at: timestamp, ended_at: null }
const data = {
  run: { id, model: 'test-model', task: 'say hello', status: 'running', leaseVersion: 2 }, observedAt: timestamp, database: 'pglite',
  steps: [{ step: 1, context: 'pg', outcome: 'call', cached: 0, reasoning: 0 }, { step: 2, context: 'object', outcome: 'answer', cached: 98, reasoning: 34 }],
  messages: [{ role: 'user', text: 'submitted ' + malicious }],
  worker: { current: lease, leaseExpiresAt: timestamp, leases: [lease, { ...lease, lease_version: 1, outcome: 'expired' }] },
  sandbox: { id: 'sandbox-1', leaseVersion: 2, boundAt: timestamp, closedAt: null, status: 'bound' },
  storage: { backend: 'local', pointers: { active: 'checkpoints/current', base: null, session: null }, status: 'read', checkedAt: timestamp },
  events: [], truncated: { leases: false },
}

test('flow keeps seven ordered tabs, separates message sources and polls once after tab changes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const hashes: string[] = []
  const schedule = t.mock.method(globalThis,'setTimeout',globalThis.setTimeout)
  const document = {activeElement:null,createElement:()=>new Element()}
  const history = {state:null,replaceState:(_state:unknown,_title:string,hash:string)=>hashes.push(hash)}
  const location = {hash:''}
  Object.assign(globalThis,{document,history,location})
  const view = new Element()
  const calls: string[] = []
  try {
    await flowPanel(view,async (url:string)=>{
      calls.push(url)
      if (url==='/runs') return [{id,task:'password=menu-secret '+malicious,status:'running',created_at:timestamp}]
      if (url===path+'/flow') return data
      if (url===path+'/context/2') return {messages:[{role:'system',content:'compiled '+malicious},
        {role:'tool',content:'{"clientSecret":"tool-secret","password":123456,"max_tokens":9001,"log":"--token nested-secret"}'}],tools:[]}
      if (url===path+'/context/1') return {messages:[{role:'user',content:'first request'}],tools:[]}
      if (url===path+'/inspect?kind=objects') return {backend:'local',rows:[],object:null}
      if (url===path+'/inspect?kind=sandbox&view=files') return {view:'files',source:'checkpoint',status:'read',rows:[],file:null}
      assert.fail(url)
    },id,undefined)

    const buttons = view.querySelectorAll('.flow-tabs button')
    assert.deepEqual(buttons.map(button=>button.dataset.open),['messages','worker','sandbox','pg','redis','oss','window'])
    assert.deepEqual([...view.innerHTML.matchAll(/data-open="[^"]+">([^<]+)/g)].map(([,label])=>label),
      ['Message 列表','Worker','沙箱','PG','Redis','OSS','窗口'])
    assert.equal(buttons[0].attributes.get('aria-pressed'),'true')
    assert.doesNotMatch(view.innerHTML,/时间轴|读写方向|记忆与 Skills/)
    assert.equal(view.slot('debug').href,'#debug/'+id)
    assert.equal(view.slot('back').href,'#run='+id)
    assert.doesNotMatch(view.slot('run').innerHTML,/menu-secret|<img/)
    const detail = view.slot('detail')
    assert.match(detail.slot('messages').innerHTML,/submitted &lt;img/)
    assert.match(detail.slot('step-detail').innerHTML,/compiled &lt;img/)
    assert.match(detail.slot('step-detail').innerHTML,/缓存命中 98 Token/)
    assert.match(detail.slot('step-detail').innerHTML,/思考 34 Token/)
    assert.match(detail.slot('step-detail').innerHTML,/9001/)
    assert.doesNotMatch(detail.slot('step-detail').innerHTML,/tool-secret|nested-secret|123456|<img|submitted/)
    const step = detail.slot('step')
    assert.equal(step.value,'2')
    step.value='1'
    step.onchange!({target:step})
    await setImmediate()
    assert.match(detail.slot('step-detail').innerHTML,/first request/)
    assert.match(detail.slot('step-detail').innerHTML,/缓存命中 0 Token/)
    assert.match(detail.slot('step-detail').innerHTML,/思考 0 Token/)

    buttons[1].onclick!()
    assert.match(detail.slot('worker').innerHTML,/租约截止/)
    assert.match(detail.slot('worker').innerHTML, /lease v1/)
    assert.doesNotMatch(detail.slot('worker').innerHTML,/<img/)
    buttons[2].onclick!()
    await setImmediate()
    assert.match(detail.firstChild.innerHTML,/sandbox-1/)
    buttons[5].onclick!()
    await setImmediate()
    assert.match(detail.firstChild.innerHTML,/本地文件系统/)
    assert.match(detail.firstChild.innerHTML, /checkpoints\/current/)
    buttons[0].onclick!()
    assert.equal(detail.slot('step').value,'1')
    assert.equal(hashes.at(-1),'#flow/'+id+'/messages')
    assert.equal(calls.filter(url=>url===path+'/flow').length,1)
    assert.equal(schedule.mock.callCount(),1)
    t.mock.timers.tick(2500)
    await setImmediate()
    assert.equal(calls.filter(url=>url===path+'/flow').length,2)
    view.slot('auto').checked = false
    view.slot('auto').onchange!({target:view.slot('auto')})
    t.mock.timers.tick(5000)
    assert.equal(calls.filter(url=>url===path+'/flow').length,2)
  } finally {
    for (const key of ['document','history','location']) Reflect.deleteProperty(globalThis,key)
  }
})

test('old context links open the Window using PG budgets without requesting the model message snapshot',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  Object.assign(globalThis,{document:{activeElement:null,createElement:()=>new Element()}})
  const view = new Element()
  const stat = { step: 2, outcome: 'answer', input_tokens: 120, output_tokens: 0,
    budget_report: { window: 8192, before: 6000, after: 2000, limit: 5500, trigger: 4900, triggerPercent: 90, strategy: 'summary' } }
  const calls: string[] = []
  try {
    await flowPanel(view,async (url:string)=>{
      calls.push(url)
      if (url==='/runs') return []
      if (url===path+'/flow') return data
      if (url===path) return {id,model:'test-model',usage:[stat]}
      assert.fail(url)
    },id,'context')
    await setImmediate()
    assert.equal(view.querySelector('[data-open="window"]')?.attributes.get('aria-pressed'),'true')
    const window = view.slot('detail').firstChild
    assert.match(window.innerHTML,/上下文窗口/)
    assert.match(window.innerHTML,/预算模拟/)
    const output = window.querySelector('[data-cx-step-detail]')
    assert.match(output?.innerHTML ?? '',/窗口与输入估算/)
    assert.match(output?.innerHTML ?? '',/压缩为摘要/)
    assert.doesNotMatch(output?.innerHTML ?? '',/编译后的消息/)
    assert.deepEqual(calls,['/runs',path+'/flow',path])
  } finally {
    Reflect.deleteProperty(globalThis,'document')
  }
})
