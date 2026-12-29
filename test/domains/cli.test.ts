import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('CLI can recover from a model outage, deny non-TTY edits and print a metadata-only trace', t => {
  const home = mkdtempSync(join(tmpdir(), 'tiny-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = mkdtempSync(join(home, 'project-'))
  const file = join(root, 'sum.js')
  writeFileSync(file, 'const secretValue = 12')
  const mock = join(home, 'mock.mjs')
  writeFileSync(mock, `
    globalThis.fetch = async (_, options) => {
      const { messages, model } = JSON.parse(options.body)
      if (process.env.OUTAGE) throw new Error('service unavailable')
      if (model !== 'fixture' || !messages.some(m => m.content.includes('private note'))) throw new Error('missing context')
      if (messages.at(-1).role === 'tool') return Response.json({ message: { content: JSON.parse(messages.at(-1).content).status } })
      return Response.json({ message: { tool_calls: [{ function: { name: 'edit_file',
        arguments: { path: 'sum.js', before: 'secretValue', after: 'other' } } }] } })
    }
  `)
  function cli(command: string, args: string[] = [], outage = false) {
    const result = spawnSync(process.execPath, ['--import', mock, 'src/entrypoints/cli.ts', command, root, ...args], {
      env: { HOME: home, USERPROFILE: home, OUTAGE: outage ? '1' : '' }, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(result.status, outage ? 1 : 0, result.stderr)
    return result
  }
  cli('remember', ['private note'])
  const first = cli('run', ['fixture', 'private task'], true)
  assert.match(first.stderr, /service unavailable/)
  const id = first.stderr.match(/Run ([0-9a-f-]+)/)?.[1]
  assert.ok(id)
  cli('forget')
  assert.equal(cli('memory').stdout.trim(), '')
  assert.equal(cli('resume', [id]).stdout.trim(), 'denied')
  assert.equal(readFileSync(file, 'utf8'), 'const secretValue = 12')
  const trace = cli('trace', [id]).stdout
  assert.doesNotMatch(trace, /private|secretValue|sum\.js/)
  assert.match(trace, /"step":1,"status":"error"/)
  assert.match(trace, /"status":"denied"/)
  assert.match(trace, /"step":3/)
})
