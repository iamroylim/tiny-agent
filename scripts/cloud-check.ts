import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { compose, docker } from '../infra/docker/compose.ts'
import { verifyDocker } from '../infra/docker/verify.ts'

async function check() {
  docker(['compose', 'version'], process.env, 10_000)
  const project = 'tiny-agent-check-' + randomBytes(8).toString('hex')
  const stack = compose(project, randomBytes(24).toString('hex'), '0')
  let origin = ''
  let workers: string[] = []
  function up(build = false) {
    stack.run(['up', '-d', ...(build ? ['--build'] : ['--no-build'])], { timeout: 300_000 })
    const address = stack.run(['port', 'api', '4317'], { capture: true })
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/)
    assert.notEqual(address, '127.0.0.1:4317')
    origin = 'http://' + address
    workers = stack.run(['ps', '-q', '--status', 'running', 'worker'], { capture: true }).split(/\s+/)
    assert.equal(workers.length, 2, 'Compose 应启动两个 Worker')
    assert.ok(workers.every(id => /^[a-f0-9]{12,64}$/.test(id)))
  }
  function redis(...args: string[]) {
    return stack.run(['exec', '-T', 'redis', 'redis-cli', '--json', ...args], { capture: true })
  }
  function cleanup() {
    try {
      stack.run(['down', '--volumes', '--remove-orphans', '--rmi', 'local', '--timeout', '10'])
    } catch {
      console.error('验收项目清理失败 · ' + project)
      process.exitCode = 1
    }
  }
  function interrupted(signal: NodeJS.Signals) {
    cleanup()
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }

  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  try {
    up(true)
    console.log('通过 · Compose 中的 S3 服务完成带签名的条件写、读取和删除')
    await verifyDocker({
      url: () => origin,
      workers(which) {
        if (which === 'both') {
          stack.run(['start', 'worker'])
        } else {
          stack.container('stop', workers[1 - which])
          stack.container('start', workers[which])
        }
      },
      redis(up) { stack.run([up ? 'start' : 'stop', 'redis']) },
      redisSubscribers() {
        const [, count] = JSON.parse(redis('PUBSUB', 'NUMSUB', 'tiny:wake'))
        return count
      },
      redisKinds(id) {
        const entries: Array<[string, string[]]> = JSON.parse(redis('XRANGE', 'tiny:run:' + id + ':signals', '-', '+'))
        return entries.map(([, fields]) => fields[fields.indexOf('kind') + 1])
      },
      restart() {
        stack.run(['down', '--timeout', '10'])
        up()
      },
    })
  } catch (error) {
    try { stack.run(['ps', '-a'], { timeout: 10_000 }) } catch { /* Keep the original failure. */ }
    try { stack.run(['logs', '--no-color', '--tail', '30', 'objects-ready', 'api', 'worker'],
      { timeout: 10_000 }) } catch { /* Keep the original failure. */ }
    throw error
  } finally {
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
    cleanup()
  }
}

try {
  await check()
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Docker 集成验收失败')
  process.exitCode = 1
}
