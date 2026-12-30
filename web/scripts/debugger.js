import { stage } from './debug-scene.js'
import { safeContextText } from './context-view.js'
import { names, states, phases, title, breakable, origin, describe, pathsFor, variables, repeated } from './debug-data.js'

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const option=(key,value)=>'<option value="'+esc(key)+'">'+esc(value)+'</option>'
const entries=values=>Object.entries(values).map(([key,value])=>option(key,value)).join('')
const compact=v=>v===undefined?'—':v===null?'空':typeof v==='string'?v:JSON.stringify(v)
const raw=value=>'<pre>'+esc(JSON.stringify(value,null,2))+'</pre>'
const metric=(label,value)=>'<div><small>'+esc(label)+'</small><b>'+esc(value??'—')+'</b></div>'
const clock=value=>new Date(value).toLocaleTimeString('zh-CN',{hour12:false})
const stopped=state=>['done','cancelled','failed'].includes(state)
const watchDefaults = [
  'loopState.stepsUsed', 'loopState.toolHistory.length', 'loopState.pendingToolCall', 'prior',
  'recent.length', 'matches', '连续相同提议', 'blocked', 'repeatedResults', 'loopState.stopResult.reason',
]
const hints = {
  连续相同提议: '含本次，按末尾匹配数计算',
  prior: '需要比较的历史调用次数',
  matches: '逐项签名比较',
  blocked: '本次是否拦截',
  repeatedResults: '连续无新证据次数',
  distinctResults: '不同结果数',
  candidate: '本次规范化签名',
}
const sourcePaths = {
  runtime: 'src/core/runtime.ts',
  context: 'src/core/context.ts',
  model: 'src/llm/model.ts',
  db: 'src/infra/db.ts',
  worker: 'src/worker/worker.ts',
}
const labels = {
  claim: '领取任务', step_reserved: '预留步骤', model: '模型决策', tool: '工具回执',
  session_head_advanced: '发布工作区', requeued: '重新入队',
  'flow.worker.objects.read': '读取检查点', 'flow.worker.objects.write': '写入检查点', 'flow.api.objects.read': '审批读取',
}
const caption=f=>f.legacy?(labels[f.phase]??title(f.phase)):title(f.phase)
const lineLabel=(f,i)=>(i+1)+' · '+(f.step?'第 '+f.step+' 步 / ':'')+caption(f)

function tree(key,value,level=0) {
  if(value===undefined) return ''
  if(value===null || typeof value!=='object') return '<div><span>'+esc(key)+'</span> <code>'+esc(compact(value))+'</code></div>'
  const data=Object.entries(value)
  const size=Array.isArray(value)?'['+data.length+']':'{'+data.length+'}'
  return '<details '+(level<1?'open':'')+'><summary>'+esc(key)+' <small>'+size+'</small></summary>'+
    data.map(([name,entry])=>tree(name,entry,level+1)).join('')+'</details>'
}

const layout=`
  <div class="db-top"><h1>三维调试</h1><select data-d="runs" aria-label="切换运行"></select>
    <a data-d="chat" class="link">返回对话 ↗</a><a data-d="flow" class="link">运行透视 ↗</a></div>
  <div class="db-ids" data-d="ids"></div>
  <div class="db-commands"><strong data-d="live" role="status"></strong><span data-d="hint"></span>
    <button data-d="pause">下一安全点暂停</button><button data-d="step">执行一步</button>
    <button data-d="continue" class="primary">继续运行</button><a class="link" data-d="action" hidden></a>
  </div>
  <p data-d="warn" class="error" role="alert"></p>
  <div class="db-stats" data-d="metrics"></div>
  <div class="db-main">
    <section class="db-scene">
      <div class="db-head"><b data-d="position"></b><small>点实体或连线 · 拖动旋转</small><button data-d="reset">复位</button></div>
      <canvas data-d="scene" aria-label="运行拓扑。可通过传输列表和实体下拉框查看相同数据"></canvas>
      <div class="db-copy"><h2 data-d="caption"></h2><p data-d="explain"></p></div>
    </section>
    <section class="db-packets">
      <div class="db-head"><h2>传输数据</h2><small data-d="time"></small></div>
      <div data-d="paths"></div><div data-d="packet" class="db-body"></div>
    </section>
  </div>
  <section class="db-player">
    <div class="db-top"><b data-d="number"></b><input aria-label="回放位置" data-d="seek" type="range" min="0" step="1"></div>
    <div class="db-top"><button data-d="start">↺ 起点</button><button data-d="prev">← 上一帧</button>
      <button data-d="play" class="primary">▶ 回放</button><button data-d="next">下一帧 →</button>
      <button data-d="jump">到断点</button><button data-d="follow">跟随最新</button>
      <select data-d="frames" aria-label="选择调试帧"></select></div>
  </section>
  <div class="db-split">
    <section><div class="db-head"><h2>监视变量</h2><select data-d="watch" aria-label="添加监视变量"></select></div>
      <div class="db-body" data-d="locals"></div><small>点变量定位代码。高亮表示值有变化，— 表示该帧缺少此值。</small></section>
    <section><div class="db-head"><h2>实体数据</h2><select data-d="entity" aria-label="选择实体"></select></div>
      <div class="db-body db-tree" data-d="tree"></div></section>
  </div>
  <section class="db-source">
    <div class="db-head"><h2 data-d="file">对应源码</h2><button data-d="return" hidden>返回当前帧</button><small data-d="line"></small></div>
    <div class="db-body" data-d="source" tabindex="0"></div>
    <div class="db-breaks" data-d="breaks"></div>
    <small>点行号或上方按钮切换断点。只能在这七处暂停 Worker。回放只读取记录，不执行工具。源码来自当前安装版本。</small>
  </section>`

export async function debugPanel(view,api,selected) {
  const runs=await api('/runs')
  const id=selected||runs[0]?.id
  if(!id) {
    view.innerHTML='<h1>三维调试</h1><p>暂无记录。在 <a class="link" href="#runs">Agent 对话</a> 中选择「三维调试 · 首步暂停」，发送消息即可开始。</p>'
    return
  }
  const path='/runs/'+encodeURIComponent(id)
  const endpoint=path+'/debug'
  const [sources,initial]=await Promise.all([api('/debug/sources'),api(endpoint)])
  if(!view.isConnected) return
  const { run, database, storageBackend } = initial
  const labels = {
    ...names,
    pg: database === 'pglite' ? 'PGlite · 账本' : 'PostgreSQL',
    objects: storageBackend === 'local' ? '对象 · 本地文件' : storageBackend === 'oss' ? 'OSS' : 'S3',
    redis: initial.redis ? 'Redis' : 'Redis · 未连接',
  }
  view.className='db-view'
  view.innerHTML=layout
  const el=name=>view.querySelector('[data-d="'+name+'"]')
  const put=(key,value)=>{el(key).textContent=value}
  const on=(key,fn)=>{el(key).onclick=fn}
  const error=e=>put('warn',e.message)
  const choices=runs.some(r=>r.id===id)?runs:[run,...runs]
  el('runs').innerHTML=choices.map(r=>option(r.id,safeContextText(r.task,58)+' · '+r.id.slice(0,8))).join('')
  el('runs').value=id
  el('runs').onchange=e=>{location.hash='debug/'+e.target.value}
  el('chat').href=el('action').href='#run='+id
  el('flow').href='#flow/'+id
  put('ids','Session  '+(run.sessionId??'无')+'   /   Run  '+run.id+'   /   '+run.model)
  el('entity').innerHTML=entries(labels)

  let data,frames=[],cursor=-1,current,previous,entity='worker',wires=[],wire=-1
  let poll,play,following=true,disposed=false,serial=0,renderId=0,treeId=0,busy=false
  const watched=new Set(watchDefaults)
  const cache=new Map()
  const breakpoints = new Set(initial.control.breakpoints)
  const alive=()=>!disposed && view.isConnected
  const map=stage(el('scene'),choose,pick,labels)
  on('reset',()=>map.reset())
  el('entity').onchange=e=>choose(e.target.value)
  function load(f) {
    if(!f || f.legacy) return f
    if(!cache.has(f.seq)) {
      if(cache.size>=24) cache.delete(cache.keys().next().value)
      cache.set(f.seq,api(endpoint+'?frame='+f.seq).catch(e=>{cache.delete(f.seq);throw e}))
    }
    return cache.get(f.seq)
  }

  function pick(index) {
    if(!current) return
    wire=index
    const selected=wires[wire]
    el('paths').innerHTML=wires.map((w,i)=>`<button data-wire="${i}" aria-pressed="${wire===i}">
      <b>${i+1}</b> ${esc(labels[w.a])} → ${esc(labels[w.b])}<small>${esc(w.short)}</small></button>`).join('')
    const note=selected?.query?'当前查询结果 · 不属于历史执行帧':current.payload?.truncated?'已脱敏 · 大字段已截断':'已脱敏 · 仅展示已采集字段'
    el('packet').innerHTML=selected?'<small>'+note+'</small>'+raw(selected.data):
      '<small>此轮仅保留事件，未采集传输报文。</small>'+raw(current)
    el('packet').scrollTop=0
    map.draw(entity,wires,wire)
  }
  el('paths').onclick=e=>{
    const row=e.target.closest('button[data-wire]')
    if(row) pick(Number(row.dataset.wire))
  }

  async function choose(key,manual=true) {
    if(!current) return
    const version=++treeId
    entity=key
    el('entity').value=key
    if(wires.at(-1)?.query) {
      wires.pop()
      pick(wires.length?0:-1)
    } else map.draw(entity,wires,wire)
    const { phase, lease_version: leaseVersion, step, seq, at, status, checkpoint_path: checkpointPath, payload } = current
    const s = payload?.state ?? {}
    const { run, settings, leases } = data
    const lease = leases.find(item => item.lease_version === leaseVersion)
    const info = { seq, phase, leaseVersion, step, at, status, checkpointPath }
    let detail, scope = '当前帧'
    put('tree', '正在读取…')
    try {
      if (['memory', 'pg', 'redis', 'sandbox', 'objects'].includes(key)) {
        const kind = key === 'memory' ? 'guidance' : key
        const usePath = kind === 'objects' && checkpointPath
        const query = '?kind=' + kind + (usePath ? '&objectPath=' + encodeURIComponent(checkpointPath) : '')
        const res = await api(path + '/inspect' + query)
        if (version !== treeId || !alive()) return
        if (manual && ['pg', 'objects', 'redis'].includes(key) && (key !== 'redis' || res.status === 'read')) {
          wires.push({ a: key, b: 'api', query: true, short: '实时查询', data: usePath ? res.object : res })
          pick(wires.length - 1)
        }
        scope = usePath ? '该帧的检查点' : key === 'memory' ? '开局资料与已提交调用' : '当前存储快照'
        detail = usePath ? res.object : key === 'memory' ? res.value : key === 'sandbox' ? { lease, frame: s.input ? { input: s.input, output: s.output } : undefined, workspace: res } : res
      } else if (key === 'worker') {
        detail = { ...info, locals: s, leaseRecord: lease }
      } else if (key === 'api') {
        detail = { session_id: run.sessionId, run_id: run.id, task: run.task, frame: info, approvalAllowed: payload?.approvalAllowed, approvalId: payload?.approvalId }
      } else if (key === 'tools') {
        detail = {
          enabledTools: settings.enabledTools, askTools: settings.askTools, permission: settings.permission,
          pendingToolCall: s.pendingToolCall, call: s.call, enabled: s.enabled, ask: s.ask, approvalAllowed: s.approvalAllowed, result: s.result,
        }
      } else {
        const accept = { guard: ['check-repeat-call'], llm: ['request', 'response'], model: ['context', 'request', 'response'], context: ['context'] }[key]
        const found = frames.slice(0, cursor + 1).findLast(f => !f.legacy && f.step === step && accept.includes(f.phase))
        const observed = found && (await load(found))?.payload.state
        scope = found ? '第 ' + step + ' 步 · ' + title(found.phase) : '此步尚无对应记录'
        detail = key === 'guard' ? {
          repeatLimit: settings.repeatLimit, stallLimit: settings.stallLimit,
          repeatedResults: s.repeatedResults, distinctResults: s.distinctResults, comparison: observed,
        } : key === 'context' ? observed :
          { configured: run.model, routeTry: observed?.routeTry, packet: observed?.packet, report: observed?.report }
      }
      if(version!==treeId || !alive()) return
      el('tree').innerHTML='<small>'+esc(scope)+'</small>'+tree(labels[key],detail??null)
      el('tree').scrollTop=0
    } catch {
      if(version===treeId && alive()) put('tree','该记录不可读取，旧检查点可能已回收。')
    }
  }

  function drawWatch() {
    const locals=variables(current,data.settings)
    const prior=previous?variables(previous,data.settings):{}
    el('watch').innerHTML=option('','＋ 添加监视')+Object.keys(locals).filter(k=>!watched.has(k)).map(k=>option(k,k)).join('')
    el('locals').innerHTML=Array.from(watched,key=>{
      const value=compact(locals[key]),before=compact(prior[key])
      const change=previous && value!==before
      return `<div class="db-var ${change?'changed':''}"><span>${!current.legacy && origin(sources,'',key).line>=0?'<button data-ref="'+esc(key)+'">'+esc(key)+'</button>':esc(key)}${hints[key]?'<small>'+esc(hints[key])+'</small>':''}</span>
        <span>${change?'<s title="'+esc(before)+'">'+esc(before)+'</s>':''}<b title="${esc(value)}">${esc(value)}</b></span>
        <button data-remove="${esc(key)}" aria-label="移除 ${esc(key)}">×</button></div>`
    }).join('')
  }
  el('locals').onclick=e=>{
    if(e.target.dataset.ref) {drawSource(e.target.dataset.ref);drawPoints();return}
    const key=e.target.closest('[data-remove]')?.dataset.remove
    if(key) { watched.delete(key);drawWatch() }
  }
  el('watch').onchange=e=>{if(e.target.value) {watched.add(e.target.value);drawWatch()}}
  function drawPoints() {
    el('breaks').innerHTML = '<b>断点</b>' + breakable.map(key => `<button data-point="${key}" aria-pressed="${breakpoints.has(key)}" ${busy ? 'disabled' : ''}>${esc(title(key))}</button>`).join('')
    for (const b of el('source').querySelectorAll('button[data-point]')) {
      b.setAttribute('aria-pressed', String(breakpoints.has(b.dataset.point)))
      b.disabled = busy
    }
    el('jump').disabled = !frames.slice(cursor + 1).some(f => !f.legacy && breakpoints.has(f.phase))
  }
  function drawSource(variable) {
    const box = el('source')
    const { file, lines, line } = origin(sources, current.legacy ? '' : current.phase, variable)
    put('file', file ? (sourcePaths[file] ?? 'src/' + file + '.ts') + (variable ? ' · ' + variable : '') : '对应源码')
    el('return').hidden = !variable
    put('line', line < 0 ? '没有行号记录' : '第 ' + (line + 1) + ' 行')
    if (line < 0) { put('source', '未采集该执行位置。'); return }
    const stops = new Map(breakable.map(key => [origin(sources, key).line, key]))
    const locals = variables(current, data.settings)
    const code = lines.map((value, i) => {
      const point = file === 'runtime' && stops.get(i)
      const gutter = point ? `<button data-point="${point}" title="切换断点 · ${title(point)}">${i + 1}</button>` : '<span>' + (i + 1) + '</span>'
      const content = esc(value).replace(/\b[A-Za-z]+(?:\.[A-Za-z]+)*\b/g, word =>
        Object.hasOwn(locals, word) ? `<button data-pin="${word}" title="监视 ${word}">${word}</button>` : word)
      return '<div ' + (i === line ? 'class="db-line"' : '') + '>' + gutter + '<code>' + content + '</code></div>'
    })
    box.innerHTML = code.join('')
    const highlighted = box.querySelector('.db-line')
    box.scrollTop = highlighted.offsetTop - (box.clientHeight - highlighted.offsetHeight) / 2
    box.scrollLeft = 0
  }
  on('return', () => { drawSource(); drawPoints() })
  el('source').onclick = el('breaks').onclick = e => {
    const { point, pin } = e.target.dataset
    if (pin) { watched.add(pin); drawWatch() }
    if (point && !busy) {
      if (breakpoints.has(point)) breakpoints.delete(point)
      else breakpoints.add(point)
      drawPoints()
      if (data.run.active) void send('breakpoints')
    }
  }

  function controls() {
    const { run, control } = data
    const held = control.pausedFrameSeq != null
    const live = run.active && !busy
    put('live', held ? 'Worker 暂停中' : states[run.status] ?? run.status)
    put('hint', held ? '停在第 ' + (frames.findIndex(f => !f.legacy && f.seq === control.pausedFrameSeq) + 1) + ' 帧 · ' +
      Math.max(0, Math.ceil((Date.parse(control.expiresAt) - Date.now()) / 1000)) + ' 秒后自动继续' :
      control.pauseAtNextBreakpoint ? '已请求暂停，等待下一个安全点' : data.legacy ? '旧任务只保留事件。新建任务可查看局部变量和报文。' :
      run.active ? '下方时间轴只控制回放' : '第 ' + run.stepsUsed + ' 步 · ' + (stopped(run.status) ? '可逐帧回放' : '等待下一次状态变更'))
    el('step').hidden = !held
    el('step').disabled = !live
    el('continue').hidden = !held && !control.pauseAtNextBreakpoint
    el('continue').disabled = !live
    el('pause').hidden = !run.active || held || control.pauseAtNextBreakpoint
    el('pause').disabled = !live
    el('action').hidden = !['waiting', 'paused'].includes(run.status)
    put('action', run.status === 'waiting' ? '去审批 ↗' : '去对话页恢复 ↗')
  }
  function player() {
    el('start').disabled=el('prev').disabled=cursor<=0
    el('next').disabled=cursor===frames.length-1
    el('play').disabled=frames.length<2
    put('play',play?'Ⅱ 暂停回放':'▶ 回放')
    el('follow').setAttribute('aria-pressed',String(following))
    el('seek').max=frames.length-1
    el('seek').value=el('frames').value=cursor
    put('number',(cursor+1)+' / '+frames.length)
    drawPoints()
  }

  async function show(index) {
    if(!frames.length) return
    cursor=Math.max(0,Math.min(index,frames.length-1))
    const version=++renderId
    player()
    try {
      const pair=await Promise.all([load(frames[cursor]),load(frames[cursor-1])])
      if(!alive() || version!==renderId) return
      ;[current,previous]=pair
      const { step, phase, lease_version: leaseVersion, at, payload, legacy } = current
      const s = payload?.state
      const toolCount = s?.toolHistoryCount ?? frames.slice(0, cursor + 1).findLast(f => f.tool_history_count != null)?.tool_history_count
      el('metrics').innerHTML = metric('决策步数 · Step', step == null ? '—' : step + ' / ' + data.settings.maxSteps) +
        metric('已提交工具 · Tools', toolCount) +
        metric('租约版本 · Lease', leaseVersion == null ? '—' : 'v' + leaseVersion) +
        metric('连续相同提议', Array.isArray(s?.matches) ? repeated(s.matches) + ' / ' + data.settings.repeatLimit : '—') +
        metric('连续无新证据', s?.repeatedResults == null ? '—' : s.repeatedResults + ' / ' + data.settings.stallLimit)
      put('time',clock(at))
      put('caption',caption(current))
      put('position',(legacy?'历史事件':following?'最新':'回放')+'  /  '+phase)
      put('explain',describe(current,run))
      wires=pathsFor(current,run)
      entity=phases[phase]?.[1]??'worker'
      pick(wires.length?0:-1)
      void choose(entity,false)
      drawWatch()
      drawSource()
      drawPoints()
    } catch(e) { if(version===renderId && alive()) error(e) }
  }
  function halt() { clearInterval(play);play=undefined }
  function seek(index,follow=false) {
    halt()
    following=follow
    void show(index)
  }
  on('start',()=>seek(0))
  on('prev',()=>seek(cursor-1))
  on('next',()=>seek(cursor+1))
  on('follow',()=>seek(frames.length-1,true))
  on('jump', () => seek(frames.findIndex((f, i) => i > cursor && !f.legacy && breakpoints.has(f.phase))))
  el('seek').oninput = el('frames').onchange = e => seek(Number(e.target.value))
  on('play', () => {
    if (play) { halt(); player(); return }
    following = false
    if (cursor >= frames.length - 1) void show(0)
    play = setInterval(() => {
      const next = cursor + 1
      if (next >= frames.length - 1 || breakpoints.has(frames[next]?.phase)) halt()
      void show(next)
    }, 1400)
    player()
  })
  function keyboard(e) {
    if (!current || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.target.closest('button,a,input,summary,select,textarea,[tabindex]')) return
    const key = ({ ArrowLeft: 'prev', ArrowRight: 'next', ' ': 'play' })[e.key]
    if (key) { e.preventDefault(); el(key).click() }
  }
  window.addEventListener('keydown', keyboard)

  async function send(action) {
    if (busy || !data.run.active) return
    if (action !== 'breakpoints') seek(frames.length - 1, true)
    busy = true
    controls()
    drawPoints()
    put('warn', '')
    const { run, control } = data
    try {
      await api(endpoint, {
        leaseVersion: run.leaseVersion,
        pausedFrameSeq: control.pausedFrameSeq,
        action,
        breakpoints: [...breakpoints],
      })
    } catch (e) { if (alive()) error(e) }
    finally { busy = false; if (alive()) void refresh() }
  }
  for (const key of ['step', 'continue', 'pause']) on(key, () => send(key))

  async function refresh(input) {
    const request = ++serial
    clearTimeout(poll)
    try {
      const after = frames.at(-1)?.legacy ? 0 : frames.at(-1)?.seq ?? 0
      const page = input ?? await api(endpoint + '?after=' + after)
      if (!alive() || serial !== request) return
      const changed = page.frames.length || !data || data.legacy !== page.legacy
      data = page
      if (page.legacy) {
        frames = page.events.filter(e => e.seq).map(e => ({ ...e, phase: e.kind, legacy: true }))
      } else if (page.frames.length) {
        if (frames[0]?.legacy) frames = []
        frames.push(...page.frames)
      }
      if (!busy && page.run.active) {
        breakpoints.clear()
        for (const key of page.control.breakpoints) breakpoints.add(key)
      }
      controls()
      if(!frames.length) {put('warn','暂无调试记录。');return}
      if(changed) {
        el('frames').innerHTML=frames.map((f,i)=>option(i,lineLabel(f,i))).join('')
        if(following || cursor<0 || cursor>=frames.length) await show(frames.length-1)
      }
      player()
    } catch(e) { if(alive() && serial===request) error(e) }
    finally {
      if(alive() && serial===request && (!data || data.frames.length===512 || !stopped(data.run.status))) {
        poll=setTimeout(()=>void refresh(),data?.frames.length===512?0:data?.run.active?650:1800)
      }
    }
  }
  void refresh(initial)
  return ()=>{disposed=true;clearTimeout(poll);halt();window.removeEventListener('keydown',keyboard);map.destroy()}
}
