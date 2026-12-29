const route = '/library/memory'
const fallback = {
  disabled: '未配置 Ollama 嵌入模型', unindexed: '当前模型尚无已确认的向量',
  unavailable: 'Ollama 未返回可用向量', incompatible: '向量维度不匹配', empty: '请输入可检索的词',
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function evidenceLinks(provenance) {
  const block = element('div')
  for (const {runId,spanId} of provenance) {
    const line = element('p')
    const link = element('a', `Run ${runId.slice(0,8)}`, 'link')
    link.href = '#traces/' + encodeURIComponent(runId)
    line.append(link, ' · ', element('code',spanId))
    block.append(line)
  }
  return block
}

export async function memoryPanel(view, api) {
  view.innerHTML = `<div class="intro"><h1>长期记忆</h1>
    <p class="muted">Run 的回归证据先进入待确认列表。撤回后，新 Run 将不再召回该条；已创建的 Run 保留原输入。</p></div>
    <div class="pair"><section class="panel"><div class="row"><h2>记忆条目</h2>
    <button type="button" id="memory-index">补建向量</button></div><p class="muted" id="memory-model"></p>
    <p id="memory-status" role="status"></p><div id="memory-entries"></div></section>
    <section class="panel"><h2>召回预览</h2><form class="row" id="memory-search">
    <input name="query" aria-label="检索词" placeholder="检索回归用例或项目资料" maxlength="2000" required>
    <button>检索</button></form><p id="memory-mode" class="muted" role="status"></p><div id="memory-hits"></div></section></div>`
  const list = view.querySelector('#memory-entries')
  const model = view.querySelector('#memory-model')
  const status = view.querySelector('#memory-status')
  const index = view.querySelector('#memory-index')
  const search = view.querySelector('#memory-search')
  const mode = view.querySelector('#memory-mode')
  const hits = view.querySelector('#memory-hits')
  let searchVersion = 0

  async function refresh() {
    const {entries,embeddingModel} = await api(route)
    model.textContent = embeddingModel ? `Ollama · ${embeddingModel}` : '关键词模式 · 未配置嵌入模型'
    index.disabled = !embeddingModel
    list.replaceChildren(...entries.map(entry => {
      const card = element('article',undefined,'source-text')
      const heading = element('div',undefined,'row')
      const state = entry.revokedAt ? '已撤回' : entry.approved ? '已确认' : '待确认'
      heading.append(element('b',`#${entry.id} ${entry.title}`),element('small',state,'tag'))
      card.append(heading,element('p',entry.text),element('small',
        (entry.captured ? 'Run 证据' : '人工资料') + (entry.indexed ? ' · 向量已存储' : '')))
      if (entry.supersedes) card.append(element('small',' 更正 #'+entry.supersedes))
      if (entry.provenance.length) card.append(evidenceLinks(entry.provenance))
      if (!entry.revokedAt) {
        const actions = element('div',undefined,'row')
        if (!entry.approved) actions.append(actionButton(entry,'approve','确认收录'))
        if (entry.approved) {
          const details = element('details')
          const editor = element('textarea')
          editor.setAttribute('aria-label','更正正文')
          editor.value = entry.text
          editor.maxLength = 4000
          const save = element('button','创建更正草稿')
          save.onclick = ()=>update(save,'correct',{id:entry.id,revision:entry.revision,text:editor.value},'草稿确认后将原子替换原记忆')
          details.append(element('summary','更正'),editor,save)
          card.append(details)
        }
        actions.append(actionButton(entry,'revoke',entry.approved ? '撤回' : '丢弃'))
        card.append(actions)
      }
      return card
    }))
    if (!entries.length) list.append(element('p','暂无记忆条目。','muted'))
  }

  function actionButton({id,revision}, action, label) {
    const button = element('button',label)
    button.type = 'button'
    button.onclick = () => update(button,action,{id,revision},action === 'approve' ? '已确认收录' : '已撤回')
    return button
  }

  async function update(button, action, body, success) {
    button.disabled = true
    status.textContent = ''
    try {
      const result = await api(`${route}/${action}`,body)
      searchVersion++
      hits.replaceChildren()
      mode.textContent = ''
      status.textContent = action === 'index' ? `本次写入 ${result.indexed} 条向量。` : success
      if (result.status === 'unavailable') status.textContent += ' Ollama 未返回可用向量。'
      await refresh()
    } catch (error) { status.textContent = error.message }
    finally { button.disabled = false }
  }

  index.onclick = () => update(index,'index',{})
  search.onsubmit = async event => {
    event.preventDefault()
    const version = ++searchVersion
    hits.replaceChildren()
    mode.textContent = '检索中…'
    try {
      const result = await api(`${route}/search`,Object.fromEntries(new FormData(search)))
      if (version !== searchVersion) return
      const engine = result.mode === 'hybrid' ? `混合检索 · ${result.vectorBackend === 'pgvector' ? 'pgvector' : 'PG 数组余弦'}` :
        `关键词检索 · ${fallback[result.reason] ?? ''}`
      mode.textContent = `${engine} · ${result.sources.length} 条 · ${result.bytes} 字节 · 估算 ${result.estimatedTokens} tokens`
      for (const hit of result.sources) {
        const card = element('article',undefined,'source-text')
        const cosine = hit.cosine === null ? '' : ` · 余弦相似度 ${hit.cosine.toFixed(3)}`
        card.append(element('b',`#${hit.id} ${hit.title}`),element('p',hit.text),
          element('small',`关键词命中 ${hit.keywordMatches}${cosine}`))
        if (hit.provenance.length) card.append(evidenceLinks(hit.provenance))
        hits.append(card)
      }
    } catch (error) { if (version === searchVersion) mode.textContent = error.message }
  }

  await refresh()
}
