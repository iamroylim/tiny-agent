import { flowPanel } from './flow.js'
import { guidePanel } from './guide.js'
import { memoryPanel } from './memory.js'
import { runtimePanel } from './runtime.js'
import { renderTrace } from './trace.js'
const $ = id => document.getElementById(id)
const root = $('studio')
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const when = value => new Date(value).toLocaleString('zh-CN', { hour12:false })
const heading = (title, info) => '<div class="intro"><h1>' + title + '</h1><p class="muted">' + info + '</p></div>'
const states = { queued:'排队', running:'运行中', waiting:'待审批', paused:'已打断', failed:'失败', done:'已结束', cancelled:'取消' }
const table = (head, body) => `<div class="sheet"><table><thead><tr>${head.map(h=>'<th>'+esc(h)+'</th>').join('')}</tr></thead><tbody>${body}</tbody></table></div>`
async function api(path, body, headers, signal) {
  const options = { cache:'no-store',signal }
  if (body !== undefined) Object.assign(options,{
    method:'POST', headers:{'Content-Type':'application/json', ...headers}, body:JSON.stringify(body),
  })
  const res = await fetch(path,options)
  const data = await res.json().catch(()=>null)
  if (!res.ok) throw Object.assign(new Error(data?.error || `请求失败（HTTP ${res.status}）`),{status:res.status})
  if (data === null && body === undefined) throw new Error('服务端未返回 JSON 数据。')
  return data
}

let health, personalPage
function showModelState(state) {
  health=state
  document.querySelector('.rail a[href="#personal"]').hidden=!state.personal
  $('connection').dataset.agentReady=String(!!state.agentReady)
  $('connection').classList.toggle('unavailable',!state.agentReady)
  personalPage?.setModelState(state)
  window.dispatchEvent(new CustomEvent('modelstate',{detail:state}))
}
async function system() {
  try {
    const h = await api('/health')
    $('connection').textContent = h.model === 'offline' ? '未配置模型' : h.model + (h.agentReady ? '' : ' · 不可用')
    showModelState(h)
    $('infra').textContent = h.database === 'lab' ? 'PGlite · 本地文件\n'+(h.redis?'Redis 在线':'单机实验室') :
      'PostgreSQL · ' + (h.database==='oss'?'OSS':'S3') + '\nRedis ' + (h.redis ? '在线' : '降级 · PG 扫描')
  } catch { $('connection').textContent = '服务离线'; showModelState({agentReady:false}) }
}

async function traces(view, id) {
  if (id) {
    const trace = await api('/traces/' + encodeURIComponent(id))
    view.innerHTML = `<div class="row toolbar"><a class="link" href="#traces">← 所有 Trace</a>
      <a class="link" href="${trace.source==='agent'?'#run='+trace.id:'#eval/'+trace.batch}">${trace.source==='agent'?'返回任务':'查看评测'} ↗</a></div><div></div>`
    renderTrace(view.lastElementChild, trace)
    return
  }
  const rows = await api('/traces')
  view.innerHTML = heading('Tiny Langfuse','最近 100 条记录。选择一次运行，检查调用顺序、输入输出、耗时和评分。') +
    '<div class="tools"><input id="search" placeholder="搜索任务、模型或 Trace ID"><select id="filter"><option value="">全部来源</option><option value="agent">Agent</option><option value="eval">评测</option></select></div><div></div>'
  function draw() {
    const found = rows.filter(r => (!rf.value || rf.value===r.source) &&
      [r.id,r.task,r.model].join(' ').toLowerCase().includes(q.value.toLowerCase()))
    view.lastElementChild.innerHTML = found.length ? table(['任务 / Trace','来源','模型','状态','调用耗时','Token','评分','开始时间'],
      found.map(r=>`<tr><td><a class="link" href="#traces/${r.id}"><div class="title">${esc(r.task)}</div><small>${r.id.slice(0,8)} · ${r.spans} 条观测</small></a></td>
      <td>${r.source==='agent'?'Agent':'评测'}</td><td><code>${esc(r.model)}</code></td>
      <td><span class="tag" data-state="${r.status}">${states[r.status]}</span></td><td>${r.active_ms==null?'—':r.active_ms+' ms'}</td>
      <td>${r.tokens??'—'}</td><td>${Object.entries(r.scores||{}).map(([k,v])=>esc(k)+' '+Number(v).toFixed(2)).join('<br>')||'—'}</td>
      <td><small>${when(r.created_at)}</small></td></tr>`).join('')) : '<p>没有匹配记录。<a class="link" href="#runs">运行任务</a> 或 <a class="link" href="#eval">创建评测</a></p>'
  }
  const q=view.querySelector('#search'), rf=view.querySelector('#filter')
  q.oninput=draw; rf.onchange=draw; draw()
}

function matrix(batch) {
  const labels = [...new Set(batch.cells.map(c => c.label))]
  const providers = [...new Set(batch.cells.map(c => c.provider))]
  const tests = [...new Set(batch.cells.map(c => c.test))]
  const passed = batch.cells.filter(c=>c.grade.pass).length
  const body = tests.map(test => '<tr><th class="case" colspan="'+(labels.length+1)+'">'+esc(test)+'</th></tr>'+
    providers.map(provider=>'<tr><td><code>'+esc(provider)+'</code></td>'+labels.map(label=>{
      const c=batch.cells.find(x=>x.test===test && x.label===label && x.provider===provider)
      if (!c) return '<td>—</td>'
      const g = c.grade
      return `<td><a class="${g.pass?'pass':'fail'}" href="#traces/${c.id}"><b>${g.pass?'通过':'未通过'} · ${g.score.toFixed(2)} ↗</b><pre>${esc(c.output)}</pre>${g.results.map(r=>(r.pass?'✓ ':'× ')+esc(r.type)).join('<br>')}</a></td>`
    }).join('')+'</tr>').join('')).join('')
  return `<h2>${passed} / ${batch.cells.length} 全部断言通过</h2><p class="muted">每行是一个提供商，每列是一种提示。选择结果查看断言详情。</p>`+
    table(['提供商',...labels],body)
}

async function evaluations(view,id) {
  const { sample, batches } = await api('/batches')
  const selected=id || batches[0]?.id
  const batch=selected && await api('/batches/'+encodeURIComponent(selected))
  view.innerHTML=heading('Tiny Promptfoo','比较提示词与提供商。示例只做回显和大写转换，便于判断断言是否生效。')+
    `<div class="pair"><form class="panel"><div class="row"><h2>评测配置</h2><button type="button" id="reset">加载示例</button></div>
      <textarea id="yaml" aria-label="YAML" spellcheck="false" maxlength="12000"></textarea>
      <button class="primary" id="evaluate">运行评测</button><p class="error" role="alert"></p>
      <small>每次最多 24 格。local 使用服务端选定的对话模型，评测不执行工具。</small></form>
      <div class="stack"><div class="row"><h2>结果矩阵</h2><select aria-label="批次" id="batch">${batches.map(b=>`<option value="${b.id}" ${selected===b.id?'selected':''}>${when(b.created_at)} · ${b.passed}/${b.total}</option>`).join('')}</select></div>
      ${batch?matrix(batch):'<p class="muted">运行示例，比较两种模板在两种输出方式下的表现。</p>'}</div></div>`
  const form=view.querySelector('form'), yaml=view.querySelector('#yaml')
  yaml.value=batch?.config??sample
  view.querySelector('#reset').onclick=()=>{yaml.value=sample}
  view.querySelector('#batch').onchange=e=>{ location.hash='#eval/'+e.target.value }
  form.onsubmit=async e=>{
    e.preventDefault()
    const button=form.querySelector('.primary')
    button.disabled=true; button.textContent='评测中…'
    try {
      const result=await api('/batches',{config:yaml.value})
      if (view.isConnected) location.hash='#eval/'+result.id
    } catch(error) {form.querySelector('.error').textContent=error.message}
    finally {button.disabled=false; button.textContent='运行评测'}
  }
}

async function library(view) {
  const [{prompts, docs}, note]=await Promise.all([api('/library'), api('/memory')])
  view.innerHTML=heading('提示与知识','项目提示会拼到用户任务前。要改发送给模型的系统提示词，请打开「运行配置」。新任务固定当前版本、项目便签和最多三条资料。')+
    `<div class="pair"><div class="stack"><form class="panel" id="prompts"><h2>项目提示 · v${prompts[0].version}</h2>
      <textarea name="text" required maxlength="2000">${esc(prompts[0].text)}</textarea><button>保存新版本</button>
      <details><summary>版本历史</summary>${prompts.map(p=>'<p>v'+p.version+'　'+esc(p.text)+'</p>').join('')}</details></form>
      <form class="panel" id="note"><h2>项目便签 · 修订 ${note.revision}</h2>
      <textarea name="note" maxlength="1000" placeholder="清空后保存即可遗忘">${esc(note.note)}</textarea><button>保存便签</button></form></div>
    <div class="stack"><form class="panel" id="docs"><h2>知识库</h2><input required name="title" maxlength="160" placeholder="资料标题">
    <textarea required name="text" maxlength="4000" placeholder="资料先存为草稿，确认后才进入检索"></textarea><button>添加草稿</button></form>
    <div class="panel"><h2>检索预览</h2><form id="query"><input name="query" placeholder="例如 sum.js 的加法" required maxlength="2000"><button>检索</button></form><div id="matches"></div>
    ${docs.map(d=>`<div class="source-text"><div class="row"><b>#${d.id}　${esc(d.title)}</b>${d.approved?'<small>已确认</small>':'<button data-approve="'+d.id+'">确认收录</button>'}</div><p>${esc(d.text)}</p></div>`).join('')}</div></div></div>`
  async function save(path, data) {
    try {await api(path,data); if(view.isConnected) await library(view)} catch(e){alert(e.message)}
  }
  view.querySelectorAll('form').forEach(f=>f.onsubmit=async e=>{
    e.preventDefault()
    const data=Object.fromEntries(new FormData(f))
    if (f.id==='query') {
      let hits
      try { hits=await api('/library/retrieve',data) } catch (error) { view.querySelector('#matches').textContent=error.message; return }
      view.querySelector('#matches').textContent=hits.map(d=>'#'+d.id+' '+d.title+' · 命中 '+d.score+' 词').join(' / ')||'暂无匹配资料'
    } else if(f.id==='note') await save('/memory',{...data,revision:note.revision})
    else await save('/library/'+f.id,data)
  })
  view.querySelectorAll('[data-approve]').forEach(b=>b.onclick=()=>save('/library/approve',{id:Number(b.dataset.approve)}))
}

let dispose
function markPage(section) {
  document.querySelectorAll('.rail a').forEach(a=>{
    a.classList.toggle('on',a.hash==='#'+section)
    if(a.classList.contains('on')) $('crumb').textContent='工作空间　 /　'+a.textContent
  })
}
async function navigate() {
  dispose?.()
  dispose=undefined
  personalPage=undefined
  const [route,id,tab]=location.hash.slice(1).split('/')
  const part=route==='context'?'flow':route
  const pages={debug:async (view,id)=>{
    const {debugPanel}=await import('./debugger.js')
    if (view.isConnected) {
      const cleanup=await debugPanel(view,api,id)
      if (view.isConnected) dispose=cleanup
      else cleanup?.()
    }
  },flow:(view,id)=>flowPanel(view,api,id,route==='context'?'context':tab),
    learn:(view,id)=>guidePanel(view,api,id),traces,eval:evaluations,library,memory:view=>memoryPanel(view,api),runtime:view=>runtimePanel(view,api),
    personal:async view=>{
      const {personalPanel}=await import('./personal.js')
      if (!view.isConnected) return
      if (!document.getElementById('personal-style')) document.head.append(Object.assign(document.createElement('link'),
        {id:'personal-style',rel:'stylesheet',href:'/personal.css'}))
      personalPage=personalPanel(view,(path,body,headers)=>api(path,body,headers,AbortSignal.timeout(10000)))
      dispose=personalPage.dispose
      personalPage.setModelState(health)
      return personalPage.refresh()
    }}
  const section=Object.hasOwn(pages,part)?part:'runs'
  markPage(part==='exercise'?'exercise':section)
  const runs=section==='runs'
  $('workbench').hidden=!runs;root.hidden=runs
  $('reconnect').textContent=runs?'刷新并重连':'刷新'
  if (runs) { root.replaceChildren(); return }
  const view=document.createElement('div')
  root.replaceChildren(view)
  try { await pages[section](view,id) } catch (e) {view.textContent='读取失败 · '+e.message}
}
window.addEventListener('hashchange',navigate)
window.addEventListener('personalrun',()=>markPage('personal'))
$('reconnect').addEventListener('click',()=>{
  void system()
  if(personalPage) void personalPage.refresh()
  else if(!root.hidden) void navigate()
})
void system(); void navigate()
