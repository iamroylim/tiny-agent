const planStatuses = {
  pending: '待处理', in_progress: '进行中', completed: '已完成', skipped: '已跳过',
}
const childStatuses = {
  completed: '已返回', failed: '失败', timed_out: '超时', cancelled: '已取消',
  budget: '步数耗尽', repeat: '重复调用', stalled: '无新进展',
}

export function renderTeam(container, toolHistory = []) {
  const doc = container.ownerDocument
  const element = (tag, text) => {
    const node = doc.createElement(tag)
    if (text !== undefined) node.textContent = text
    return node
  }
  const sections = doc.createDocumentFragment()
  let plan
  const batches = []
  for (const { call, result } of toolHistory) {
    if (call.name !== 'update_plan' && call.name !== 'delegate_agents') continue
    let receipt
    try { receipt = JSON.parse(result.text) } catch { continue }
    if (call.name === 'update_plan' && result.status === 'ok' &&
        Number.isSafeInteger(receipt?.revision) && Array.isArray(receipt?.items)) plan = receipt
    if (call.name === 'delegate_agents' && Array.isArray(receipt?.children)) batches.push(receipt.children)
  }

  if (plan) {
    const section = element('section')
    section.className = 'panel'
    section.append(element('h2', `任务计划 · v${plan.revision}`))
    const list = element('ol')
    for (const item of plan.items) {
      if (!item || typeof item.title !== 'string' || !Object.hasOwn(planStatuses, item.status)) continue
      list.append(element('li', `${planStatuses[item.status]} · ${item.title}`))
    }
    section.append(list.children.length ? list : element('p', '暂无计划事项'))
    sections.append(section)
  }

  if (batches.length) {
    const section = element('section')
    section.className = 'panel'
    section.append(element('h2', '子任务结果'))
    for (const batch of batches) {
      for (const child of batch) {
        if (!child || typeof child.id !== 'string' || !Object.hasOwn(childStatuses, child.status)) continue
        const detail = element('details')
        const mock = child.mode === 'mock-check' ? ' · 模拟检查' : ''
        detail.append(element('summary', `${child.id} · ${childStatuses[child.status]}${mock}`))
        if (typeof child.answer === 'string') detail.append(element('pre', child.answer))
        section.append(detail)
      }
    }
    sections.append(section)
  }
  container.replaceChildren(sections)
  container.hidden = container.children.length === 0
}
