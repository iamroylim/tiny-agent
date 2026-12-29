import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { baseline, compile, grade, type Check } from '../../src/observability/promptfoo.ts'

const fixture = {
  prompts: [{ label: '原样', text: '{{ input }}' }],
  providers: ['offline:echo', 'offline:upper', 'local'],
  tests: [
    { description: '小写', vars: { input: 'hello' }, assert: [{ type: 'equals', value: 'hello' }] },
    { description: '大写', vars: { input: 'WORLD' }, assert: [{ type: 'equals', value: 'WORLD' }] },
  ],
}

function makeSuite(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...fixture, ...overrides })
}

test('compiles the prompt, provider and test matrix in declaration order', () => {
  const cells = compile(makeSuite({ prompts: [...fixture.prompts, { label: '包装', text: '[{{input}}]' }] }))
  assert.deepEqual(cells[0], {
    label: '原样', provider: 'offline:echo', test: '小写', prompt: 'hello',
    checks: [{ type: 'equals', value: 'hello' }],
  })
  assert.deepEqual(cells.slice(0, 6).map(({ provider, test, prompt }) => [provider, test, prompt]), [
    ['offline:echo', '小写', 'hello'], ['offline:echo', '大写', 'WORLD'],
    ['offline:upper', '小写', 'hello'], ['offline:upper', '大写', 'WORLD'],
    ['local', '小写', 'hello'], ['local', '大写', 'WORLD'],
  ])
  assert.equal(cells.length, 12)
  assert.equal(cells[6].label, '包装')
  assert.equal(cells[11].prompt, '[WORLD]')
})

test('substitutes variables once and requires an explicit value for every placeholder', () => {
  const [sample] = fixture.tests
  const input = '$& {{other}} $(printf ignored)'
  const cells = compile(makeSuite({
    prompts: [{ label: '重复', text: '{{input}} | {{other}} | {{input}}' }],
    tests: [{ ...sample, vars: { input, other: '' } }],
  }))
  assert.equal(cells[0].prompt, `${input} |  | ${input}`)

  for (const placeholder of ['{{missing}}', '{{constructor}}']) {
    assert.throws(() => compile(makeSuite({ prompts: [{ label: '缺失', text: placeholder }] })), /Missing variable/)
  }
  for (const placeholder of ['{{input.path}}', '{{input()', '{{file://example.txt}}']) {
    assert.throws(() => compile(makeSuite({ prompts: [{ label: '非法', text: placeholder }] })), /Invalid variable placeholder/)
  }
})

test('rejects duplicate names, YAML keys, aliases and explicit tags', () => {
  const [sample] = fixture.tests
  assert.throws(() => compile(makeSuite({ prompts: [...fixture.prompts, { label: ' 原样 ', text: 'hi' }] })), /Duplicate prompt label/)
  assert.throws(() => compile(makeSuite({ providers: ['offline:echo', 'offline:echo'] })), /Duplicate provider/)
  assert.throws(() => compile(makeSuite({ tests: [sample, sample] })), /Duplicate test description/)
  assert.throws(() => compile('prompts: []\nprompts: []'), /DUPLICATE_KEY/)
  assert.throws(() => compile('vars: &vars { input: hello }\nreused: *vars'), /aliases are disabled/)
  assert.throws(() => compile('vars: &vars { input: *vars }'), /aliases are disabled/)
  assert.throws(() => compile('input: !!str hello'), /tags are disabled/)
  assert.throws(() => compile('vars: { __proto__: hello }'), /Reserved YAML key/)
  assert.throws(() => compile('prompts: []\n---\nprompts: []'), /MULTIPLE_DOCS/)
})

test('accepts only the supported configuration and assertions', () => {
  const [sample] = fixture.tests
  for (const overrides of [
    { prompts: ['file://example.txt'] },
    { providers: ['https://example.invalid'] },
    { tests: [{ ...sample, vars: { input: 42 } }] },
    { tests: [{ ...sample, assert: [] }] },
    { tests: [{ ...sample, assert: [{ type: 'javascript', value: 'true' }] }] },
    { tests: [{ ...sample, assert: [{ type: 'equals' }] }] },
    { tests: [{ ...sample, assert: [{ type: 'is-json', value: '{}' }] }] },
    { include: 'suite.yaml' },
  ]) {
    assert.throws(() => compile(makeSuite(overrides)))
  }
})

test('bounds YAML, content lengths, assertion count and matrix size', () => {
  const [sample] = fixture.tests
  const prompts = Array.from({ length: 5 }, (_, index) => ({ label: `提示 ${index}`, text: '{{input}}' }))
  assert.equal(compile(makeSuite({ prompts: prompts.slice(0, 4) })).length, 24)
  assert.throws(() => compile(makeSuite({ prompts })), /exceeds 24 cells/)
  assert.throws(() => compile(`# ${'中'.repeat(11000)}\n${makeSuite()}`), /YAML exceeds .* bytes/)
  assert.throws(() => compile(makeSuite({ prompts: [{ label: '过长', text: 'a'.repeat(4097) }] })))
  assert.throws(() => compile(makeSuite({ tests: [{ ...sample, vars: { input: 'a'.repeat(2049) } }] })))
  assert.throws(() => compile(makeSuite({ tests: [{ ...sample, assert: Array(9).fill(sample.assert[0]) }] })))

  const tests = [{ ...sample, vars: { input: 'a'.repeat(2048) } }]
  assert.equal(compile(makeSuite({ prompts: [{ label: '上限', text: '{{input}}'.repeat(4) }], tests }))[0].prompt.length, 8192)
  assert.throws(() => compile(makeSuite({ prompts: [{ label: '过长', text: '{{input}}'.repeat(5) }], tests })), /Rendered prompt exceeds/)
})

test('grades exact and case-sensitive checks, including partial scores and valid JSON', () => {
  const checks: Check[] = [
    { type: 'equals', value: '{"text":"hello"}' },
    { type: 'contains', value: 'hello' },
    { type: 'not-contains', value: 'HELLO' },
    { type: 'is-json' },
  ]
  assert.deepEqual(grade(checks, '{"text":"hello"}'), {
    pass: true, score: 1,
    results: [
      { type: 'equals', pass: true, expected: '{"text":"hello"}' },
      { type: 'contains', pass: true, expected: 'hello' },
      { type: 'not-contains', pass: true, expected: 'HELLO' },
      { type: 'is-json', pass: true },
    ],
  })
  assert.equal(grade(checks, '{"text":"HELLO"}').score, 0.25)
  assert.equal(grade(checks, ' {"text":"hello"} ').score, 0.75)
  assert.equal(grade(checks, 'HELLO').score, 0)
  assert.equal(grade([{ type: 'is-json' }], 'null').pass, true)
  assert.equal(grade([{ type: 'is-json' }], '```json\n{}\n```').pass, false)
  assert.deepEqual(grade([], ''), { pass: true, score: 1, results: [] })
  assert.throws(() => grade(checks, 'a'.repeat(32769)), /Output exceeds/)
})

test('runs the Chinese suite against both deterministic baselines', () => {
  const yaml = readFileSync(new URL('../../eval/suite.yaml', import.meta.url), 'utf8')
  assert.deepEqual(compile(yaml).map(cell => {
    const { pass, score } = grade(cell.checks, baseline(cell.provider, cell.prompt))
    return [cell.label, cell.provider, pass, score]
  }), [
    ['直接回显', 'offline:echo', false, 0],
    ['直接回显', 'offline:upper', false, 0],
    ['包装为 JSON', 'offline:echo', true, 1],
    ['包装为 JSON', 'offline:upper', false, 0.5],
  ])
  assert.equal(baseline('offline:echo', ' Hello '), ' Hello ')
  assert.equal(baseline('offline:upper', 'Hello 世界'), 'HELLO 世界')
  for (const provider of ['local', 'offline:unknown']) {
    assert.throws(() => baseline(provider, 'hello'), /Baseline requires offline/)
  }
})
