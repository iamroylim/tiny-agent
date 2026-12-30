import { workspaceStart, workspaceRun, setupImport, draftFiles } from './workbench.js'
import { inspect } from './inspect.js'
const $ = id => document.getElementById(id);
const labels = new Map(Object.entries({ queued:'排队中', running:'运行中', waiting:'待审批', paused:'已打断', done:'已结束', failed:'失败', cancelled:'已取消' }));
const terminal = run => ['done', 'failed', 'cancelled'].includes(run?.status);
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12:false }) : '';
const node = (tag, value) => Object.assign(document.createElement(tag), { textContent:value });
const put = (id, value) => { if ($(id).textContent !== String(value)) $(id).textContent = value; };
const readId = () => new URLSearchParams(location.hash.slice(1)).get('run');
let current, listRequest, submission, runtime, settingsRequest, submitting;

let importing = false
const isDemo = run => (run.workspaceMode ?? run.workspace_mode) !== 'project'
const practice = () => current?.run ? isDemo(current.run) : ['#demo', '#exercise'].includes(location.hash)
const demoTask = '修复 sum.js 的加法错误，验证 sum(2, 3) 和 sum(-2, 2)。'
function updateCreate() {
  const run = current?.run
  const demo = practice()
  const connected = $('connection').dataset.modelReady
  const ready = connected === undefined ? runtime?.model && runtime.model !== 'mock' : connected === 'true'
  const busy = !!current && (!run || !!current.acting || !!run.session?.active || !terminal(run))
  $('task').disabled = !!submitting
  $('submit').disabled = !runtime || importing || !!submitting || busy || (!demo && !ready)
  $('task').readOnly = demo
  $('task').placeholder = '发消息，或描述你想对项目做的修改…'
  $('create').hidden = false
  if (demo) $('task').value = demoTask
  put('submit', submitting ? '发送中…' : demo ? '运行练习' : run?.session ? '继续对话 ↑' : '发送 ↑')
  put('run-title', demo ? '离线练习' : 'Agent 对话')
  put('scenario', demo ? '固定运行 sum.js 修复脚本（mock 模型）。切换到 Agent 对话可提交自己的任务。'
    : ready ? '直接提问，或导入项目让模型读写文件。修改会话副本前需要你的批准。'
    : runtime ? '生成模型不可用。请启动 Ollama 并安装 ' + (runtime.model === 'mock' ? '对话模型，以 TINY_MODEL 指定后重启服务。' : runtime.model + '，然后刷新。') : '正在连接本机模型…')
  $('add-guidance').disabled = $('pick').disabled = $('folder').disabled = $('attach').disabled = !!submitting || importing
  put('welcome', demo ? '观察一次完整的修复过程' : '今天想做点什么？')
  $('suggestions').hidden = demo || !!current
  $('workspace').hidden = demo || (!!current && !run)
  $('attach').hidden = demo || !!current
  $('fresh').hidden = false
  put('send-hint', demo ? '固定任务 · 不请求外部模型' : busy ? '本轮结束或取消后可以继续。' : '⌘ / Ctrl + Enter 发送')
  if (!current) put('empty-note', demo ? '可先选择每个工具后暂停，再运行练习。' : '先问一个问题，或从下面的任务开始。')
}
setupImport(busy => { importing=busy; updateCreate() })
window.addEventListener('modelstate',updateCreate)
async function loadDefaults() {
  const request = settingsRequest = {};
  runtime = null;
  updateCreate();
  try {
    const next = await api('/runtime');
    if (request !== settingsRequest) return;
    runtime = next;
    const { config, revision } = runtime;
    const locked = config.permission === 'read-only' || !config.enabledTools.some(t=>['edit_file','write_file','delete_file','rename_file','run_shell'].includes(t));
    $('permission').disabled = locked;
    $('permission').options[0].textContent = locked ? '配置限定只读' : '修改前审批';
    put('run-defaults', `v${revision} · 最多 ${config.maxSteps} 步`);
  } catch {
    if (request === settingsRequest) put('run-defaults', '读取失败，请刷新');
  } finally { updateCreate(); }
}

async function api(path, body, headers) {
  const options = { cache:'no-store', signal:AbortSignal.timeout(10000) };
  if (body !== undefined) Object.assign(options, { method:'POST', body:JSON.stringify(body), headers:{ 'Content-Type':'application/json', ...headers } });
  const res = await fetch(path, options);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `请求失败（HTTP ${res.status}）`), { status:res.status });
  if (data === null && body === undefined) throw new Error('服务端未返回 JSON 数据。');
  return data;
}

function updateRow(row, run) {
  row.querySelector('.tag').dataset.state = run.status;
  row.querySelector('.tag').textContent = labels.get(run.status) ?? run.status;
  row.setAttribute('aria-current', String(run.id === current?.id));
}
async function listRuns() {
  const request = listRequest = {};
  try {
    const runs = await api('/runs');
    if (request !== listRequest) return;
    const rows = runs.map(run => {
      const row = node('button', ''); row.className = 'run'; row.type = 'button'; row.dataset.id = run.id;
      const meta = node('span', ''); meta.className = 'row';
      const tag = node('span', ''); tag.className = 'tag';
      meta.append(node('small', time(run.created_at)), tag);
      const prefix = isDemo(run) ? '[练习] ' : '';
      row.append(node('span', prefix + run.task.slice(0, 100)), meta); updateRow(row, current?.run?.id === run.id ? current.run : run);
      row.onclick = () => { location.hash = 'run='+run.id };
      const item = node('li', ''); item.append(row); return item;
    });
    $('runs').replaceChildren(...rows);
    put('history-note', runs.length ? '' : '还没有任务。');
  } catch (error) { if (request === listRequest) put('history-note', error.message); }
}

function closeStream(view) { view.stream?.close(); view.stream = null; }
function select(id) {
  if (id && current?.id === id) return;
  if (current) { closeStream(current); clearTimeout(current.timer); }
  workspaceStart(true)
  $('task').value=''
  $('conversation').hidden = $('observe').hidden = $('telemetry').hidden = true
  $('telemetry').open = false
  put('action-note','')
  put('submit-note','')
  $('delta').textContent = ''; $('thinking-delta').textContent = ''; $('thinking-body').textContent = '';
  $('live-reply').hidden = $('delta').hidden = $('thinking-live').hidden = $('thinking-final').hidden = true;
  $('thinking-live').open = $('thinking-final').open = false;
  current = id ? { id, path:`/runs/${encodeURIComponent(id)}` } : null;
  for (const row of $('runs').querySelectorAll('.run')) row.setAttribute('aria-current', String(row.dataset.id === id));
  for (const key of ['detail', 'evidence', 'trace', 'inspector']) $(key).hidden = true;
  $('empty').hidden = false; put('empty-note', id ? '正在读取任务…' : '提交任务，或从最近任务中选择一条。');
  updateCreate()
  if (current) void refresh(current);
}

function conversation(view) {
  const { session } = view.run;
  const demo = isDemo(view.run)
  $('conversation').hidden = !session
  $('legacy-head').hidden = !demo
  if (!session) return;
  const busy = !!session.active || !!view.acting;
  $('undo').hidden = !session.headRunId || session.headRunId !== view.id;
  $('undo').disabled = busy;
  put('revision', 'v' + session.revision + ' · ' + session.id.slice(0, 8));
  if (demo) put('head-source', session.files?.['sum.js'] ?? '对象存储暂不可读');
  const selected = view.id === session.headRunId || view.id === session.active
  put('session-note', !selected ? '这条记录不在当前末尾。继续对话将使用会话当前版本。' :
    session.active ? '本轮尚未发布。' : '已保存，撤销会同时回退对话和文件。')
  if (!selected && (session.active || session.headRunId)) {
    const link = node('a', ' 打开最新一轮 ↗')
    link.href = '#run=' + (session.active || session.headRunId)
    link.className = 'link'
    $('session-note').append(link)
  }
  const history = (session.conversationHistory ?? []).filter(m => m.id !== view.id)
  const signature = [session.revision, session.active, view.id].join('/')
  if (view.history === signature) return
  view.history = signature
  $('messages').replaceChildren(...history.map(m => {
    const row = node('details', '')
    const summary = node('summary', m.task.slice(0, 120))
    const link = node('a', '查看这轮记录 ↗')
    link.href = '#run=' + m.id; link.className = 'link'
    row.append(summary, node('p', m.task), node('p', m.answer), link)
    return row
  }))
}

function receipts(view) {
  const history = view.run.toolHistory ?? []
  if (view.receipts === history.length) return
  view.receipts = history.length
  $('receipts').replaceChildren(...history.map(t => {
    const item = node('details', '')
    const checked = t.call.name === 'check_js' && t.result.status === 'ok'
    const label = checked ? '求值结果 ' + t.result.text.slice(0, 80) : t.result.status === 'ok' ? '✓' : t.result.status === 'denied' ? '已拒绝' : '未通过'
    if (checked && t.result.text === 'false' || t.result.status !== 'ok') item.className = 'error'
    item.append(node('summary', label + '  ' + t.call.name + '  ' + (typeof t.call.args.path === 'string' ? t.call.args.path : '')),
      node('pre', JSON.stringify(t.call.args, null, 2)), node('pre', t.result.text))
    return item
  }))
}

function showAnswer(view) {
  const { answer, reasoning } = view.run
  const thought = reasoning?.text ?? ''
  $('thinking-final').hidden = !thought
  if (thought && view.finalThought !== thought) {
    view.finalThought = thought
    $('thinking-body').textContent = thought
  }
  $('answer').hidden = !answer
  if (!answer || view.answer === answer) return
  view.answer = answer
  const blocks = answer.split(/^`{3}([^\n`]*)\n([\s\S]*?)^`{3}[ \t]*$/gm)
  const nodes = []
  for (let i=0;i<blocks.length;i+=3) {
    nodes.push(document.createTextNode(blocks[i]))
    if (i+2 >= blocks.length) break
    const bar=node('div','')
    bar.className='row'
    const copy=node('button','复制代码')
    copy.type='button'
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(blocks[i+2]);copy.textContent='已复制' }
      catch { copy.textContent='请选中代码复制' }
    }
    bar.append(node('small',blocks[i+1] || '代码'),copy)
    nodes.push(bar,node('pre',blocks[i+2]))
  }
  $('answer').replaceChildren(...nodes)
}

function render(view) {
  const run = view.run;
  const demo = isDemo(run);
  updateCreate()
  void workspaceRun(view, api)
  receipts(view)
  $('observe').hidden = $('telemetry').hidden = false
  $('show-debug').href = '#debug/' + run.id
  $('show-flow').href = '#flow/' + run.id
  $('show-trace').href = '#traces/' + run.id
  $('one-trace').href = '#traces/' + run.id;
  const proposal = run.status === 'waiting' ? run.approvalRequest : null
  paintReply(view)
  const waiting = run.status === 'waiting' && !!run.approvalRequest;
  $('empty').hidden = true;
  for (const key of ['detail', 'evidence', 'trace', 'inspector']) $(key).hidden = false;
  $('evidence').hidden = !demo && !waiting
  $('legacy-source').hidden = !demo
  put('review-title', waiting ? '确认操作 · ' + (proposal.tool || 'edit_file') : '练习结果')
  put('task-title', run.task); put('run-id', run.id); put('steps', `${run.stepsUsed} / ${run.runtime.maxSteps}`); put('lease-version', 'v' + run.leaseVersion); put('model', run.model);
  put('status', labels.get(run.status) ?? run.status); $('status').dataset.state = run.status;
  put('policy', run.permission === 'read-only' ? '只读' : '修改前审批');
  const verifyLabels = { passed:'已验证', failed:'验证失败', unverified:'未验证', not_required:'无需验证' };
  const vStatus = run.verification?.status;
  $('verify-fact').hidden = !vStatus;
  if (vStatus) put('verify-status', verifyLabels[vStatus] ?? vStatus);
  $('publish-fact').hidden = !run.session || !terminal(run);
  if (run.session && terminal(run)) put('publish-status', run.published ? '已发布' : '未发布');
  const showVerifyNote = vStatus === 'failed' || vStatus === 'unverified';
  $('verify-note').hidden = !showVerifyNote;
  if (showVerifyNote) {
    $('verify-note').className = vStatus === 'failed' ? 'notice error' : 'notice muted';
    put('verify-note', run.verification.summary || '');
  }
  const cfg = run.runtime;
  put('config-version', 'v' + cfg.revision);
  put('config-rules', `最多 ${cfg.maxSteps} 次决策 · 第 ${cfg.repeatLimit} 次连续相同调用前拦截 · 连续 ${cfg.stallLimit} 次无新进展时停止`);
  put('config-tools', '可用工具　' + (cfg.enabledTools.join('、') || '无'));
  put('config-prompt', cfg.systemPrompt);
  conversation(view);
  inspect(view, api);
  $('step').hidden = run.status !== 'paused';
  $('interrupt').hidden = terminal(run);
  put('interrupt', run.status === 'paused' ? '继续执行' : '打断');
  $('cancel').hidden = terminal(run); $('decisions').hidden = !waiting;
  for (const key of ['allow', 'deny', 'cancel', 'interrupt', 'step']) $(key).disabled = !!view.acting;
  showAnswer(view)
  $('proposal').hidden = !proposal;
  if (proposal) { put('path', proposal.path ?? proposal.tool); put('before', proposal.before); put('after', proposal.after); }
  const fileEdit = ['write_file', 'edit_file'].includes(proposal?.tool)
  const fileDelete = proposal?.tool === 'delete_file'
  const fileRename = proposal?.tool === 'rename_file'
  put('before-label', fileEdit || fileDelete ? '原文件' : fileRename ? '原路径' : proposal?.tool ? '范围' : '替换前');
  put('after-label', fileEdit ? '批准后的文件' : fileDelete ? '删除后为空' : fileRename ? '目标路径' : proposal?.tool ? '完整参数或命令' : '拟替换为');
  if (run.filesUnavailable) $('allow').disabled = true;
  if (demo) put('source', run.files?.['sum.js'] ?? '检查点暂不可读。可查看轨迹、拒绝或取消，存储恢复后再批准。');
  put('action-note', view.actionError ?? '');
  $('no-events').hidden = run.events.length > 0;
  const lastSeq = run.events.at(-1)?.seq;
  if (view.eventCount !== run.events.length || view.lastSeq !== lastSeq) {
    $('events').replaceChildren(...run.events.map(event => {
      const row = node('li', ''); const body = node('div', '');
      body.append(node('strong', event.kind), ' · ', node('time', time(event.at)), node('p', event.detail));
      row.append(node('code', `#${event.seq}`), body); return row;
    }));
    view.eventCount = run.events.length; view.lastSeq = lastSeq;
  }
  for (const row of $('runs').querySelectorAll('.run')) if (row.dataset.id === run.id) updateRow(row, run);
}

function schedule(view, delay) {
  if (current !== view || view.timer) return;
  view.timer = setTimeout(() => { view.timer = null; void refresh(view); }, delay);
}
function paintReply(view) {
  const { run, delta, thinking } = view
  const box = $('delta')
  const thoughtBox = $('thinking-live')
  const thoughtPre = $('thinking-delta')
  const stale = frame => frame && (frame.leaseVersion < run.leaseVersion || (frame.leaseVersion === run.leaseVersion &&
      (frame.step < run.stepsUsed || run.status !== 'running')) || terminal(run))
  if (stale(delta)) view.delta = null
  if (stale(thinking)) view.thinking = null
  const activeDelta = view.delta && run.status === 'running' && view.delta.leaseVersion === run.leaseVersion
  const activeThought = view.thinking && run.status === 'running' && view.thinking.leaseVersion === run.leaseVersion
  const active = !!(activeDelta || activeThought)
  $('live-reply').hidden = !active
  box.hidden = !activeDelta
  thoughtBox.hidden = !activeThought
  $('stop-stream').disabled = !!view.acting
  $('responding').hidden = run.status !== 'running' || active || run.model === 'mock'
  if (active && !view.polling) put('stream-status', activeDelta ? 'Tiny Agent · 流式输出中' : 'Tiny Agent · 思考中')
  if (!activeThought) { thoughtPre.textContent = ''; thoughtBox.open = false }
  else {
    if (thoughtPre.firstChild !== view.thinking.node) thoughtPre.replaceChildren(view.thinking.node)
    if (!activeDelta && !view.thinkingToggled) thoughtBox.open = true
    else if (activeDelta && !view.thinkingCollapsedOnce) { view.thinkingCollapsedOnce = true; thoughtBox.open = false }
  }
  if (!activeDelta) { box.textContent = ''; return }
  if (box.firstChild !== view.delta.node) box.replaceChildren(view.delta.node)
}

function appendStream(view, channel, { leaseVersion, chunk, step, routeTry, replace }) {
  const { run } = view
  const currentFrame = view[channel]
  const sibling = channel === 'thinking' ? 'delta' : 'thinking'
  if (terminal(run) || leaseVersion < run.leaseVersion || (leaseVersion === run.leaseVersion && (step < run.stepsUsed || run.status !== 'running'))) return
  const cmp = (a, b) => a.leaseVersion - b.leaseVersion || a.step - b.step || a.routeTry - b.routeTry
  const incoming = { leaseVersion, step, routeTry }
  if (view.streamOrder && cmp(incoming, view.streamOrder) < 0) return
  const order = currentFrame ? cmp(incoming, currentFrame) : 1
  if (order < 0) return
  if (!view.streamOrder || cmp(incoming, view.streamOrder) > 0) view.streamOrder = incoming
  if (order > 0) {
    view[channel] = { leaseVersion, step, routeTry, node: document.createTextNode('') }
    const other = view[sibling]
    if (other && cmp(incoming, other) > 0) view[sibling] = null
    if (channel === 'thinking') { view.thinkingToggled = false; view.thinkingCollapsedOnce = false }
  }
  const text = view[channel].node
  if (replace) text.data = chunk
  else text.appendData(chunk)
  // A claim and its first token can arrive before the status request finishes.
  if (leaseVersion > run.leaseVersion) {
    if (order > 0) schedule(view, 0)
    return
  }
  paintReply(view)
  if (!view.paint) view.paint=requestAnimationFrame(()=>{
    view.paint=null
    const target = !$('delta').hidden ? $('delta') : $('thinking-live')
    if (view!==current || target.hidden) return
    const bottom=target.getBoundingClientRect().bottom
    if (bottom>innerHeight-36 && bottom<innerHeight+72) window.scrollBy(0,bottom-innerHeight+36)
  })
}

function stream(view) {
  put('transport', '正在连接事件流…')
  const source = view.stream = new EventSource(view.path+'/events')
  source.onopen = () => {
    if (view.stream!==source) return
    view.polling=false
    put('stream-status', view.delta ? 'Tiny Agent · 流式输出中' : view.thinking ? 'Tiny Agent · 思考中' : 'Tiny Agent · 流式输出中')
    put('transport','事件流已连接')
    schedule(view,0)
  }
  source.addEventListener('delta',event=>{
    if (view===current && view.stream===source) appendStream(view,'delta',JSON.parse(event.data))
  })
  source.addEventListener('thinking',event=>{
    if (view===current && view.stream===source) appendStream(view,'thinking',JSON.parse(event.data))
  })
  source.onmessage = () => { if (view.stream===source) schedule(view,80) }
  source.onerror = () => {
    if (view.stream!==source) return
    // EventSource retries network failures with Last-Event-ID. HTTP failures can close it permanently.
    if (source.readyState===EventSource.CLOSED) closeStream(view)
    view.polling=true
    put('stream-status','连接中断，正在重连…')
    put('transport','事件流断开，正在重连并同步进度…')
    schedule(view,1000)
  }
}
async function refresh(view) {
  if (current !== view) return;
  if (view.reading) { view.refreshAgain = true; return; }
  clearTimeout(view.timer); view.timer = null; view.reading = true;
  const unlock = view.acting === 'refresh';
  try {
    const run = await api(view.path);
    if (current !== view) return;
    if (unlock) view.acting = false;
    view.run = run;
    render(view);
    if (terminal(run)) {
      closeStream(view); clearTimeout(view.timer); view.timer = null; view.refreshAgain = false;
      put('transport', '已读取最终快照');
    }
    else if (!view.stream) stream(view);
  } catch (error) {
    if (current !== view) return;
    if (unlock) { view.acting = false; render(view); }
    view.polling = error.status !== 404 && !terminal(view.run);
    if (!view.polling) closeStream(view);
    put(view.run ? 'transport' : 'empty-note', `${error.message}${view.polling ? ' 稍后重试。' : ''}`);
  } finally {
    view.reading = false;
    if (view.refreshAgain) { view.refreshAgain = false; schedule(view, 100); }
    else if (view.polling && !terminal(view.run)) schedule(view, 2500);
  }
}

async function act(action, body) {
  const view = current;
  if (!view?.run || view.acting || (action !== 'undo' && terminal(view.run))) return;
  const path = action === 'undo' ? '/runs/' + view.run.session.headRunId : view.path;
  view.acting = 'posting'; view.actionError = ''; render(view);
  try { await api(`${path}/${action}`, body); }
  catch (error) { view.actionError = error.message; }
  finally {
    view.acting = 'refresh';
    if (current === view) await refresh(view);
  }
}
function decide(allow) {
  const run = current?.run;
  if (run?.status === 'waiting' && run.approvalRequest) void act('approve', { id: run.approvalRequest.id, allow });
}
$('step').onclick = () => void act('step', { leaseVersion: current.run.leaseVersion });
$('allow').onclick = () => decide(true);
$('deny').onclick = () => decide(false);
$('stop-stream').onclick = $('interrupt').onclick = () => {
  const { status, leaseVersion } = current.run;
  void act(status === 'paused' ? 'resume' : 'pause', { leaseVersion });
};
$('undo').onclick = () => void act('undo', { revision: current.run.session.revision });
$('cancel').onclick = () => void act('cancel', {});
$('reconnect').onclick = () => {
  if ($('workbench').hidden) return;
  if (current) { closeStream(current); current.polling = false; void refresh(current); }
  void listRuns();
  void loadDefaults();
};
$('create').onsubmit = async event => {
  event.preventDefault();
  const task = $('task').value.trim();
  if ($('submit').disabled) return;
  const origin = current
  const hash = location.hash
  const workspaceMode = practice() ? 'demo' : 'project'
  const base = current?.run?.session
  const files = !base && workspaceMode === 'project' ? draftFiles() : undefined
  if (!task) { put('submit-note', '请输入任务内容。'); return; }
  submitting = true; updateCreate(); put('submit-note', '');
  try {
    const debug = $('debug-mode').value;
    const permission = $('permission').value;
    const runtimeRevision = runtime.revision;
    const signature = JSON.stringify([workspaceMode, files, task, permission, debug, base?.id, base?.revision, runtimeRevision]);
    if (submission?.signature !== signature) submission = { signature, key: crypto.randomUUID(),
      session: base ? { id: base.id, revision: base.revision } : { id: crypto.randomUUID(), revision: 0 } };
    const data = await api('/runs', { task, workspaceMode, files, permission, debug, session: submission.session, runtimeRevision }, { 'Idempotency-Key': submission.key });
    if (!data?.id) throw new Error('服务端未返回任务 ID，可重试本次提交。');
    submission = null;
    const id = data.id;
    if (current === origin && location.hash === hash) {
      $('task').value = ''
      location.hash = (debug === 'break-on-start' ? 'debug/' : 'run=') + id
    }
    else void listRuns()
  } catch (error) {
    if (current === origin && location.hash === hash) {
      put('submit-note', error.message);
      if (error.status === 409) void loadDefaults();
    }
  } finally { submitting = false; updateCreate(); }
};
$('thinking-live').querySelector('summary').onclick = () => {
  if (current) current.thinkingToggled = true
}
$('fresh').onclick = () => {
  if (location.hash==='#runs') select(null)
  else location.hash='runs'
  $('task').focus()
}
$('task').onkeydown = e => {
  if (!e.isComposing && e.key==='Enter' && (e.ctrlKey || e.metaKey)) {e.preventDefault();$('create').requestSubmit()}
}
const ideas = ['帮我解释以下代码的执行过程，指出一个可能出错的边界情况。\n',
  '先列出项目文件，再阅读主要文件，解释项目入口与数据流。请勿修改文件。',
  '在 slug.js 创建函数 slugify(text)，将英文转小写并用连字符连接单词。用 check_js 验证 slugify("Hello World") === "hello-world"。']
Array.from($('suggestions').children).forEach((button,index)=>button.onclick=()=>{
  $('task').value=ideas[index]
  $('task').focus()
})
function route() {
  const id = readId()
  if (!id && !['', '#runs', '#demo', '#exercise'].includes(location.hash)) {
    if (current) { closeStream(current); clearTimeout(current.timer); current = null }
    return
  }
  select(id)
  void loadDefaults()
  void listRuns()
}
window.addEventListener('hashchange',route)
route()
