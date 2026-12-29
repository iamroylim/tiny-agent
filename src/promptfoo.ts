import { isAlias, isScalar, parseDocument, visit } from 'yaml'
import { z } from 'zod'

const maxCells = 24
const maxYamlBytes = 32 * 1024
const maxRenderedLength = 8192
const maxOutputLength = 32768
const maxChecks = 8
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

const label = z.string().max(80).trim().min(1)
const value = z.string().max(2048)
const provider = z.enum(['offline:echo', 'offline:upper', 'local'])
const check = z.union([
  z.strictObject({ type: z.enum(['equals', 'contains', 'not-contains']), value }),
  z.strictObject({ type: z.literal('is-json') }),
])
const checkList = z.array(check).max(maxChecks)
const suite = z.strictObject({
  prompts: z.array(z.strictObject({ label, text: z.string().min(1).max(4096) })).min(1).max(maxCells),
  providers: z.array(provider).min(1).max(provider.options.length),
  tests: z.array(z.strictObject({
    description: label,
    vars: z.record(z.string().regex(identifier), value)
      .refine(vars => Object.keys(vars).length <= 16, 'At most 16 variables per test'),
    assert: checkList.min(1),
  })).min(1).max(maxCells),
})

export type Check = z.infer<typeof check>

export type Cell = {
  label: string
  provider: string
  test: string
  prompt: string
  checks: Check[]
}

function requireUnique(values: string[], field: string) {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${field}`)
}

function render(template: string, vars: Record<string, string>): string {
  const prompt = template.replace(/\{\{([^{}]*)\}\}|\{\{/g, (_, expression: string | undefined) => {
    const name = expression?.trim()
    if (!name || !identifier.test(name)) throw new Error('Invalid variable placeholder')
    if (!Object.hasOwn(vars, name)) throw new Error(`Missing variable: ${name}`)
    return vars[name]
  })
  if (prompt.length > maxRenderedLength) throw new Error(`Rendered prompt exceeds ${maxRenderedLength} characters`)
  return prompt
}

export function compile(yaml: string): Cell[] {
  if (Buffer.byteLength(yaml, 'utf8') > maxYamlBytes) throw new Error(`YAML exceeds ${maxYamlBytes} bytes`)

  const document = parseDocument(yaml, { schema: 'core', merge: false, stringKeys: true, prettyErrors: false })
  const issue = document.errors[0] ?? document.warnings[0]
  if (issue) throw new Error(`Invalid YAML: ${issue.code}`)
  visit(document, {
    Node(key, node, path) {
      if (isAlias(node)) throw new Error('YAML aliases are disabled')
      if (node.tag) throw new Error('Explicit YAML tags are disabled')
      if (path.length > 16) throw new Error('YAML exceeds the nesting limit')
      if (key === 'key' && isScalar(node) && node.value === '__proto__') throw new Error('Reserved YAML key: __proto__')
    },
  })

  const { prompts, providers, tests } = suite.parse(document.toJS({ maxAliasCount: 0 }), { jitless: true })
  requireUnique(prompts.map(prompt => prompt.label), 'prompt label')
  requireUnique(providers, 'provider')
  requireUnique(tests.map(test => test.description), 'test description')
  if (prompts.length * providers.length * tests.length > maxCells) {
    throw new Error(`Suite exceeds ${maxCells} cells`)
  }

  return prompts.flatMap(({ label, text }) => {
    const cases = tests.map(test => ({ test: test.description, prompt: render(text, test.vars), checks: test.assert }))
    return providers.flatMap(provider => cases.map(({ checks, ...cell }) => ({
      label, provider, ...cell, checks: checks.map(check => ({ ...check })),
    })))
  })
}

function passes(check: Check, output: string): boolean {
  switch (check.type) {
    case 'equals': return output === check.value
    case 'contains': return output.includes(check.value)
    case 'not-contains': return !output.includes(check.value)
    case 'is-json':
      try {
        JSON.parse(output)
        return true
      } catch {
        return false
      }
  }
}

export function grade(checks: Check[], output: string): {
  pass: boolean
  score: number
  results: { type: string, pass: boolean, expected?: string }[]
} {
  if (output.length > maxOutputLength) throw new Error(`Output exceeds ${maxOutputLength} characters`)
  if (checks.length > maxChecks) throw new Error(`At most ${maxChecks} checks can be graded`)
  const results = checkList.parse(checks, { jitless: true }).map(check => ({
    type: check.type,
    pass: passes(check, output),
    ...('value' in check ? { expected: check.value } : {}),
  }))
  const passed = results.filter(result => result.pass).length
  return { pass: passed === results.length, score: results.length === 0 ? 1 : passed / results.length, results }
}

export function baseline(provider: string, prompt: string): string {
  if (prompt.length > maxRenderedLength) throw new Error(`Prompt exceeds ${maxRenderedLength} characters`)
  switch (provider) {
    case 'offline:echo': return prompt
    case 'offline:upper': return prompt.toUpperCase()
    default: throw new Error('Baseline requires offline:echo or offline:upper')
  }
}
