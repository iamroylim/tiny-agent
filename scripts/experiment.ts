import { spawnSync } from 'node:child_process'

const cases = new Map([
  ['context', ['core/context', '.', '从 20 轮到 240 轮，哪些原文被保留？摘要超出预算怎么办？']],
  ['debug', ['cloud/inspection', '.', '单步、审批、租约接管和对象不可用时分别还能做什么？']],
  ['team', ['core/orchestration', '.', 'delegate_agents 如何限制只读子任务的工具权限？']],
  ['recall', ['domains/long-memory', '.', '向量召回、人工确认和撤回如何配合？']],
  ['isolation', ['sandbox/sandbox-provider', '.', '命令能访问哪些文件？退出后如何回收？']],
  ['settings', ['cloud/cloud', 'settings', '新配置能改变旧审批吗？把步数降到 3 会发生什么？']],
  ['conversation', ['cloud/cloud', 'conversation', '打断、撤销、取消、拒绝修改的效果各有什么区别？']],
  ['routing', ['cloud/cloud', 'routing', '主模型忙时，两次路由尝试为什么只占一个决策步？']],
  ['sandbox-id', ['cloud/cloud', 'sandbox-id|handoff', '旧沙箱的迟到调用和销毁回执会影响新沙箱吗？']],
  ['stream', ['cloud/cloud', 'stream', '浏览器看过的增量文字需要写入数据库吗？']],
  ['promptfoo', ['cloud/cloud', 'promptfoo', '通过一半的断言，算通过整格吗？']],
  ['retrieval', ['cloud/cloud', 'retrieval', '任务创建后更新提示，恢复时使用哪个版本？']],
  ['zombie-worker', ['cloud/cloud', 'zombie-worker', '过期的 A 还能覆盖 B 的结果吗？']],
  ['object-failure', ['cloud/cloud', 'object-failure', '上传失败或任务取消后，谁能提交指针？']],
  ['handoff', ['cloud/cloud', 'handoff', '审批时关闭 A，B 会重复申请编辑吗？']],
  ['crash', ['core/runtime', 'real process exit', '本地文件已改但结果未落盘，重启会再改一次吗？']],
  ['loop', ['core/runtime', 'L[123] ', '相同请求、没有新证据、总预算分别在哪一步拦截？']],
  ['sandbox', ['sandbox/mcp', 'fresh guest|interrupts loops|stack and heap', '执行死循环或读取 Node API，会发生什么？']],
  ['memory', ['core/runtime', 'notes and runs', '项目 A 的便签会进入项目 B 吗？']],
  ['subagent', ['core/learning', 'review', 'verifySumSolution 能绕过权限修改文件吗？']],
])
const name = process.argv[2]
const item = cases.get(name)
if (!item) {
  for (const [id, [, , question]] of cases) console.log(id.padEnd(17), question)
  console.log('npm run experiment -- handoff')
  if (name) process.exitCode = 1
} else {
  const [file, pattern, question] = item
  console.log(question)
  const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=' + pattern, 'test/' + file + '.test.ts'], { stdio: 'inherit' })
  process.exitCode = result.status ?? 1
}
