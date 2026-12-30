const esc = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const raw = value => '<pre>'+esc(typeof value==='string'?value:JSON.stringify(value,null,2))+'</pre>'
const note = value => '<p class="flow-note">'+esc(value)+'</p>'
const fold = (title,value,open=false) => '<details '+(open?'open':'')+'><summary>'+esc(title)+'</summary>'+raw(value)+'</details>'
const statuses = {read:'读取成功',missing:'未找到',unavailable:'暂不可读',invalid:'格式不符','too-large':'数据超出读取上限',redacted:'内容已隐藏',absent:'暂无检查点'}
const tables = {
  runs: '任务与恢复指针', sessions: '会话与当前版本', run_events: '事件流水', model_calls: '模型决策与用量',
  run_leases: 'Worker 与租约', child_runs: '委派子任务', trace_spans: 'Trace 跨度', stored_objects: '对象登记', trace_scores: '评分',
  project_prompts: '项目提示', knowledge_docs: '关联文档', memory_evidence: '记忆证据',
  debug_frames: '调试帧', debug_controls: '断点与单步',
}
const sources = { local: '本地文件系统', oss: '阿里云 OSS', s3: 'S3 兼容存储' }
const actions = { files: '工作区文件', tools: '工具调用与回执', leases: '沙箱生命周期' }
const sandboxStates = {
  unbound: '当前租约尚未绑定沙箱', bound: '已绑定，关闭尚未记账', closed: '已确认关闭',
  'cleanup-unconfirmed': '历史绑定，关闭未获确认',
}
const field = (label, value) => '<div><dt>' + esc(label) + '</dt><dd>' + esc(value ?? '—') + '</dd></div>'
const facts = entries => '<dl class="flow-facts">' + entries.map(([label, value]) => field(label, value)).join('') + '</dl>'
const date = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
const button = (key, value, text, active = false) => '<button type="button" data-' + key + '="' + esc(value) + '" aria-pressed="' + active + '">' + esc(text) + '</button>'
const options = (values, value) => Object.entries(values).map(([k, v]) => '<option value="' + esc(k) + '" ' + (value === k ? 'selected' : '') + '>' + esc(v) + '</option>').join('')
const rowTitle = (r, n) => [n, r.kind || r.name || r.title || r.task?.slice?.(0, 48) || r.worker || r.object_path?.split?.('/').at(-1), r.step != null ? '第 ' + r.step + ' 步' : '', r.status || r.outcome].filter(Boolean).join(' · ')

function guidance({ value, status }) {
  const { project, note: memory, documents, calls, builtInSkills, enabled, ask } = value
  const skillList = [...(Array.isArray(project?.skills) ? project.skills : []), ...(Array.isArray(builtInSkills) ? builtInSkills : [])]
  const file = (f, label) => f?.path ? fold(f.path, f.text, true) : note('本轮没有保存 ' + label + '。')
  return `<h2>项目指令与记忆</h2>
    ${note('这里展示本轮开局时固定的项目资料。可在「Message 列表」核对每一步的模型输入。')}
    ${status !== 'read' ? note(statuses[status]) : ''}
    ${file(project?.instructions, 'AGENTS.md')}${file(project?.memory, 'MEMORY.md')}
    ${fold('项目便签 · runs.shared_note', memory || '未填写', !!memory)}
    ${fold('检索资料 · ' + (documents?.length ?? 0) + ' 条', documents, !!documents?.length)}
    <div class="flow-section"><h2>Skills · ${enabled ? ask ? '逐次审批' : '已启用' : '已关闭'}</h2>
    ${note('项目技能按开局版本读取。内置技能列出本机当前目录。用 /技能名 开始消息，或由模型调用 load_skill，实际调用见下方回执。')}
    ${skillList.map(s => fold((s.path ? '项目' : '内置') + ' · /' + s.name + ' · ' + s.description, s)).join('')}
    ${project?.diagnostics?.length ? fold('未载入的资料', project.diagnostics, true) : ''}
    ${fold('已经提交的 load_skill 回执 · ' + (calls?.length ?? 0) + ' 次', calls, !!calls?.length)}</div>`
}

function redis(data) {
  if (data.status !== 'read') return '<h2>Redis</h2>' + note(data.status === 'not-configured' ?
    '此环境未接入 Redis。本地开发模式（dev）可通过 TINY_DEV_REDIS 指定 redis-server 路径。此处不会用 PG 事件替代 Redis 记录。' :
    '当前无法读取 Redis。请检查服务及读取权限，工作进度仍可从 PG 恢复。')
  const ttl = data.ttl === -2 ? '键不存在' : data.ttl === -1 ? '无过期时间' : data.ttl + ' 秒'
  return `<h2>Redis Stream · 进度信号</h2>${note('单次运行独占一个 Stream。每次写入将过期时间重置为 300 秒。')}
    ${raw({ key: data.key, TTL: ttl, XLEN: data.length, subscribed: data.subscribed })}
    <h3>实际字段值 · XREVRANGE</h3>
    ${data.rows.length ? raw(data.rows) : note('当前没有留存的信号。仅在接入 Redis 后新产生的事件才会写入。')}
    ${fold('Pub/Sub 频道与用途', {
      'tiny:wake': '任务 ID · 提示有新状态',
      'tiny:text-delta': '当前生成的文本片段',
      'tiny:thinking-delta': '当前生成的思考片段',
      'tiny:lease-check': '请求重新检查执行权',
      'tiny:stream-stop': '清理已打断/取消租约的预览缓存',
    })}
    ${note('Pub/Sub 只转发在线消息，Redis 不保留这些消息的历史。这里只读取本任务 Stream 的 kind 字段。')}`
}

export function dataPanel(root,api,runPath,kind,table) {
  const query={kind}
  if (table && kind==='pg') query.table=table
  if (kind==='sandbox') query.view='files'
  let current,version,request,markup,active,previous=[],filePages=[]
  const pane=document.createElement('section')
  pane.className='panel flow-data'
  pane.innerHTML='<p class="muted">正在读取…</p>'
  root.replaceChildren(pane)
  const valid=()=>root.contains(pane)&&root.isConnected
  function contents(data) {
    const {rows,offset}=data
    if (kind==='guidance') return guidance(data)
    if (kind==='redis') return redis(data)
    const records=()=>rows.map((r,i)=>fold(rowTitle(r,offset+i+1),r,!i)).join('')||note('此运行暂无对应记录。')
    if (kind==='pg') {
      const entries=Object.fromEntries(data.tables.map(k=>[k,k+' · '+tables[k]]))
      return `<div class="row"><h2>${current.database==='pglite'?'PGlite':'PostgreSQL'} · 关联记录</h2>
        <select aria-label="数据表" data-table-list>${options(entries,data.table)}</select></div>
        ${note('按当前任务或关联会话查询。展开行查看真实字段。内联的模型请求已解压为 JSON。')}${records()}`
    }
    if (kind === 'objects') {
      const o = data.object
      const { pointers, status, checkedAt } = current.storage
      return `<h2>对象存储 · ${esc(sources[data.backend] ?? data.backend)}</h2>
        ${facts([['本轮恢复指针', pointers.active], ['起始指针', pointers.base], ['已发布会话指针', pointers.session],
          ['当前检查点', statuses[status]], ['最近读取核验', date(checkedAt)]])}
        ${note('选择已登记的对象路径读取并解压对应对象。对象登记先于上传。')}
        <div class="data-browser"><div class="data-list">${rows.map((r, i) => button('item', i,
          (r.active ? '当前指针' : r.object_path.startsWith('model-inputs/') ? '模型输入' : '检查点') + ' · ' + r.object_path.split('/').at(-1).slice(0, 14),
          o?.objectPath === r.object_path)).join('') || note('暂无登记。')}</div>
        <div>${o ? '<code>' + esc(o.objectPath) + '</code>' + note(statuses[o.status]) + (o.status === 'read' ? raw(o.value) : '') : note('选中对象后，这里会显示内容。')}</div></div>`
    }
    const f = data.file
    const sandbox = current.sandbox
    const source = data.source === 'checkpoint' ? '最新检查点' : data.source === 'initial' ? '本轮起始副本' : '暂无可用工作区副本'
    const head = `<div class="row"><h2>沙箱</h2><select data-sandbox-view aria-label="沙箱视图">${options(actions, data.view)}</select></div>
      ${sandbox ? facts([['状态', sandboxStates[sandbox.status]], ['沙箱 ID', sandbox.id], ['租约版本', 'lease v' + (sandbox.leaseVersion ?? sandbox.lease_version)],
        ['绑定时间', date(sandbox.boundAt)], ['关闭回执', date(sandbox.closedAt)]]) : note('本轮暂无沙箱绑定。')}
      ${data.view === 'leases' ? '' : note(source + ' · ' + statuses[data.status])}`
    if (data.view !== 'files') return head + (data.pending ? fold('待执行的调用', data.pending, true) : '') + records()
    return head+`<div class="data-browser"><div class="data-list">${rows.map((r,i)=>r.status==='read'?button('item',i,r.path,f?.path===r.path):note('已隐藏敏感文件')).join('')||note('当前没有可显示的文件。')}</div>
      <div>${f?'<code>'+esc(f.path)+'</code>'+(f.status==='read'?raw(f.text):note(statuses[f.status]))+
        (filePages.length?button('file-back','','上一段'):'')+(f.nextOffset!=null?button('file-next','','下一段'):''):note('选择文件查看内容。')}</div></div>`
  }
  async function read() {
    const token=request={}
    try {
      const data=await api(runPath+'/inspect?'+new URLSearchParams(query))
      if (!valid()||request!==token) return
      active=data
      const next=data.nextOffset!=null||data.next!=null
      const html=contents(data)+`<div class="data-pager">${previous.length?button('back','','上一页'):''}${next?button('next','','下一页'):''}
        <small>本任务只读 · 已过滤常见凭据${data.truncated||data.object?.truncated||data.file?.truncated?' · 部分内容已截断':''}</small></div>`
      if (html===markup) return
      const open=Array.from(pane.querySelectorAll('details[open]'),d=>d.querySelector('summary').textContent)
      const scroll=pane.querySelector('pre')?.scrollTop||0
      pane.innerHTML=markup=html
      for(const d of pane.querySelectorAll('details')) if(open.includes(d.querySelector('summary').textContent))d.open=true
      const pre=pane.querySelector('pre')
      if (pre) pre.scrollTop=scroll
    } catch {
      if (!valid()||request!==token) return
      version=markup=null
      pane.textContent='读取失败。请刷新或重新选择。'
    }
  }
  function clearSelection() {
    for (const k of ['path', 'objectPath', 'fileOffset']) delete query[k]
    filePages = []
  }
  pane.onchange = e => {
    if (e.target.hasAttribute('data-table-list')) query.table = e.target.value
    else if (e.target.hasAttribute('data-sandbox-view')) query.view = e.target.value
    else return
    clearSelection()
    delete query.offset
    previous = []
    void read()
  }
  pane.onclick = e => {
    const b = e.target.closest('button')
    if (!b || !active) return
    if (b.hasAttribute('data-item')) {
      const row = active.rows[Number(b.dataset.item)]
      if (!row) return
      clearSelection()
      if (kind === 'objects') query.objectPath = row.object_path
      else query.path = row.path
    } else if (b.hasAttribute('data-file-next')) {
      filePages.push(query.fileOffset || 0)
      query.fileOffset = active.file.nextOffset
    } else if (b.hasAttribute('data-file-back')) query.fileOffset = filePages.pop()
    else {
      clearSelection()
      const k = kind === 'redis' ? 'before' : 'offset'
      if (b.hasAttribute('data-next')) {
        previous.push(query[k])
        query[k] = active.nextOffset ?? active.next
      } else if (b.hasAttribute('data-back')) {
        const prior = previous.pop()
        if (prior === undefined) delete query[k]; else query[k] = prior
      } else return
    }
    void read()
  }
  return {
    invalidate() { version = null },
    refresh(data) {
      current = data
      const next = JSON.stringify([data.run.leaseVersion, data.run.status, data.events.at(-1)?.seq, data.steps,
        kind === 'objects' ? [data.storage.pointers, data.storage.status, data.storage.checkedAt] : null,
        kind === 'sandbox' ? [data.sandbox, data.storage.pointers.active] : null])
      if (version === next && kind !== 'redis' && data.run.status !== 'running') return
      version = next
      return read()
    },
  }
}
