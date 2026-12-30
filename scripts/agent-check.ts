// Local opt-in acceptance test. Never attach to a running dev server or approve a real project's changes.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectLocalStorage } from '../src/infra/bootstrap.ts'
import { createApiServer } from '../src/api/server.ts'
import { startWorker } from '../src/worker/worker.ts'
import type { ToolExecution } from '../src/core/runtime.ts'

const model='qwen3:4b-instruct'
const dir=await mkdtemp(join(tmpdir(),'tiny-agent-check-'))
const storage=await connectLocalStorage(dir)
const server=createApiServer(storage,model).listen(0,'127.0.0.1')
const stop=startWorker(storage,'agent-check')
try {
  await once(server,'listening')
  const address=server.address()
  assert.ok(address && typeof address!=='string')
  const origin='http://127.0.0.1:'+address.port
  const api=async (path:string,body?:object)=>{
    const response=await fetch(origin+path,{method:body?'POST':'GET',signal:AbortSignal.timeout(10000),
      headers:{'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(body)})
    const data=await response.json()
    assert.ok(response.ok,data.error)
    return data
  }
  assert.ok((await api('/health')).modelReady,'请先启动本机 Ollama 并安装 '+model)
  const source='function multiply(a, b) { return a - b }\n'
  const target='lib/math.js'
  const files={[target]:source,'README.md':'# Calc\n'}
  async function run(task:string,project=false) {
    const {id}=await api('/runs',{workspaceMode:'project',session:{id:randomUUID(),revision:0},task,files:project?files:{}})
    const path='/runs/'+id
    let approved=false
    const deadline=Date.now()+180000
    while (Date.now()<deadline) {
      await sleep(350)
      const state=await api(path)
      if (state.status==='waiting') {
        const a=state.approvalRequest
        assert.ok(project && !approved && a.path===target && a.before===source && a.after===source.replace(' - ',' * '),
          '模型建议的修改超出验收范围，未批准')
        assert.deepEqual(await api(path+'/files'),files)
        await api(path+'/approve',{id:a.id,allow:true})
        approved=true
      }
      if (state.status==='running' || state.status==='queued' || state.status==='waiting') continue
      assert.equal(state.status,'done',state.answer)
      assert.ok(state.answer.trim())
      const toolHistory:ToolExecution[]=state.toolHistory
      console.log(task,'→',toolHistory.map(t=>t.call.name).join(' → ') || '直接回答','→',state.answer.slice(0,180))
      if (!project) assert.equal(toolHistory.length,0)
      else {
        assert.ok(approved)
        assert.ok(toolHistory.some(t=>t.call.name==='check_js' && t.call.args.path===target &&
          t.result.status==='ok' && t.result.text==='true'),'缺少返回 true 的检查')
        assert.equal((await api(path+'/files?head=1'))[target],source.replace(' - ',' * '))
        await api(path+'/undo',{revision:state.session.revision})
        assert.deepEqual(await api(path+'/files?head=1'),files)
        console.log('已核对发布内容，撤销后恢复初始版本。')
      }
      return
    }
    throw new Error('模型验收超时')
  }
  await run('你好')
  await run('读取 lib/math.js，把 multiply 中错误的减号改为乘号，使用 check_js 验证 multiply(3, 4) === 12。',true)
} finally {
  server.close()
  server.closeAllConnections()
  await stop()
  await storage.close()
  await rm(dir,{recursive:true,force:true})
}
