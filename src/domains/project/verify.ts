import { isDeepStrictEqual } from 'node:util'
import { mutatingToolNames } from '../../infra/settings.ts'
import type { ToolExecution, VerificationCheck, VerificationReport } from '../../core/runtime.ts'
import { discoverProjectTargets, runProjectCheck } from '../../sandbox/project-check.ts'
import type { ProjectFiles } from './files.ts'

const codeFilePattern = /\.(?:[cm]?[jt]s|[jt]sx)$/i
const jsFilePattern = /\.(?:[cm]?js)$/i
const configFilePattern = /(?:^|\/)(?:tsconfig\.json|package\.json)$/i

export function changedProjectPaths(initial: ProjectFiles, current: ProjectFiles) {
  const keys = new Set([...Object.keys(initial), ...Object.keys(current)])
  const modified: string[] = []
  const presentModified: string[] = []
  for (const path of [...keys].sort()) {
    if (initial[path] === current[path]) continue
    modified.push(path)
    if (Object.hasOwn(current, path)) presentModified.push(path)
  }
  return { modified, presentModified }
}

function summarizeOutput(text: string, limit = 600) {
  return text.trim().slice(0, limit).toWellFormed()
}

export async function verifyProjectState(
  files: ProjectFiles,
  initialFiles: ProjectFiles,
  toolHistory: ToolExecution[],
  signal?: AbortSignal,
): Promise<{ report: VerificationReport, publishable: boolean }> {
  const checkedAt = new Date().toISOString()
  const { modified, presentModified } = changedProjectPaths(initialFiles, files)
  const lastMutationIdx = toolHistory.reduce(
    (last, execution, i) => (mutatingToolNames.has(execution.call.name) && execution.result.status === 'ok' ? i : last),
    -1,
  )
  const mutated = modified.length > 0 || lastMutationIdx >= 0

  if (!mutated) {
    return {
      publishable: true,
      report: {
        status: 'not_required',
        kind: 'project-checks',
        summary: '本轮未修改工作区文件，无需构建或测试验证。',
        checks: [],
        checkedAt,
      },
    }
  }

  const checks: VerificationCheck[] = []
  const postExecutions = toolHistory.slice(lastMutationIdx + 1)

  // Audit the latest post-mutation check_js result per (path, expression) pair.
  const latestJsChecks = new Map<string, { label: string, passed: boolean, output: string }>()
  for (const execution of postExecutions) {
    if (execution.call.name !== 'check_js') continue
    const path = typeof execution.call.args.path === 'string' ? execution.call.args.path : ''
    const expr = typeof execution.call.args.expression === 'string' ? execution.call.args.expression.trim() : ''
    const key = `${path}::${expr}`
    const text = execution.result.text.trim()
    const passed = execution.result.status === 'ok' && text !== 'false'
    latestJsChecks.set(key, {
      label: `check_js ${path}: ${expr}`.slice(0, 120),
      passed,
      output: summarizeOutput(text, 240),
    })
  }
  for (const entry of latestJsChecks.values()) {
    checks.push({ name: entry.label, passed: entry.passed, output: entry.output })
  }

  const touchedCodeOrConfig = modified.some(p => codeFilePattern.test(p) || configFilePattern.test(p))
  // Independent verification must inspect all workspace test and TypeScript files without model-tool caps.
  const allTsFiles = discoverProjectTargets(files, 'typecheck', undefined, Infinity)
  const baselineTests = discoverProjectTargets(initialFiles, 'test', undefined, Infinity)
  const candidateTests = discoverProjectTargets(files, 'test', undefined, Infinity)
  const keptBaselineTests = baselineTests.filter(p => Object.hasOwn(files, p))
  const removedBaselineTests = baselineTests.filter(p => !Object.hasOwn(files, p))
  const modifiedBaselineTests = keptBaselineTests.filter(p => initialFiles[p] !== files[p])
  const candidateTestTargets = [...new Set([...keptBaselineTests, ...candidateTests])]
  const modifiedJsFiles = presentModified.filter(p => jsFilePattern.test(p))

  // Never allow deleting or replacing baseline test files to bypass regression verification.
  if (baselineTests.length > 0 && removedBaselineTests.length > 0) {
    checks.push({
      name: 'baseline_tests',
      passed: false,
      output: `Baseline test file(s) removed or replaced: ${removedBaselineTests.join(', ')}`,
    })
  } else if (baselineTests.length > 0 && modifiedBaselineTests.length > 0) {
    // Verify modified baseline tests still execute passing assertions and do not weaken baseline regressions.
    const baselineOverlay: ProjectFiles = { ...files }
    for (const path of modifiedBaselineTests) baselineOverlay[path] = initialFiles[path]
    try {
      const baselineRes = await runProjectCheck(baselineOverlay, { kind: 'test', paths: modifiedBaselineTests }, signal)
      checks.push({
        name: 'baseline_tests',
        passed: baselineRes.passed,
        exitCode: baselineRes.exitCode,
        output: summarizeOutput(baselineRes.stderr || baselineRes.stdout),
      })
    } catch (error) {
      signal?.throwIfAborted()
      checks.push({
        name: 'baseline_tests',
        passed: false,
        output: summarizeOutput(error instanceof Error ? error.message : 'Baseline test check failed.'),
      })
    }
    for (const path of modifiedBaselineTests) {
      try {
        const candidateSingle = await runProjectCheck(files, { kind: 'test', paths: [path] }, signal)
        if (!candidateSingle.passed) {
          checks.push({
            name: `test:${path}`,
            passed: false,
            exitCode: candidateSingle.exitCode,
            output: summarizeOutput(candidateSingle.stderr || candidateSingle.stdout),
          })
        }
      } catch (error) {
        signal?.throwIfAborted()
        checks.push({
          name: `test:${path}`,
          passed: false,
          output: summarizeOutput(error instanceof Error ? error.message : `Test check failed for ${path}.`),
        })
      }
    }
  }

  if (touchedCodeOrConfig && allTsFiles.length > 0) {
    try {
      const res = await runProjectCheck(files, { kind: 'typecheck', paths: allTsFiles }, signal)
      checks.push({
        name: 'typecheck',
        passed: res.passed,
        exitCode: res.exitCode,
        output: summarizeOutput(res.stderr || res.stdout),
      })
    } catch (error) {
      signal?.throwIfAborted()
      checks.push({
        name: 'typecheck',
        passed: false,
        output: summarizeOutput(error instanceof Error ? error.message : 'Typecheck unavailable.'),
      })
    }
  }

  if (touchedCodeOrConfig && candidateTestTargets.length > 0) {
    try {
      const res = await runProjectCheck(files, { kind: 'test', paths: candidateTestTargets }, signal)
      checks.push({
        name: 'test',
        passed: res.passed,
        exitCode: res.exitCode,
        output: summarizeOutput(res.stderr || res.stdout),
      })
    } catch (error) {
      signal?.throwIfAborted()
      checks.push({
        name: 'test',
        passed: false,
        output: summarizeOutput(error instanceof Error ? error.message : 'Test runner failed.'),
      })
    }
  }

  if (modifiedJsFiles.length) {
    try {
      const res = await runProjectCheck(files, { kind: 'syntax', paths: modifiedJsFiles }, signal)
      checks.push({
        name: 'syntax',
        passed: res.passed,
        exitCode: res.exitCode,
        output: summarizeOutput(res.stderr || res.stdout),
      })
    } catch (error) {
      signal?.throwIfAborted()
      checks.push({
        name: 'syntax',
        passed: false,
        output: summarizeOutput(error instanceof Error ? error.message : 'Syntax check failed.'),
      })
    }
  }

  const failed = checks.filter(c => !c.passed)
  if (failed.length) {
    const details = failed.map(c => `${c.name}: ${c.output || 'failed'}`).join('\n')
    return {
      publishable: false,
      report: {
        status: 'failed',
        kind: 'project-checks',
        summary: `独立验证未通过（${failed.map(c => c.name).join('、')}）：\n${summarizeOutput(details, 900)}`,
        checks,
        checkedAt,
      },
    }
  }

  // Only executable behavioral tests or passing check_js assertions establish behavioral verification.
  const hasBehavioralPass = checks.some(c =>
    c.passed && (c.name === 'test' || c.name.startsWith('check_js ')),
  )
  if (hasBehavioralPass) {
    return {
      publishable: true,
      report: {
        status: 'passed',
        kind: 'project-checks',
        summary: `已通过独立验证：${checks.map(c => c.name).join('、')}。`,
        checks,
        checkedAt,
      },
    }
  }

  if (!touchedCodeOrConfig && !isDeepStrictEqual(files, initialFiles)) {
    return {
      publishable: true,
      report: {
        status: 'not_required',
        kind: 'project-checks',
        summary: '仅修改文档或非代码文件，无需测试验证。',
        checks,
        checkedAt,
      },
    }
  }

  // Static checks (typecheck/syntax) passed, but no behavioral tests or assertions ran.
  return {
    publishable: true,
    report: {
      status: 'unverified',
      kind: 'project-checks',
      summary: '静态检查（类型/语法）通过，但工作区缺少可执行行为测试或断言（未验证行为正确性）。',
      checks,
      checkedAt,
    },
  }
}

export function verificationFeedback(report: VerificationReport): string {
  const failing = report.checks.filter(c => !c.passed)
  const lines = [
    ...failing.map(c => `- ${c.name}${c.exitCode !== undefined ? ` (exit ${c.exitCode})` : ''}: ${c.output || 'failed'}`),
  ]
  return lines.join('\n').slice(0, 1800).toWellFormed()
}
