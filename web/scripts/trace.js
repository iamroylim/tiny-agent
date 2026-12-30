const styles = `
  .trace-view {
    --tr-ink: #263449;
    --tr-muted: #57667c;
    --tr-line: #e1e5ea;
    --tr-accent: #4f46e5;
    --tr-subtle: #f6f8fb;
    --tr-mono: var(--mono, ui-monospace, 'SF Mono', Consolas, monospace);
    --tr-columns: minmax(0, 1.2fr) minmax(0, 1fr) 88px;
    container: tiny-trace / inline-size;
    display: grid;
    gap: 12px;
    min-width: 0;
    color: var(--tr-ink);
    background: #fff;
    font: 13px/1.5 system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .trace-view *, .trace-view *::before { box-sizing: border-box; }
  .trace-view h2, .trace-view h3, .trace-view h4, .trace-view p,
  .trace-view dl, .trace-view dd, .trace-view ul { margin: 0; padding: 0; }
  .trace-view h2, .trace-view h3, .trace-view h4 { color: var(--tr-ink); font-weight: 650; }
  .trace-view h2 { font-size: 20px; line-height: 1.35; overflow-wrap: anywhere; }
  .trace-view h3 { font-size: 14px; }
  .trace-view h4 { font-size: 13px; overflow-wrap: anywhere; }
  .trace-view .tr-panel { min-width: 0; border: 1px solid var(--tr-line); border-radius: 8px; }
  .trace-view .tr-summary { display: grid; gap: 12px; padding: 16px; }
  .trace-view .tr-heading, .trace-view .tr-id, .trace-view .tr-actions {
    display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
  }
  .trace-view .tr-heading { justify-content: space-between; align-items: flex-start; }
  .trace-view .tr-heading h2, .trace-view .tr-heading h4 { flex: 1 1 12em; }
  .trace-view .tr-status {
    padding: 2px 8px; border-radius: 4px; color: var(--tr-muted); background: #edf0f5;
    font-size: 12px; overflow-wrap: anywhere;
  }
  .trace-view .tr-status[data-tone="success"] { color: #146044; background: #e6f4ed; }
  .trace-view .tr-status[data-tone="pending"] { color: #8d400c; background: #fff0df; }
  .trace-view .tr-status[data-tone="error"] { color: #a32936; background: #faeaed; }
  .trace-view .tr-meta { display: flex; flex-wrap: wrap; gap: 6px 18px; min-width: 0; }
  .trace-view .tr-meta > div { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; min-width: 0; }
  .trace-view .tr-meta dt, .trace-view .tr-id, .trace-view .tr-muted { color: var(--tr-muted); }
  .trace-view .tr-meta dd { color: var(--tr-ink); overflow-wrap: anywhere; }
  .trace-view .tr-id { font-size: 12px; }
  .trace-view .tr-id code, .trace-view .tr-time, .trace-view .tr-axis, .trace-view .tr-score-value {
    font-family: var(--tr-mono); font-variant-numeric: tabular-nums;
  }
  .trace-view .tr-id code { color: var(--tr-ink); overflow-wrap: anywhere; user-select: all; }
  .trace-view .tr-answer { border-top: 1px solid var(--tr-line); padding-top: 10px; }
  .trace-view .tr-answer summary { width: fit-content; cursor: pointer; font-weight: 600; }
  .trace-view .tr-answer pre { margin-top: 8px; }
  .trace-view .tr-section-title { padding: 12px 16px; }
  .trace-view .tr-table { border-top: 1px solid var(--tr-line); }
  .trace-view .tr-scroll { max-height: 360px; overflow: auto; scrollbar-gutter: stable; }
  .trace-view .tr-tree, .trace-view .tr-branch { list-style-type: none; }
  .trace-view .tr-grid { display: grid; grid-template-columns: var(--tr-columns); align-items: center; gap: 12px; }
  .trace-view .tr-scale {
    position: sticky; top: 0; z-index: 2;
    padding: 7px 16px; background: var(--tr-subtle); color: var(--tr-muted);
    font-size: 11px; font-weight: 600; border-bottom: 1px solid var(--tr-line);
  }
  .trace-view .tr-axis { display: flex; justify-content: space-between; gap: 4px; font-weight: 500; }
  .trace-view .tr-axis > span { white-space: nowrap; }
  .trace-view .tr-span {
    width: 100%; min-height: 36px; padding: 5px 16px; color: var(--tr-ink); background: #fff;
    border: 0; border-bottom: 1px solid var(--tr-line); border-radius: 0; text-align: left;
    cursor: pointer; font: inherit;
  }
  .trace-view .tr-span:hover:not(:disabled) { background: #f6f7fc; }
  .trace-view .tr-span[aria-pressed="true"] { background: #eef0ff; box-shadow: inset 3px 0 var(--tr-accent); }
  .trace-view .tr-name {
    display: flex; align-items: center; gap: 7px; min-width: 0;
    padding-inline-start: min(calc(var(--tr-depth, 0) * 16px), 22cqi);
  }
  .trace-view .tr-name-text, .trace-view .tr-time { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .trace-view .tr-span[aria-pressed="true"] .tr-name-text { font-weight: 650; }
  .trace-view .tr-kind { color: var(--tr-kind-ink, var(--tr-muted)); font-size: 11px; white-space: nowrap; }
  .trace-view .tr-dot {
    position: relative; flex: none; width: 7px; height: 7px; border-radius: 2px;
    background: var(--tr-kind-fill, #7b879a);
  }
  .trace-view .tr-span[data-child] .tr-dot::before {
    content: ''; position: absolute; inset: -5px auto auto -9px; width: 7px; height: 9px;
    border: solid #b7c2d3; border-width: 0 0 1px 1px;
  }
  .trace-view [data-kind="agent"] { --tr-kind-ink: #5144a6; --tr-kind-fill: #7464d1; }
  .trace-view [data-kind="generation"] { --tr-kind-ink: #1e58a4; --tr-kind-fill: #397bd5; }
  .trace-view [data-kind="tool"] { --tr-kind-ink: #086b71; --tr-kind-fill: #12939a; }
  .trace-view [data-kind="approval"] { --tr-kind-ink: #8d400c; --tr-kind-fill: #cd6517; }
  .trace-view [data-kind="pause"] { --tr-kind-ink: #565b72; --tr-kind-fill: #7b8098; }
  .trace-view [data-kind="review"] { --tr-kind-ink: #775286; --tr-kind-fill: #a472b7; }
  .trace-view [data-kind="retrieval"] { --tr-kind-ink: #276443; --tr-kind-fill: #45986b; }
  .trace-view [data-kind="evaluator"] { --tr-kind-ink: #94415c; --tr-kind-fill: #bc5b7a; }
  .trace-view .tr-track {
    position: relative; display: block; height: 18px; border-inline: 1px solid var(--tr-line);
    background: linear-gradient(var(--tr-line), var(--tr-line)) center / 1px 100% no-repeat;
  }
  .trace-view .tr-bar {
    position: absolute; top: 5px; left: var(--tr-start); width: var(--tr-width);
    min-width: 2px; height: 8px; border-radius: 2px; background: var(--tr-kind-fill, #7b879a);
  }
  .trace-view .tr-bar[data-point] { min-width: 3px; transform: translateX(-50%); }
  .trace-view .tr-time { text-align: right; color: var(--tr-muted); font-size: 11px; }
  .trace-view .tr-inspector { display: grid; gap: 10px; padding: 14px 16px 16px; }
  .trace-view .tr-payloads, .trace-view .tr-score-body {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px;
  }
  .trace-view .tr-payloads > div { display: grid; align-content: start; gap: 5px; min-width: 0; }
  .trace-view .tr-payload {
    margin: 0; max-height: 260px; overflow: auto; padding: 9px 10px;
    color: var(--tr-ink); background: var(--tr-subtle); border: 1px solid var(--tr-line);
    border-radius: 5px; font: 12px/1.55 var(--tr-mono); white-space: pre-wrap; overflow-wrap: anywhere;
  }
  .trace-view .tr-empty { padding: 16px; color: var(--tr-muted); }
  .trace-view .tr-score-body { border-top: 1px solid var(--tr-line); }
  .trace-view .tr-scores { list-style-type: none; padding: 0 16px; min-width: 0; }
  .trace-view .tr-scores li { padding: 10px 0; overflow-wrap: anywhere; }
  .trace-view .tr-scores li + li { border-top: 1px solid var(--tr-line); }
  .trace-view .tr-score-value { color: var(--tr-accent); font-weight: 650; }
  .trace-view .tr-comment { white-space: pre-wrap; }
  .trace-view .tr-form { display: grid; align-content: start; gap: 8px; padding: 12px 16px; border-left: 1px solid var(--tr-line); }
  .trace-view .tr-form label { display: grid; gap: 4px; }
  .trace-view .tr-form input, .trace-view .tr-form textarea {
    max-width: 100%; padding: 6px 8px; border: 1px solid #b6c0ce; border-radius: 5px;
    color: var(--tr-ink); background: #fff; font: inherit;
  }
  .trace-view .tr-form input { width: 100px; }
  .trace-view .tr-form textarea { width: 100%; min-height: 66px; resize: vertical; }
  .trace-view .tr-button {
    min-height: 28px; padding: 4px 9px; border: 1px solid var(--tr-line); border-radius: 5px;
    color: var(--tr-accent); background: #fff; font: inherit; font-weight: 650; cursor: pointer;
  }
  .trace-view .tr-button:hover:not(:disabled) { color: var(--tr-accent); background: #eef0ff; border-color: var(--tr-accent); }
  .trace-view .tr-save { color: #fff; background: var(--tr-accent); border-color: var(--tr-accent); }
  .trace-view .tr-save:hover:not(:disabled) { color: #fff; background: #4037c7; }
  .trace-view .tr-button:disabled { cursor: default; opacity: .6; }
  .trace-view .tr-message { color: var(--tr-muted); font-size: 12px; }
  .trace-view .tr-message[data-error] { color: #a32936; }
  .trace-view :focus-visible { outline: 2px solid var(--tr-accent); outline-offset: 2px; }
  .trace-view .tr-span:focus-visible { position: relative; z-index: 1; outline-offset: -2px; }
  @container tiny-trace (max-width: 540px) {
    .trace-view .tr-grid { --tr-columns: minmax(0, 1.2fr) minmax(0, 1fr) 63px; gap: 7px; padding-inline: 10px; }
    .trace-view .tr-axis > span:nth-child(2):not(:last-child) { display: none; }
    .trace-view .tr-name { gap: 5px; padding-inline-start: min(calc(var(--tr-depth, 0) * 10px), 10cqi); }
    .trace-view .tr-span[data-child] .tr-dot::before { width: 4px; inset-inline-start: -5px; }
    .trace-view .tr-span { min-height: 40px; }
    .trace-view .tr-payloads, .trace-view .tr-score-body { grid-template-columns: minmax(0, 1fr); }
    .trace-view .tr-score-body { gap: 0; }
    .trace-view .tr-form { border-left: 0; border-top: 1px solid var(--tr-line); }
  }
  @container tiny-trace (max-width: 420px) {
    .trace-view .tr-name { flex-wrap: wrap; column-gap: 5px; row-gap: 0; }
    .trace-view .tr-name-text { max-width: calc(100% - 12px); }
    .trace-view .tr-name .tr-kind { flex-basis: 100%; padding-inline-start: 12px; }
  }
`;

const kinds = new Map(Object.entries({
  agent: 'Agent', generation: '模型', decision: '决策', tool: '工具', approval: '审批', pause: '打断',
  review: '复核', retrieval: '检索', evaluator: '评估',
}));

const statuses = new Map(Object.entries({
  queued: ['排队中', 'pending'], pending: ['待处理', 'pending'], requeued: ['已重新入队', 'pending'],
  waiting: ['待审批', 'pending'], paused: ['已打断', 'pending'], running: ['运行中', 'pending'],
  done: ['已结束', 'success'], ok: ['成功', 'success'], success: ['成功', 'success'],
  pass: ['通过', 'success'], completed: ['已完成', 'success'], closed: ['已结束'],
  failed: ['失败', 'error'], error: ['错误', 'error'], expired: ['已超时', 'error'],
  cancelled: ['已取消'], canceled: ['已取消'], approved: ['已批准', 'success'],
  denied: ['已拒绝', 'error'], rejected: ['已拒绝', 'error'],
}));

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const validNumber = value => Number.isFinite(value) && value >= 0;

function duration(ms, compact = false) {
  if (!validNumber(ms)) return '—';
  if (ms < 1000) return `${number.format(ms)} ms`;

  const parts = [];
  for (const [size, unit] of [[86400000, '天'], [3600000, '小时'], [60000, '分']]) {
    if (ms >= size) {
      parts.push(`${number.format(Math.floor(ms / size))} ${unit}`);
      ms %= size;
    }
  }
  if (ms) parts.push(`${number.format(ms / 1000)} 秒`);
  return (compact ? parts.slice(0, 2) : parts).join(' ');
}

function element(doc, tag, className, content) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (content !== undefined) el.textContent = content;
  return el;
}

function statusBadge(doc, status) {
  const [label, tone] = statuses.get(status) ?? [status || '状态未记录'];
  const badge = element(doc, 'span', 'tr-status', label);
  if (tone) badge.dataset.tone = tone;
  return badge;
}

function metadata(doc, entries) {
  const list = element(doc, 'dl', 'tr-meta');
  for (const [label, value, title] of entries) {
    const group = element(doc, 'div');
    const data = element(doc, 'dd', '', value);
    if (title) data.title = title;
    group.append(element(doc, 'dt', '', label), data);
    list.append(group);
  }
  return list;
}

function payload(doc, value) {
  if (value == null) return element(doc, 'p', 'tr-muted', '未记录');
  const text = typeof value === 'string' && value ? value : JSON.stringify(value, null, 2);
  const block = element(doc, 'pre', 'tr-payload', text);
  block.tabIndex = 0;
  return block;
}

function renderSummary(doc, trace, spans, lastEnd) {
  const summary = element(doc, 'div', 'tr-panel tr-summary');
  const heading = element(doc, 'div', 'tr-heading');
  heading.append(element(doc, 'h2', '', trace.task || '未命名任务'), statusBadge(doc, trace.status));
  const date = new Date(trace.created_at);
  const tokenSpans = spans.filter(span => validNumber(span.tokens));
  const tokens = tokenSpans.length ? number.format(tokenSpans.reduce((sum, span) => sum + span.tokens, 0)) : '—';
  const facts = metadata(doc, [
    ['模型', trace.model || '—'],
    ['开始时间', Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '—', trace.created_at],
    ['记录时长', duration(lastEnd), validNumber(lastEnd) ? `${lastEnd} ms` : ''],
    ['已记录 Token', tokens],
  ]);

  const identity = element(doc, 'div', 'tr-id');
  const id = element(doc, 'code', '', trace.id);
  const copy = element(doc, 'button', 'tr-button', '复制 ID');
  copy.type = 'button';
  copy.setAttribute('aria-label', '复制 Trace ID');
  const feedback = element(doc, 'span', 'tr-message');
  feedback.setAttribute('role', 'status');
  copy.addEventListener('click', async () => {
    try {
      await doc.defaultView.navigator.clipboard.writeText(trace.id);
      feedback.textContent = '已复制';
    } catch {
      const selection = doc.getSelection();
      if (selection) {
        const range = doc.createRange();
        range.selectNodeContents(id);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      feedback.textContent = '请手动复制 ID';
    }
  });
  identity.append('Trace ID', id, copy, feedback);
  summary.append(heading, facts, identity);
  if (trace.answer != null) {
    const answer = element(doc, 'details', 'tr-answer');
    answer.append(element(doc, 'summary', '', '最终答复'), payload(doc, trace.answer));
    summary.append(answer);
  }
  return summary;
}

function inspectSpan(doc, inspector, span) {
  const heading = element(doc, 'div', 'tr-heading');
  heading.append(element(doc, 'h4', '', span.name), statusBadge(doc, span.status));
  const facts = metadata(doc, [
    ['类型', kinds.get(span.kind) ?? span.kind],
    ['相对开始', duration(span.start), validNumber(span.start) ? `+${span.start} ms` : ''],
    ['耗时', duration(span.ms), validNumber(span.ms) ? `${span.ms} ms` : ''],
    ['Token', validNumber(span.tokens) ? number.format(span.tokens) : '—'],
  ]);
  const bodies = element(doc, 'div', 'tr-payloads');
  for (const [label, value] of [['输入', span.input], ['输出', span.output]]) {
    const body = element(doc, 'div');
    body.append(element(doc, 'strong', '', label), payload(doc, value));
    bodies.append(body);
  }
  inspector.replaceChildren(heading, facts);
  if (span.kind === 'approval' && span.status === 'waiting') {
    inspector.append(element(doc, 'p', 'tr-muted', '审批仍在等待，耗时为当前快照记录。'));
  }
  inspector.append(bodies);
}

function renderWaterfall(doc, spans, lastEnd) {
  const panel = element(doc, 'section', 'tr-panel');
  panel.append(element(doc, 'h3', 'tr-section-title', 'Span 时间瀑布'));
  if (!spans.length) {
    panel.append(element(doc, 'p', 'tr-empty', '此 Trace 暂无 Span。'));
    return panel;
  }

  const table = element(doc, 'div', 'tr-table');
  const scale = element(doc, 'div', 'tr-grid tr-scale');
  const axis = element(doc, 'div', 'tr-axis');
  axis.setAttribute('aria-label', '相对 Trace 开始的时间');
  const ticks = lastEnd > 0 ? [0, lastEnd / 2, lastEnd] : validNumber(lastEnd) ? [0] : [];
  for (const tick of ticks) {
    const label = element(doc, 'span', '', duration(tick, true));
    label.title = `+${tick} ms`;
    axis.append(label);
  }
  scale.append(element(doc, 'span', '', 'Span'), axis, element(doc, 'span', 'tr-time', '耗时'));
  const tree = element(doc, 'ul', 'tr-tree');
  tree.setAttribute('role', 'list');
  const scroll = element(doc, 'div', 'tr-scroll');
  scroll.append(scale, tree);
  const inspector = element(doc, 'div', 'tr-inspector');
  inspector.setAttribute('role', 'region');
  inspector.setAttribute('aria-label', 'Span 输入、输出和指标');
  table.append(scroll, inspector);
  panel.append(table);

  const ids = new Set(spans.map(span => span.id));
  const children = new Map();
  const ordered = [...spans].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
  for (const span of ordered) {
    const parent = ids.has(span.parent) ? span.parent : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(span);
  }

  let selected;
  function select(button, span) {
    selected?.setAttribute('aria-pressed', 'false');
    selected = button;
    button.setAttribute('aria-pressed', 'true');
    inspectSpan(doc, inspector, span);
  }

  const visited = new Set();
  function addSpan(span, list, depth) {
    if (visited.has(span.id)) return;
    visited.add(span.id);
    const item = element(doc, 'li');
    const row = element(doc, 'button', 'tr-grid tr-span');
    row.type = 'button';
    row.dataset.kind = span.kind;
    if (depth) row.dataset.child = '';
    row.style.setProperty('--tr-depth', depth);
    row.setAttribute('aria-pressed', 'false');

    const name = element(doc, 'span', 'tr-name');
    const dot = element(doc, 'span', 'tr-dot');
    dot.setAttribute('aria-hidden', 'true');
    name.append(dot, element(doc, 'span', 'tr-name-text', span.name), element(doc, 'span', 'tr-kind', kinds.get(span.kind) ?? span.kind));
    name.title = span.name;
    const track = element(doc, 'span', 'tr-track');
    track.setAttribute('aria-hidden', 'true');
    if (validNumber(span.start) && validNumber(span.ms)) {
      const bar = element(doc, 'span', 'tr-bar');
      bar.style.setProperty('--tr-start', `${lastEnd ? span.start / lastEnd * 100 : 0}%`);
      bar.style.setProperty('--tr-width', `${lastEnd ? span.ms / lastEnd * 100 : 0}%`);
      if (!span.ms) bar.dataset.point = '';
      track.append(bar);
    }
    const elapsed = element(doc, 'span', 'tr-time', duration(span.ms, true));
    if (validNumber(span.ms)) elapsed.title = `${span.ms} ms`;
    row.append(name, track, elapsed);
    row.addEventListener('click', () => select(row, span));
    item.append(row);
    list.append(item);
    if (!selected) select(row, span);

    const descendants = children.get(span.id)?.filter(child => !visited.has(child.id));
    if (descendants?.length) {
      const branch = element(doc, 'ul', 'tr-branch');
      branch.setAttribute('role', 'list');
      item.append(branch);
      for (const child of descendants) addSpan(child, branch, depth + 1);
    }
  }
  for (const span of children.get(null) ?? []) addSpan(span, tree, 0);
  // Keep observations with a broken parent chain available for inspection.
  for (const span of ordered) addSpan(span, tree, 0);
  return panel;
}

function renderScores(doc, trace) {
  const panel = element(doc, 'section', 'tr-panel');
  const body = element(doc, 'div', 'tr-score-body');
  const list = element(doc, 'ul', 'tr-scores');
  list.setAttribute('role', 'list');
  let scores = [...trace.scores];

  function showScores() {
    list.replaceChildren();
    if (!scores.length) {
      list.append(element(doc, 'li', 'tr-muted', '暂无评分。'));
      return;
    }
    for (const score of scores) {
      const item = element(doc, 'li');
      const line = element(doc, 'div', 'tr-heading');
      line.append(
        element(doc, 'strong', '', score.name === 'human' ? '人工评分' : score.name),
        element(doc, 'span', 'tr-score-value', Number.isFinite(score.value) ? String(score.value) : '—'),
      );
      item.append(line);
      if (score.comment) item.append(element(doc, 'p', 'tr-comment tr-muted', score.comment));
      list.append(item);
    }
  }

  const human = scores.find(score => score.name === 'human');
  const form = element(doc, 'form', 'tr-form');
  const valueLabel = element(doc, 'label', '', '分值（0–1）');
  const value = element(doc, 'input');
  Object.assign(value, { type: 'number', name: 'value', min: '0', max: '1', step: 'any', required: true, value: human?.value ?? '' });
  valueLabel.append(value);
  const commentLabel = element(doc, 'label', '', '标注（选填，最多 500 字）');
  const comment = element(doc, 'textarea');
  Object.assign(comment, { name: 'comment', maxLength: 500, rows: 2, value: human?.comment ?? '' });
  commentLabel.append(comment);

  const actions = element(doc, 'div', 'tr-actions');
  const save = element(doc, 'button', 'tr-button tr-save', '保存评分');
  save.type = 'submit';
  const message = element(doc, 'span', 'tr-message');
  message.setAttribute('role', 'status');
  actions.append(save, message);
  form.append(element(doc, 'h4', '', '人工评分'), valueLabel, commentLabel, actions);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled || !form.reportValidity()) return;
    const score = { value: value.valueAsNumber, comment: comment.value };
    if (!Number.isFinite(score.value) || score.value < 0 || score.value > 1 || score.comment.length > 500) {
      message.dataset.error = '';
      message.textContent = '请输入 0–1 的分值，标注最多 500 字。';
      return;
    }
    save.disabled = true;
    value.readOnly = true;
    comment.readOnly = true;
    delete message.dataset.error;
    message.textContent = '保存中…';
    try {
      const response = await fetch(`/traces/${encodeURIComponent(trace.id)}/score`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(score),
      });
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);

      const updated = { name: 'human', ...score };
      scores = scores.some(entry => entry.name === 'human')
        ? scores.map(entry => entry.name === 'human' ? updated : entry)
        : [...scores, updated];
      showScores();
      message.textContent = '已保存';
    } catch (error) {
      message.dataset.error = '';
      const reason = /^HTTP \d{3}$/.test(error.message) ? `（${error.message}）` : '';
      message.textContent = `保存失败${reason}，请重试。`;
    } finally {
      save.disabled = false;
      value.readOnly = false;
      comment.readOnly = false;
    }
  });

  showScores();
  body.append(list, form);
  panel.append(element(doc, 'h3', 'tr-section-title', '评分与标注'), body);
  return panel;
}

export function renderTrace(root, trace) {
  const doc = root.ownerDocument;
  const view = element(doc, 'div', 'trace-view');
  view.append(element(doc, 'style', '', styles));
  if (!trace) {
    view.append(element(doc, 'p', 'tr-panel tr-empty', '选择一条 Trace 查看执行详情。'));
  } else {
    const spans = trace.spans;
    const lastEnd = spans.reduce((end, span) => validNumber(span.start) && validNumber(span.ms)
      ? Math.max(end ?? 0, span.start + span.ms)
      : end, null);
    view.append(renderSummary(doc, trace, spans, lastEnd), renderWaterfall(doc, spans, lastEnd), renderScores(doc, trace));
  }
  root.replaceChildren(view);
}
