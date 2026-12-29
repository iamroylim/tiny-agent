import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { gateway } from '../llm/gateway.ts'
import { fixture, offline } from '../llm/model.ts'
import { runLoop, startRun } from '../core/runtime.ts'
import { openStore } from '../infra/local-store.ts'
import { toolRunner } from '../core/tools.ts'
import type { Approve } from '../infra/local-workspace.ts'

const usage = `tiny-agent · Node.js 24+
  npm run demo
  npm start -- run <project> <model> "<task>"
  npm start -- resume <project> <run-id>
  npm start -- trace <project> <run-id>
  npm start -- remember <project> "<note>"
  npm start -- memory <project>
  npm start -- forget <project>`

function safe(text: string) {
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

const approve: Approve = async edit => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false
  console.log(safe(JSON.stringify(edit, null, 2)))
  const tty = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await tty.question('Apply only this replacement? Type yes to approve: ') === 'yes'
  } finally {
    tty.close()
  }
}

async function demo() {
  const root = mkdtempSync(join(tmpdir(), 'tiny-agent-'))
  try {
    const file = join(root, 'sum.js')
    writeFileSync(file, fixture)
    const store = openStore(root, join(root, '.state'))
    try {
      const state = startRun('Fix sum and verify two cases.', 'offline')
      const execute = toolRunner(root, async edit =>
        edit.path === 'sum.js' && edit.before === 'a - b' && edit.after === 'a + b')
      console.log('Offline demo · scripted decisions, real tools, disposable sum.js')
      const end = await runLoop(state, offline, async call => {
        const result = await execute(call)
        const detail = call.name === 'load_skill' ? 'fix-js' : result.text.trim()
        console.log(call.name.padEnd(12), result.status, safe(detail))
        return result
      }, store)
      if (end.reason !== 'done' || state.turns.length !== 5 || state.turns.at(-1)?.result.text !== 'true'
        || readFileSync(file, 'utf8') !== fixture.replace('a - b', 'a + b')) throw new Error('Demo failed.')
      console.log(end.answer, '·', state.steps, 'decisions ·', store.events(state.id).length, 'trace events')
    } finally {
      store.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function main([command, root, value, task, ...extra]: string[]) {
  if (!command || command === '--help') return console.log(usage)
  if (command === 'demo' && !root) return demo()
  const arity: Record<string, number> = { run: 3, resume: 2, trace: 2, memory: 1, remember: 2, forget: 1 }
  if (!root || extra.length || arity[command] !== [root, value, task].filter(s => s?.trim()).length) {
    throw new Error(usage)
  }
  const store = openStore(root)
  try {
    if (command === 'remember') return store.remember(value)
    if (command === 'forget') return store.remember('')
    if (command === 'memory') return console.log(safe(store.memory()))
    if (command === 'trace') {
      store.load(value)
      for (const event of store.events(value)) console.log(JSON.stringify(event))
      return
    }
    const run = command === 'resume' ? store.load(value) : startRun(task, value, store.memory())
    console.error('Run', run.id)
    const execute = toolRunner(root, approve)
    const result = await runLoop(run, gateway(run.model, { usage() {} }), async call => {
      const result = await execute(call)
      console.error(run.steps, safe(call.name), result.status)
      return result
    }, store)
    console.log(safe(result.answer))
    if (result.reason !== 'done') process.exitCode = 2
  } finally {
    store.close()
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(safe(error instanceof Error ? error.message : 'Operation failed.'))
  process.exitCode = error instanceof Error && error.name === 'AbortError' ? 130 : 1
})
