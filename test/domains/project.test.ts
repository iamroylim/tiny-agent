import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
  applyApprovedChange, executeProjectTool, projectDownload, projectFilesSchema, projectTools, proposeChange, unifiedDiff, type ProjectFiles,
} from '../../src/domains/project/files.ts'

const KiB = 1024
const sample = Object.freeze({
  'src/lib/math.js': 'function twice(n) { return n * 2 }\n',
  'src/index.ts': 'first\r\nsecond\r\nthird\r\n',
  'docs/说明.md': 'twice is case-sensitive\nTwice is different\n',
  'src2/sample.txt': 'twice',
  'package.json': '{}',
})

test('validates empty and nested text projects with exact UTF-8 quotas', () => {
  assert.deepEqual(projectFilesSchema.parse({}), {})
  assert.deepEqual(projectFilesSchema.parse(sample), sample)
  assert.equal(projectFilesSchema.safeParse({ Dockerfile: '', LICENSE: '', 'lib/main.go': '' }).success, true)
  const full = '界'.repeat(Math.floor(256 * KiB / 3)) + 'x'
  const exactly = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`file${i}.txt`, full]))
  assert.equal(Buffer.byteLength(full), 256 * KiB)
  assert.equal(projectFilesSchema.safeParse(exactly).success, true)
  assert.equal(projectFilesSchema.safeParse({ ...exactly, 'over.txt': 'x' }).success, false)
  assert.equal(projectFilesSchema.safeParse({ 'over.txt': full + 'x' }).success, false)
  const slots = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`file${i}.txt`, '']))
  assert.equal(projectFilesSchema.safeParse(slots).success, true)
  assert.equal(projectFilesSchema.safeParse({ ...slots, 'over.txt': '' }).success, false)
})

test('rejects unsafe names, prototype keys, colliding entries and invalid text', () => {
  for (const path of ['', '.', '../escape.js', 'src/../../escape.js', '/abs.js', 'C:/abs.js', 'src\\a.js',
    'src//a.js', './a.js', 'a.js/', 'src/./a.js', '%2e%2e/a.js', 'src/a.js\n', 'src/a\u202e.js',
    'src/a\0.js', 'src/ dir/a.js', 'src/dir./a.js', 'src/dir /a.js', 'foo.:bar.js', '.git/config.js',
    '.env', 'src/.env.local.txt', 'node_modules/lib/a.js', 'secrets/data.json', 'credentials.json',
    'private_key.txt', 'id_ed25519.txt', 'a.pem', 'a.zip', '__proto__', '__proto__/a.js', 'constructor/a.js',
    'prototype/a.js', 'toString/a.js', 'src/CON.txt', `${'界'.repeat(86)}.txt`]) {
    assert.equal(projectFilesSchema.safeParse({ [path]: '' }).success, false, JSON.stringify(path))
  }
  for (const files of [{ 'lib.js': '', 'lib.js/a.js': '' }, { 'Src/a.js': '', 'src/b.js': '' },
    { 'A.txt': '', 'a.txt': '' }, { 'é.txt': '', 'e\u0301.txt': '' }, { 'a.txt': '\0' }, { 'a.txt': '\ud800' },
    { 'a.txt': 1 }, { [Symbol('file')]: '' }, JSON.parse('{"__proto__":{"a.js":"bad"}}'),
    Object.create({ 'a.txt': 'inherited' }), undefined, [], null]) {
    assert.equal(projectFilesSchema.safeParse(files).success, false)
  }
  let read = false
  const accessor = Object.defineProperty({}, 'a.txt', { enumerable: true, get() { read = true; return '' } })
  assert.equal(projectFilesSchema.safeParse(accessor).success, false)
  assert.equal(read, false)
  assert.equal(projectFilesSchema.safeParse(Object.assign(Object.create(null), { 'a.txt': '' })).success, true)
})

test('advertises strict tool schemas and rejects unknown or malformed calls', async () => {
  assert.deepEqual(projectTools.map(({ function: fn }) => fn.name), [
    'list_files', 'read_file', 'edit_file', 'write_file', 'delete_file', 'rename_file',
    'search_files', 'diff_files', 'check_js', 'run_project_check',
  ])
  for (const { type, function: fn } of projectTools) {
    assert.equal(type, 'function')
    assert.equal(fn.parameters.additionalProperties, false)
  }
  assert.equal((await executeProjectTool(sample, { name: 'run_shell', args: {} }, true)).result.status, 'denied')
  for (const call of [
    { name: 'read_file', args: { path: 'src/index.ts', force: true } },
    { name: 'read_file', args: { path: '../outside.ts' } },
    { name: 'read_file', args: { path: 'src/index.ts', startLine: 2, endLine: 1 } },
    { name: 'list_files', args: { path: '/tmp' } },
    { name: 'search_files', args: { query: 'a\nb' } },
    { name: 'search_files', args: { query: 'ok', path: 'missing' } },
    { name: 'check_js', args: { path: 'src/lib/math.js', expression: 'true', source: '' } },
  ]) {
    const got = await executeProjectTool(sample, call, true)
    assert.equal(got.result.status, 'error', call.name)
    assert.equal(got.files, sample)
  }
  const invalid = { 'good.txt': 'ok', '../outside.js': 'bad' }
  const got = await executeProjectTool(invalid, { name: 'list_files', args: {} }, false)
  assert.equal(got.result.status, 'error')
  assert.equal(got.files, invalid)
  assert.throws(() => projectDownload(invalid), /Invalid project file path/)
})

test('lists recursively and searches by directory or exact file', async () => {
  const run = (name: string, args: Record<string, unknown>, files: ProjectFiles = sample) =>
    executeProjectTool(files, { name, args }, false)
  assert.equal((await run('list_files', { path: 'src' })).result.text, 'src/index.ts\nsrc/lib/math.js')
  assert.equal((await run('list_files', { limit: 1, offset: 1 })).result.text,
    'package.json\n[More files. Use offset=2.]')
  assert.equal((await run('list_files', {}, {})).result.text, 'No files.')
  assert.equal((await run('search_files', { query: 'twice', path: 'src' })).result.text,
    'src/lib/math.js:1:10: function twice(n) { return n * 2 }')
  assert.equal((await run('search_files', { query: 'Twice', path: 'docs/说明.md' })).result.text,
    'docs/说明.md:2:1: Twice is different')
  assert.equal((await run('search_files', { query: 'Twice', path: 'src' })).result.text, 'No matches.')
  assert.match((await run('search_files', { query: 'twice', limit: 1 })).result.text, /More matches/)
  const long = { 'long.txt': '🙂'.repeat(10_000) + 'needle' + '界'.repeat(300) }
  assert.match((await run('search_files', { query: 'needle' }, long)).result.text, /^long\.txt:1:10001: ….*needle.*…$/u)

  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [
    `${'界'.repeat(70)}/${'文'.repeat(70)}-${i}.txt`, 'needle' + '界'.repeat(300),
  ]))
  for (const [name, args, marker] of [
    ['list_files', { limit: 100 }, /More files.*offset=/],
    ['search_files', { query: 'needle', limit: 100 }, /More matches/],
  ] as const) {
    const { result } = await run(name, args, many)
    assert.equal(result.status, 'ok')
    assert.ok(Buffer.byteLength(result.text) <= 16 * KiB)
    assert.match(result.text, marker)
  }
})

test('reads selected lines verbatim and resumes UTF-8 truncation within a line', async () => {
  const read = (files: ProjectFiles, path: string, range = {}) =>
    executeProjectTool(files, { name: 'read_file', args: { path, ...range } }, false)
  const second = await read(sample, 'src/index.ts', { startLine: 2, endLine: 2 })
  assert.equal(second.result.text, 'src/index.ts (lines 2-2 of 3, startColumn 1)\nsecond\r\n')
  assert.equal(second.files, sample)
  const source = '🙂'.repeat(4200) + 'last\n'
  const project = { 'long.txt': source }
  const first = (await read(project, 'long.txt')).result.text
  assert.ok(Buffer.byteLength(first) <= 16 * KiB)
  assert.ok(first.isWellFormed())
  const marker = /\n\[Output truncated\. Continue with startLine=1, startColumn=(\d+)\.\]$/.exec(first)!
  assert.ok(marker)
  const rest = await read(project, 'long.txt', { startLine: 1, startColumn: Number(marker[1]) })
  assert.equal(first.slice(first.indexOf('\n') + 1, marker.index) +
    rest.result.text.slice(rest.result.text.indexOf('\n') + 1), source)
})

test('proposes full immutable edits and gates every create or overwrite', async () => {
  const edit = { name: 'edit_file', args: { path: 'src/index.ts', before: 'second', after: '$& literal' } }
  const before = sample['src/index.ts']
  const after = 'first\r\n$& literal\r\nthird\r\n'
  assert.deepEqual(proposeChange(sample, edit), { path: 'src/index.ts', before, after })
  assert.equal((await executeProjectTool(sample, edit, false)).files, sample)
  const updated = await executeProjectTool(sample, edit, true)
  assert.notEqual(updated.files, sample)
  assert.equal(updated.files['src/index.ts'], after)
  assert.equal(updated.files['src/lib/math.js'], sample['src/lib/math.js'])
  assert.equal(sample['src/index.ts'], before)
  assert.equal(updated.result.editDigest, createHash('sha256').update(after).digest('hex'))

  const write = (path: string, content: string) => ({ name: 'write_file', args: { path, content } })
  const create = write('new/lib/index.js', '')
  assert.deepEqual(proposeChange(sample, create), { path: 'new/lib/index.js', before: '', after: '' })
  const unapproved = await executeProjectTool(sample, create, false)
  assert.equal(unapproved.result.status, 'denied')
  assert.equal(unapproved.files, sample)
  const created = await executeProjectTool(sample, create, true)
  assert.equal(created.files['new/lib/index.js'], '')
  const overwrite = write('new/lib/index.js', '// changed\n')
  assert.equal((await executeProjectTool(created.files, overwrite, false)).result.status, 'denied')
  assert.equal((await executeProjectTool(created.files, overwrite, true)).files['new/lib/index.js'], '// changed\n')
  assert.ok('error' in proposeChange(sample, write('package.json', '{}')))
  assert.ok('error' in proposeChange(sample, { name: 'read_file', args: { path: 'package.json' } }))
})

test('rejects missing and overlapping edit matches and rechecks all write quotas', async () => {
  const replacement = (before: string, after: string, path = 'a.txt') => ({
    name: 'edit_file', args: { path, before, after },
  })
  const files = { 'a.txt': 'aaa' }
  for (const call of [replacement('aa', 'x'), replacement('missing', 'x'),
    replacement('aaa', 'x', 'missing.txt'), replacement('aaa', 'aaa'), replacement('', 'x'),
    replacement('aaa', '\ud800'), replacement('aaa', 'x', '../outside.txt')]) {
    assert.ok('error' in proposeChange(files, call))
    const output = await executeProjectTool(files, call, true)
    assert.equal(output.result.status, 'error')
    assert.equal(output.files, files)
  }
  const full = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.txt`, 'x'.repeat(256 * KiB)]))
  assert.match((proposeChange(full, replacement(full['f0.txt'], 'x'.repeat(256 * KiB + 1), 'f0.txt')) as { error: string }).error,
    /Invalid arguments/)
  const write = { name: 'write_file', args: { path: 'new.txt', content: 'x' } }
  assert.deepEqual(proposeChange(full, write), { error: 'Project exceeds 2 MiB of file content.' })
  const atLimit = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}.txt`, '']))
  assert.deepEqual(proposeChange(atLimit, write), { error: 'Project exceeds 200 files.' })
  assert.deepEqual(proposeChange({ 'a.txt': '0' + 'x'.repeat(256 * KiB - 1) }, replacement('0', '11')),
    { error: 'Each file must be UTF-8 text without NUL and at most 256 KiB.' })
  assert.equal((await executeProjectTool(full, write, true)).files, full)
})

test('checks nested JS via the existing MCP sandbox and bounds inputs and outputs', async () => {
  const project = { ...sample, 'src/large.mjs': '//'.padEnd(16 * KiB + 1, ' '),
    'src/bad.cjs': 'function (', 'src/short.cjs': 'globalThis.temp = 10' }
  const check = (path: string, expression: string, signal?: AbortSignal) =>
    executeProjectTool(project, { name: 'check_js', args: { path, expression } }, false, signal)
  const result = await check('src/lib/math.js', "twice(21) === 42 && typeof process === 'undefined'")
  assert.deepEqual(result.result, { status: 'ok', text: 'true' })
  assert.equal(result.files, project)
  assert.equal((await check('src/short.cjs', 'temp')).result.text, '10')
  assert.equal((await check('src/lib/math.js', 'typeof temp')).result.text, 'undefined')
  for (const [path, expression, message] of [
    ['src/index.ts', 'true', /Expected a JavaScript file/],
    ['src/large.mjs', 'true', /16 KiB/],
    ['src/missing.js', 'true', /not found/],
    ['src/bad.cjs', 'true', /source failed/],
    ['src/lib/math.js', 'missing()', /expression failed/],
    ['src/lib/math.js', '"界".repeat(1500)', /output exceeds 4 KiB/],
  ] as const) {
    const failure = await check(path, expression)
    assert.equal(failure.result.status, 'error')
    assert.match(failure.result.text, message)
    assert.equal(failure.files, project)
  }
  assert.deepEqual((await check('src/lib/math.js', '"a\\0b\\ud800"')).result,
    { status: 'ok', text: 'a\\0b�' })
  await assert.rejects(check('src/lib/math.js', '1', AbortSignal.abort()), { name: 'AbortError' })
  const abort = new AbortController()
  const checking = check('src/lib/math.js', '1', abort.signal)
  abort.abort()
  await assert.rejects(checking, { name: 'AbortError' })
})

test('exports deterministic POSIX tar.gz with regular files, UTF-8 long paths and correct padding', () => {
  const longPath = `src/${'ü'.repeat(70)}.txt`
  const archiveFiles = { 'README.md': '', 'src/x.txt': 'hello\r\n', [longPath]: '🙂'.repeat(300) }
  const archive = projectDownload(archiveFiles)
  assert.deepEqual(archive, projectDownload(Object.fromEntries(Object.entries(archiveFiles).reverse())))
  assert.deepEqual(gunzipSync(projectDownload({})), Buffer.alloc(1024))

  const tar = gunzipSync(archive)
  const extracted: ProjectFiles = {}
  const str = (buffer: Buffer) => buffer.toString().split('\0')[0]
  let pax: string | undefined
  let offset = 0
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512)
    const size = parseInt(str(header.subarray(124, 136)), 8)
    const checksum = parseInt(str(header.subarray(148, 156)), 8)
    const type = header.toString('ascii', 156, 157)
    const data = tar.subarray(offset + 512, offset + 512 + size)
    assert.equal(header.toString('ascii', 257, 265), 'ustar\x0000')
    assert.equal(header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0), checksum)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      const record = /^(\d+) path=(.+)\n$/u.exec(data.toString())!
      assert.ok(record)
      assert.equal(Number(record[1]), data.length)
      pax = record[2]
    } else {
      assert.equal(type, '0')
      extracted[pax ?? str(header.subarray(0, 100))] = data.toString()
      pax = undefined
    }
  }
  assert.deepEqual(extracted, archiveFiles)
  assert.deepEqual(tar.subarray(offset), Buffer.alloc(1024))
})

test('supports gated delete_file, rename_file, unified diff_files, and isolated TypeScript run_project_check', async () => {
  const tsProject: ProjectFiles = {
    'package.json': JSON.stringify({ type: 'module' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2022', module: 'nodenext', moduleResolution: 'nodenext',
        strict: true, allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true,
      },
    }),
    'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b\n}\n',
    'src/old.txt': 'obsolete\n',
    'test/math.test.ts': [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { add } from '../src/math.ts'",
      "test('add', () => { assert.equal(add(2, 3), 5) })",
    ].join('\n'),
  }

  // delete_file requires approval and produces digest + clean diff
  const delCall = { name: 'delete_file', args: { path: 'src/old.txt' } }
  assert.deepEqual(proposeChange(tsProject, delCall), { path: 'src/old.txt', before: 'obsolete\n', after: '' })
  assert.equal((await executeProjectTool(tsProject, delCall, false)).result.status, 'denied')
  const afterDel = await executeProjectTool(tsProject, delCall, true)
  assert.equal(afterDel.result.status, 'ok')
  assert.ok(afterDel.result.editDigest)
  assert.equal(afterDel.files['src/old.txt'], undefined)
  assert.deepEqual(applyApprovedChange(tsProject, delCall), afterDel.files)

  // rename_file requires approval, blocks overwriting existing paths, and preserves content
  const renameConflict = { name: 'rename_file', args: { from: 'src/math.ts', to: 'package.json' } }
  assert.ok('error' in proposeChange(afterDel.files, renameConflict))
  const renameCall = { name: 'rename_file', args: { from: 'src/math.ts', to: 'src/calc.ts' } }
  assert.equal((await executeProjectTool(afterDel.files, renameCall, false)).result.status, 'denied')
  const afterRename = await executeProjectTool(afterDel.files, renameCall, true)
  assert.equal(afterRename.result.status, 'ok')
  assert.equal(afterRename.files['src/math.ts'], undefined)
  assert.equal(afterRename.files['src/calc.ts'], tsProject['src/math.ts'])

  // diff_files emits standard unified diff relative to base files
  const diffResult = await executeProjectTool(afterRename.files, { name: 'diff_files', args: {} }, false, undefined, tsProject)
  assert.equal(diffResult.result.status, 'ok')
  assert.match(diffResult.result.text, /--- a\/src\/old\.txt\n\+\+\+ \/dev\/null/)
  assert.match(diffResult.result.text, /--- \/dev\/null\n\+\+\+ b\/src\/calc\.ts/)
  assert.equal(unifiedDiff(tsProject, tsProject), 'No changes.')

  // run_project_check executes multi-file TypeScript tests and typecheck in isolation
  const typeOk = await executeProjectTool(tsProject, { name: 'run_project_check', args: { kind: 'typecheck' } }, false)
  assert.equal(typeOk.result.status, 'ok', typeOk.result.text)
  const testOk = await executeProjectTool(tsProject, { name: 'run_project_check', args: { kind: 'test' } }, false)
  assert.equal(testOk.result.status, 'ok', testOk.result.text)

  // Broken TypeScript fails both typecheck and test cleanly without mutating files
  const broken: ProjectFiles = {
    ...tsProject,
    'src/math.ts': 'export function add(a: number, b: number): number {\n  return "bad"\n}\n',
  }
  const typeFail = await executeProjectTool(broken, { name: 'run_project_check', args: { kind: 'typecheck' } }, false)
  assert.equal(typeFail.result.status, 'error')
  assert.match(typeFail.result.text, /TS2322/)
  const testFail = await executeProjectTool(broken, { name: 'run_project_check', args: { kind: 'test' } }, false)
  assert.equal(testFail.result.status, 'error')

  // Sandbox blocks reading host files outside workspace
  const escapeAttempt: ProjectFiles = {
    'package.json': JSON.stringify({ type: 'module' }),
    'test/escape.test.ts': [
      "import { test } from 'node:test'",
      "import { readFileSync } from 'node:fs'",
      "test('escape', () => { readFileSync('/etc/hosts', 'utf8') })",
    ].join('\n'),
  }
  const blocked = await executeProjectTool(escapeAttempt, { name: 'run_project_check', args: { kind: 'test' } }, false)
  assert.equal(blocked.result.status, 'error')

  // tsconfig with inline // comments and local path aliases works; unsupported/escaping options fail explicitly.
  const aliasProject: ProjectFiles = {
    'package.json': JSON.stringify({ type: 'module' }),
    'tsconfig.json': `{
      // Inline comment supported by TypeScript JSONC
      "compilerOptions": {
        "target": "es2022",
        "module": "nodenext",
        "moduleResolution": "nodenext",
        "strict": true,
        "allowImportingTsExtensions": true,
        "noEmit": true,
        "baseUrl": ".",
        "paths": { "@/*": ["src/*"] }, // trailing comma
      }
    }`,
    'src/math.ts': 'export function inc(n: number): number { return n + 1 }\n',
    'src/app.ts': "import { inc } from '@/math.ts'\nexport const two: number = inc(1)\n",
  }
  const aliasOk = await executeProjectTool(aliasProject, { name: 'run_project_check', args: { kind: 'typecheck' } }, false)
  assert.equal(aliasOk.result.status, 'ok', aliasOk.result.text)
  const badConfig = await executeProjectTool({
    ...aliasProject,
    'tsconfig.json': JSON.stringify({ extends: '../host.json', compilerOptions: {} }),
  }, { name: 'run_project_check', args: { kind: 'typecheck' } }, false)
  assert.equal(badConfig.result.status, 'error')
  assert.match(badConfig.result.text, /Unsupported tsconfig\.json option: extends/)

  // Empty test file with zero registered tests fails; failing test.todo alongside a passing test succeeds.
  const emptyTest = await executeProjectTool({
    'package.json': JSON.stringify({ type: 'module' }),
    'test/empty.test.ts': 'export {}\n',
  }, { name: 'run_project_check', args: { kind: 'test' } }, false)
  assert.equal(emptyTest.result.status, 'error')
  assert.match(emptyTest.result.text, /No passing tests were executed/)
  const withTodo = await executeProjectTool({
    'package.json': JSON.stringify({ type: 'module' }),
    'test/todo.test.ts': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('real', () => assert.equal(1, 1))\ntest.todo('later', () => assert.fail())\n",
  }, { name: 'run_project_check', args: { kind: 'test' } }, false)
  assert.equal(withTodo.result.status, 'ok', withTodo.result.text)

  // Mixed test naming (test/*.test.mjs alongside test/regression.mjs) discovers both files without dropping either.
  const mixed = await executeProjectTool({
    'package.json': JSON.stringify({ type: 'module' }),
    'test/smoke.test.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('smoke', () => assert.equal(1, 1))\n",
    'test/regression.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('reg', () => assert.equal(1, 2))\n",
  }, { name: 'run_project_check', args: { kind: 'test' } }, false)
  assert.equal(mixed.result.status, 'error')

  // unifiedDiff preserves trailing-newline-only, CRLF-only, and append-after-unterminated-EOF edits.
  const nlDiff = unifiedDiff({ 'a.txt': 'hello' }, { 'a.txt': 'hello\n' })
  assert.match(nlDiff, /\\ No newline at end of file/)
  const crlfDiff = unifiedDiff({ 'a.txt': 'hello\n' }, { 'a.txt': 'hello\r\n' })
  assert.match(crlfDiff, /-hello\n\+hello\r/)
  const appendUnterminated = unifiedDiff({ 'a.txt': 'one' }, { 'a.txt': 'one\ntwo\n' })
  assert.match(appendUnterminated, /-one\n\\ No newline at end of file\n\+one\n\+two/)
})
