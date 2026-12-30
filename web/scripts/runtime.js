const limits = {
  maxSteps: ['最大决策轮数', '一次模型决策计 1 步。审批和备用模型重试不另计。'],
  repeatLimit: ['连续相同调用', '第 N 次连续提出相同工具和参数时，在执行前拦截。'],
  stallLimit: ['连续无新进展', '连续 N 次执行只得到已见过的结果时停止。'],
}
const tools = {
  load_skill: ['加载技能', '读取内置或项目 Skill 的操作说明'],
  list_files: ['列出目录', '查看会话副本的文件列表'],
  read_file: ['读取文件', '读取工作区中的文本文件'],
  check_js: ['验证单文件 JS', '通过 MCP 在 QuickJS 中运行检查'],
  run_project_check: ['运行项目验证', '隔离运行多文件 test、typecheck 或 syntax 检查'],
  diff_files: ['查看差异', '生成相对会话基线的 unified diff'],
  edit_file: ['编辑文件', '精确替换一处内容，每次都需审批'],
  write_file: ['新建或覆盖文件', '完整内容逐次审批，仅项目对话'],
  delete_file: ['删除文件', '删除工作区文件，每次都需审批'],
  rename_file: ['重命名文件', '移动或重命名文件，每次都需审批'],
  search_files: ['搜索文件', '在项目文件中搜索指定文本'],
  update_plan: ['更新计划', '保留计划版本与执行状态'],
  delegate_agents: ['委派子任务', '最多 4 项，只读并发上限 2，共享整轮预算'],
  run_shell: ['隔离 Shell', '需部署方开启 Seatbelt/Bubblewrap，每次都需审批'],
}
const runBudgetFields = {
  maxTotalCalls: ['整轮模型请求上限', 1, 200],
  maxTotalTokens: ['整轮 Token 上限', 1000, 10000000],
  maxWallMs: ['整轮耗时上限 (ms)', 1000, 3600000],
}
const budgets = {
  window:['模型窗口',4096,1048576], outputReserve:['输出预留',256,131072],
  safetyMargin:['模板安全余量',128,65536], triggerPercent:['压缩触发比例 (%)',50,100],
  keepRecentTokens:['近期原文目标',256,1000000], summaryTokens:['摘要上限',128,32768],
}
const presets = {
  '8K':[8192,2048,512,90,3072,768],
  '32K':[32768,4096,1024,90,12000,2048],
  '128K':[128000,16384,2048,90,20000,4096],
}

export async function runtimePanel(view, api) {
  view.textContent = '正在读取运行配置…'
  const state = await api('/runtime')
  const { defaults, bounds, model } = state
  const numberFields = Object.entries(limits).map(([name,[label,info]]) => {
    const {min,max} = bounds[name]
    return `<label class="limit-row"><span><b>${label}</b><small id="${name}-info">${info}</small></span>
      <span class="limit-field"><input name="${name}" aria-label="${label}" aria-describedby="${name}-info" type="number" required step="1" min="${min}" max="${max}">
      <small>${min} – ${max} 次</small></span></label>`
  }).join('')
  const switches = Object.entries(tools).map(([name,[title,description]]) =>
    `<label class="tool-row"><span><b>${title}</b> <code>${name}</code><small>${description}</small></span>
      <select name="tool-${name}" aria-label="${title} ${name}">
        <option value="off">禁用</option>
        ${['write_file','edit_file','delete_file','rename_file','run_shell'].includes(name) ? '' : '<option value="allow">允许</option>'}
        <option value="ask">逐次审批</option>
      </select></label>`).join('')

  view.innerHTML = `<form id="runtime-form">
    <div class="row runtime-head">
      <div><h1>运行配置 <span id="rt-version"></span></h1><p class="muted">保存后用于新任务和下一轮对话。旧任务沿用原配置。</p></div>
      <div class="actions"><button type="button" id="rt-default">恢复默认</button>
        <button type="submit" class="primary" id="rt-save">保存配置</button></div>
    </div>
    <p id="rt-message" class="notice" role="status"></p>
    <div class="runtime-grid">
      <div class="stack">
        <section class="panel"><h2>决策与停止条件</h2>${numberFields}
          <div class="budget-grid">${Object.entries(runBudgetFields).map(([key,[label,min,max]])=>`<label>${label}<input type="number" name="budget-${key}" min="${min}" max="${max}" step="1" required></label>`).join('')}</div>
          <small class="muted">整轮预算同时约束主 Agent 与委派子任务。</small>
        </section>
        <section class="panel"><div class="row"><h2>上下文预算</h2><div class="actions">
          ${Object.keys(presets).map(key=>`<button type="button" data-budget="${key}">${key}</button>`).join('')}</div></div>
          <p class="muted">按实际部署的模型窗口填写。多模型路由请使用最小窗口。预设仅用于实验。</p>
          <div class="budget-grid">${Object.entries(budgets).map(([key,[label,min,max]])=>`<label>${label}<input type="number" name="${key}" min="${min}" max="${max}" step="1" required></label>`).join('')}</div>
          <label class="row">计数器<select name="tokenizer"><option>o200k_base</option><option>cl100k_base</option><option value="utf8">UTF-8 字节估算</option></select></label>
          <label class="row">摘要方式<select name="summarizer"><option value="extract">本地摘录</option><option value="model">模型摘要，失败回退摘录</option></select></label>
          <small>模型摘要会额外调用同一本机模型，独立限时，无工具权限。mock 模式使用摘录。</small>
          <p id="rt-budget" class="muted"></p>
          <div class="row"><button type="button" id="rt-lab">试算 20 轮与 240 轮</button><small>不保存 · 不调用模型</small></div>
          <div id="rt-result" aria-live="polite"></div>
          <p class="muted">先清理旧工具输出，再按完整问答和工具对压缩。窗口内始终为当前请求、系统提示和工具定义留出空间。</p>
        </section>
        <section class="panel"><div class="row"><h2><label for="rt-prompt">系统提示词</label></h2><small id="rt-count"></small></div>
          <textarea id="rt-prompt" name="systemPrompt" maxlength="${bounds.promptLength}" required spellcheck="false" aria-describedby="rt-help"></textarea>
          <p id="rt-help" class="muted">作为第一条 system 消息发送给本机模型。<a class="link" href="#library">项目提示</a>随用户任务发送。请勿填写密钥。</p>
        </section>
      </div>
      <div class="stack">
        <section class="panel"><div class="row"><h2>工具与权限</h2><small id="rt-enabled"></small></div>
          <fieldset class="rt-modes"><legend>主 Agent 的编辑权限</legend>
            <label><input type="radio" name="permission" value="ask">修改前审批</label>
            <label><input type="radio" name="permission" value="read-only">只读与检查</label>
          </fieldset>
          <p class="muted" id="rt-policy"></p>
          <div class="rt-tools">${switches}</div>
          <p class="muted">禁用在分发前生效。子任务只能使用免审批的只读工具。<br>${state.projectShell ? '单文件与多文件项目隔离 Shell 后端均可用。' : state.shell ? '单文件隔离 Shell 后端可用（多文件项目 Shell 需开启 Seatbelt 或 Bubblewrap）。' : '隔离 Shell 默认关闭，需在 Worker 配置受支持的沙箱后端。'}</p>
        </section>
        <section class="panel rt-trial"><div class="row"><h2 id="rt-model"></h2><button type="submit" id="rt-run">去运行任务 →</button></div>
          <p id="rt-example"></p>
          <details><summary>查看生效配置预览</summary><pre id="rt-preview"></pre></details>
        </section>
      </div>
    </div>
  </form>`

  const form = view.querySelector('form')
  const field = name => form.elements.namedItem(name)
  const el = id => form.querySelector('#rt-'+id)
  const mode = name => field('tool-'+name)
  const mutable = name => ['write_file','edit_file','delete_file','rename_file','run_shell'].includes(name)
  const context = () => ({
    ...Object.fromEntries(Object.keys(budgets).map(key => [key,field(key).valueAsNumber])),
    tokenizer:field('tokenizer').value, summarizer:field('summarizer').value,
  })
  const runBudget = () => Object.fromEntries(Object.keys(runBudgetFields).map(key => [key, field('budget-' + key).valueAsNumber]))
  for (const button of form.querySelectorAll('[data-budget]')) button.onclick = () => {
    Object.keys(budgets).forEach((key,index)=>{ field(key).value=presets[button.dataset.budget][index] })
    update()
  }
  const mock = model === 'mock'
  el('model').textContent = mock ? '离线修复实验 (mock)' : '当前模型 · ' + model

  function read() {
    return {
      ...Object.fromEntries(Object.keys(limits).map(name => [name,field(name).valueAsNumber])),
      systemPrompt:field('systemPrompt').value.trim(), permission:field('permission').value,
      enabledTools:state.tools.filter(name=>mode(name).value!=='off'),
      askTools:state.tools.filter(name=>!mutable(name) && mode(name).value==='ask'),
      context:context(),
      budget:runBudget(),
    }
  }
  function message(text, error = false) {
    el('message').className = error ? 'notice error' : 'notice muted'
    el('message').textContent = text
  }
  let experiment = 0
  el('lab').onclick = async () => {
    const id = ++experiment
    const output = el('result')
    output.textContent = '按当前草稿分词，使用本地摘录…'
    el('lab').disabled = true
    try {
      const rows = await api('/runtime/preview',read())
      if (id!==experiment) return
      output.replaceChildren()
      for (const {total,report:r,first,last,summary} of rows) {
        const label = document.createElement('strong')
        label.textContent = `${total} 轮 · ${r.before.toLocaleString()} → ${r.after.toLocaleString()}`
        const text = document.createElement('p')
        text.textContent = `原文 ${r.historyKept} 轮${first?'（'+first+' 至 '+last+'）':''}，摘要 ${r.summaryTokensUsed} Token。`
        output.append(label,text)
        if (summary) {
          const details = document.createElement('details')
          const title = document.createElement('summary')
          title.textContent = '查看压缩后保留的证据'
          const pre = document.createElement('pre')
          pre.textContent = summary
          details.append(title,pre)
          output.append(details)
        }
      }
    } catch (e) { if (id===experiment) output.textContent = e.message }
    finally { if (id===experiment) el('lab').disabled = false }
  }
  function update() {
    experiment++
    el('result').replaceChildren()
    const draft = read()
    const locked = draft.permission === 'read-only'
    for (const name of state.tools) mode(name).disabled = locked && mutable(name)
    const enabledTools = draft.enabledTools.filter(name => !locked || !mutable(name))
    const editable = enabledTools.some(mutable)
    el('version').textContent = 'v' + state.revision
    el('policy').textContent = locked ? '只读模式阻止编辑和 Shell。切回审批模式后恢复原选择。' :
      '编辑或 Shell 必须逐次审批。本轮权限可以进一步收紧。'
    el('enabled').textContent = `已启用 ${enabledTools.length} / ${state.tools.length}`
    const c = draft.context
    const available = c.window-c.outputReserve-c.safetyMargin
    const overflow = c.keepRecentTokens + c.summaryTokens + 512 > available
    field('keepRecentTokens').setCustomValidity(overflow?'预算之和超过输入窗口':'')
    el('budget').textContent = overflow ? '预算不足，请调低原文目标或输出预留。' :
      `输入上限 ${available.toLocaleString()} · 超过 ${Math.floor(available*c.triggerPercent/100).toLocaleString()} 时启动压缩`
    el('count').textContent = field('systemPrompt').value.length + ' / ' + bounds.promptLength
    field('systemPrompt').setCustomValidity(draft.systemPrompt ? '' : '系统提示词不能为空')
    const valid = form.matches(':valid')
    const changed = JSON.stringify(draft) !== JSON.stringify(state.config)
    el('lab').disabled = !valid
    el('save').disabled = !changed || !valid
    el('run').disabled = !valid
    el('run').textContent = changed ? '保存后去运行 →' : '去运行任务 →'
    message(!valid ? '请检查数值范围，并填写系统提示词。' : changed ? '有未保存的更改。' : '', !valid)
    const preview = { ...draft, permission: editable ? 'ask' : 'read-only', enabledTools }
    el('preview').textContent = valid ? JSON.stringify(preview, null, 2) : '请先修正配置。'
    el('example').textContent = mock
      ? '模拟脚本不读取提示词，仍受步数和权限限制。' + (valid ? predict(preview) : '')
      : '实际预算受模型部署上限约束，请在「运行透视 · 窗口」核对每步输入。' + (model==='qwen3:4b-instruct' ? ' 当前本地模型最多使用 16,384 窗口，预留输出最多 4,096。' : '')
  }
  function fill(config) {
    for (const name of [...Object.keys(limits),'systemPrompt','permission']) field(name).value = config[name]
    for (const name of state.tools) mode(name).value = !config.enabledTools.includes(name) ? 'off'
      : mutable(name) || config.askTools.includes(name) ? 'ask' : 'allow'
    for (const [key,value] of Object.entries(config.context)) field(key).value = value
    for (const [key,value] of Object.entries(config.budget ?? defaults.budget)) field('budget-' + key).value = value
    update()
  }
  form.oninput = update
  el('default').onclick = () => fill(defaults)
  form.onsubmit = async event => {
    event.preventDefault()
    const run = event.submitter === el('run')
    if (el('save').disabled) {
      if (run) location.hash = '#runs'
      return
    }
    const config = read()
    form.inert = true
    message('正在保存…')
    try {
      const saved = await api('/runtime', {revision:state.revision,config})
      Object.assign(state,saved)
      fill(saved.config)
      message('已保存 v' + saved.revision + '，新任务将使用这份配置。')
      if (run && view.isConnected) location.hash = '#runs'
    } catch (e) { message(e.message, true) }
    finally { form.inert = false }
  }
  fill(state.config)
}

function predict({maxSteps,enabledTools,askTools}) {
  if (enabledTools.some(t=>['update_plan','delegate_agents'].includes(t))) return ' 会先执行已启用的计划或委派，再进入修复实验。'
  if (askTools.length) return ' 按已启用工具的审批设置逐步执行。'
  const script = ['load_skill','read_file','check_js','edit_file','check_js']
  const denied = script.findIndex(name => !enabledTools.includes(name))
  if (denied >= 0 && denied < maxSteps) return ` 新会话第 ${denied+1} 步会拒绝「${tools[script[denied]][0]}」。`
  if (maxSteps < 4) return ' 新会话将在提出编辑前用完步数。'
  if (maxSteps < 6) return ' 可以批准编辑，但步数不足以完成并发布修复。'
  return ' 新会话第 4 步请求审批，批准后第 6 步完成。'
}
