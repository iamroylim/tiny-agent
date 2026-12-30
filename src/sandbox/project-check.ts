import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { bwrapAvailable, runBwrapExec } from './bwrap.ts'
import { runSeatbeltExec, seatbeltAvailable } from './seatbelt.ts'
import { freshProjectWorkspace, type WorkspaceFiles } from './shell-workspace.ts'

export type ProjectCheckKind = 'test' | 'typecheck' | 'syntax'
export type ProjectCheckSandbox = 'seatbelt+node-permission' | 'bwrap+node-permission'
export type ProjectCheckResult = {
  kind: ProjectCheckKind
  sandbox: ProjectCheckSandbox
  passed: boolean
  exitCode: number
  stdout: string
  stderr: string
  targets: string[]
  testsExecuted?: number
  testsPassed?: number
  ms: number
}

export class ProjectSandboxUnavailableError extends Error {
  name = 'ProjectSandboxUnavailableError'
}

export function projectCheckSandboxAvailable(): boolean {
  return seatbeltAvailable() || bwrapAvailable()
}

const checkTimeoutMs = 15_000
const testFilePattern = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]s)$/i
const tsFilePattern = /\.(?:[cm]?ts|tsx)$/i
const jsOrTsFilePattern = /\.(?:[cm]?[jt]s)$/i
const safeCompilerOptionKeys = new Set([
  'target', 'module', 'moduleResolution', 'strict', 'jsx', 'jsxImportSource', 'lib', 'esModuleInterop',
  'allowJs', 'checkJs', 'verbatimModuleSyntax', 'erasableSyntaxOnly', 'allowImportingTsExtensions',
  'noUnusedLocals', 'noUnusedParameters', 'exactOptionalPropertyTypes', 'noImplicitReturns',
  'noFallthroughCasesInSwitch', 'useDefineForClassFields', 'resolveJsonModule', 'isolatedModules',
  'allowSyntheticDefaultImports', 'forceConsistentCasingInFileNames', 'customConditions', 'moduleSuffixes',
  'noUncheckedIndexedAccess', 'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'noImplicitOverride',
])
const ignoredEmitOptionKeys = new Set([
  'noEmit', 'incremental', 'composite', 'skipLibCheck', 'outDir', 'outFile', 'rootDir',
  'declaration', 'declarationMap', 'sourceMap', 'inlineSourceMap', 'inlineSources', 'emitDeclarationOnly',
])

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function bundledTypeScript() {
  const tscCandidate = resolve(repoRoot, 'node_modules/typescript/bin/tsc')
  if (!existsSync(tscCandidate)) return null
  const tscBin = realpathSync(tscCandidate)
  const tsDir = resolve(dirname(tscBin), '..')
  const typesCandidate = resolve(repoRoot, 'node_modules/@types')
  const typesDir = existsSync(join(typesCandidate, 'node')) ? realpathSync(typesCandidate) : null
  return { tscBin, tsDir, typesDir }
}

export function discoverProjectTargets(
  files: WorkspaceFiles,
  kind: ProjectCheckKind,
  requested?: string[],
  maxTargets?: number,
): string[] {
  const all = Object.keys(files).sort()
  if (requested?.length) {
    const unique = [...new Set(requested)]
    for (const path of unique) {
      if (!Object.hasOwn(files, path)) throw new Error(`Project file not found: ${path}`)
      if (kind === 'typecheck' && !tsFilePattern.test(path)) throw new Error(`Expected a TypeScript file: ${path}`)
      if (kind !== 'typecheck' && !jsOrTsFilePattern.test(path)) throw new Error(`Expected a JS or TS file: ${path}`)
    }
    return unique
  }
  const limit = maxTargets ?? (kind === 'typecheck' ? 100 : 50)
  const cap = (list: string[]) => (Number.isFinite(limit) ? list.slice(0, limit) : list)
  if (kind === 'test') {
    const matched = all.filter(path =>
      testFilePattern.test(path) || /(?:^|\/)test\/[^/]+\.[cm]?[jt]s$/i.test(path),
    )
    return cap(matched)
  }
  if (kind === 'typecheck') return cap(all.filter(path => tsFilePattern.test(path)))
  return cap(all.filter(path => jsOrTsFilePattern.test(path)))
}

function insideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + '/')
}

export function resolveProjectCompilerOptions(raw: string | undefined, root: string): Record<string, unknown> {
  if (!raw) return {}
  // Use TypeScript's own JSONC parser so inline // comments, /* */ comments and trailing commas work identically to tsc.
  const { config, error } = ts.parseConfigFileTextToJson('tsconfig.json', raw)
  if (error || !config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid tsconfig.json syntax.')
  }
  const parsed = config as Record<string, unknown>
  if (parsed.extends !== undefined) {
    throw new Error('Unsupported tsconfig.json option: extends. Inline workspace compilerOptions directly.')
  }
  if (parsed.references !== undefined) {
    throw new Error('Unsupported tsconfig.json option: references.')
  }
  const rawOpts = parsed.compilerOptions
  if (rawOpts === undefined) return {}
  if (!rawOpts || typeof rawOpts !== 'object' || Array.isArray(rawOpts)) {
    throw new Error('Invalid tsconfig.json compilerOptions.')
  }
  const opts = rawOpts as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const unsupported: string[] = []
  let resolvedBaseUrl: string | undefined

  if (opts.baseUrl !== undefined) {
    if (typeof opts.baseUrl !== 'string' || !opts.baseUrl.trim() || isAbsolute(opts.baseUrl)) {
      throw new Error('Unsupported tsconfig.json baseUrl: must be a relative path inside the workspace.')
    }
    const candidate = resolve(root, opts.baseUrl)
    if (!insideRoot(root, candidate)) {
      throw new Error('Unsupported tsconfig.json baseUrl: escapes project workspace.')
    }
    resolvedBaseUrl = candidate
    out.baseUrl = candidate
  }

  for (const [key, value] of Object.entries(opts)) {
    if (key === 'baseUrl' || ignoredEmitOptionKeys.has(key)) continue
    if (safeCompilerOptionKeys.has(key)) {
      out[key] = value
      continue
    }
    if (key === 'paths') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid tsconfig.json paths option.')
      }
      const baseDir = resolvedBaseUrl ?? root
      const normalizedPaths: Record<string, string[]> = {}
      for (const [alias, targets] of Object.entries(value as Record<string, unknown>)) {
        if (!Array.isArray(targets) || !targets.every(t => typeof t === 'string')) {
          throw new Error(`Invalid tsconfig.json paths mapping for "${alias}".`)
        }
        const safeTargets: string[] = []
        for (const pattern of targets) {
          if (isAbsolute(pattern)) {
            throw new Error(`Unsupported tsconfig.json path target "${pattern}": must stay inside the workspace.`)
          }
          const prefix = pattern.split('*')[0]
          const resolved = resolve(baseDir, prefix)
          if (!insideRoot(root, resolved)) {
            throw new Error(`Unsupported tsconfig.json path target "${pattern}": escapes project workspace.`)
          }
          safeTargets.push(pattern)
        }
        normalizedPaths[alias] = safeTargets
      }
      if (!resolvedBaseUrl) out.baseUrl = root
      out.paths = normalizedPaths
      continue
    }
    unsupported.push(key)
  }

  if (unsupported.length) {
    throw new Error(`Unsupported tsconfig.json compilerOptions: ${unsupported.sort().join(', ')}.`)
  }
  return out
}

function buildTestReporter(targets: string[], marker: string): string {
  return `const targets = new Set(${JSON.stringify(targets)})
export default async function* reporter(source) {
  let realTests = 0, realPassed = 0, failed = 0, cancelled = 0
  for await (const ev of source) {
    if (ev.type === 'test:pass') {
      const d = ev.data
      const syntheticFile = d.nesting === 0 && d.line === 1 && d.column === 1 && targets.has(d.name)
      if (!syntheticFile && d.details?.type !== 'suite' && !d.skip && !d.todo) {
        realTests++
        realPassed++
      }
    } else if (ev.type === 'test:fail') {
      const d = ev.data
      if (d.details?.type !== 'suite' && !d.skip && !d.todo) {
        realTests++
        failed++
      }
    } else if (ev.type === 'test:summary' && ev.data.file === undefined) {
      cancelled = ev.data.counts?.cancelled ?? cancelled
    }
  }
  yield '\\n${marker}' + JSON.stringify({ realTests, realPassed, failed, cancelled }) + '\\n'
}
`
}

function extractTestSummary(stdout: string, marker: string) {
  const index = stdout.lastIndexOf(marker)
  if (index < 0) return { cleaned: stdout, summary: null }
  const lineEnd = stdout.indexOf('\n', index)
  const raw = stdout.slice(index + marker.length, lineEnd < 0 ? undefined : lineEnd).trim()
  const cleaned = (stdout.slice(0, index) + (lineEnd < 0 ? '' : stdout.slice(lineEnd + 1))).trimEnd()
  try {
    const parsed = JSON.parse(raw) as { realTests?: unknown, realPassed?: unknown, failed?: unknown, cancelled?: unknown }
    if (typeof parsed.realTests === 'number' && typeof parsed.realPassed === 'number'
      && typeof parsed.failed === 'number' && typeof parsed.cancelled === 'number') {
      return {
        cleaned,
        summary: {
          realTests: parsed.realTests,
          realPassed: parsed.realPassed,
          failed: parsed.failed,
          cancelled: parsed.cancelled,
        },
      }
    }
  } catch { /* Fall through to null summary on malformed trailer. */ }
  return { cleaned, summary: null }
}

async function execIsolated(
  argv: string[],
  root: string,
  readOnlyDirs: string[],
  writableDirs: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<{ sandbox: ProjectCheckSandbox, stdout: string, stderr: string, exitCode: number }> {
  if (seatbeltAvailable()) {
    const out = await runSeatbeltExec(argv, root, readOnlyDirs, writableDirs, env, signal)
    return { sandbox: 'seatbelt+node-permission', ...out }
  }
  if (bwrapAvailable()) {
    const out = await runBwrapExec(argv, root, readOnlyDirs, writableDirs, env, signal)
    return { sandbox: 'bwrap+node-permission', ...out }
  }
  throw new ProjectSandboxUnavailableError(
    'Isolated OS sandbox (macOS Seatbelt or Linux Bubblewrap) is required to run project checks.',
  )
}

function cleanOutput(text: string, root: string) {
  return text.replaceAll(root + '/', '').replaceAll(root, '.').toWellFormed().replaceAll('\0', '')
}

export async function runProjectCheck(
  files: WorkspaceFiles,
  input: { kind: ProjectCheckKind, paths?: string[] },
  parentSignal?: AbortSignal,
): Promise<ProjectCheckResult> {
  parentSignal?.throwIfAborted()
  if (!projectCheckSandboxAvailable()) {
    throw new ProjectSandboxUnavailableError(
      'Isolated OS sandbox (macOS Seatbelt or Linux Bubblewrap) is required to run project checks.',
    )
  }
  const targets = discoverProjectTargets(files, input.kind, input.paths)
  if (!targets.length) {
    throw new Error(input.kind === 'test'
      ? 'No test files found in project workspace.'
      : input.kind === 'typecheck'
      ? 'No TypeScript files found in project workspace.'
      : 'No JS or TS files found in project workspace.')
  }
  const started = Date.now()
  const deadline = AbortSignal.timeout(checkTimeoutMs)
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline
  const nodeReal = realpathSync(process.execPath)
  const root = await freshProjectWorkspace(files)
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'tiny-check-tmp-'))
  const meta = await mkdtemp(join(await realpath(tmpdir()), 'tiny-check-meta-'))
  try {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: `${dirname(nodeReal)}:/usr/bin:/bin`,
      HOME: scratch,
      TMPDIR: scratch,
      LC_ALL: 'C',
      NO_COLOR: '1',
      CI: '1',
    }
    if (input.kind === 'test') {
      const marker = `__TINY_TEST_SUMMARY_${randomUUID()}__:`
      const reporterPath = join(meta, 'reporter.mjs')
      await writeFile(reporterPath, buildTestReporter(targets, marker), { mode: 0o600 })
      const argv = [
        nodeReal,
        '--permission',
        `--allow-fs-read=${root}`,
        `--allow-fs-read=${root}/*`,
        `--allow-fs-read=${meta}`,
        `--allow-fs-read=${meta}/*`,
        `--allow-fs-read=${scratch}`,
        `--allow-fs-read=${scratch}/*`,
        `--allow-fs-write=${scratch}`,
        `--allow-fs-write=${scratch}/*`,
        '--test',
        '--test-isolation=none',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        `--test-reporter=${reporterPath}`,
        '--test-reporter-destination=stdout',
        ...targets,
      ]
      const out = await execIsolated(argv, root, [meta], [scratch], baseEnv, signal)
      signal.throwIfAborted()
      const rawStdout = cleanOutput(out.stdout, root)
      const { cleaned: stdout, summary } = extractTestSummary(rawStdout, marker)
      let stderr = cleanOutput(out.stderr, root)
      const ranPassingTests = out.exitCode === 0
        && summary !== null
        && summary.realTests > 0
        && summary.realPassed > 0
        && summary.failed === 0
        && summary.cancelled === 0
      if (out.exitCode === 0 && !ranPassingTests) {
        stderr = [stderr, 'No passing tests were executed (tests=0, pass=0, or cancelled>0).'].filter(Boolean).join('\n')
      }
      return {
        kind: 'test', sandbox: out.sandbox, passed: ranPassingTests, exitCode: out.exitCode,
        stdout, stderr, targets,
        testsExecuted: summary?.realTests ?? 0,
        testsPassed: summary?.realPassed ?? 0,
        ms: Date.now() - started,
      }
    }
    if (input.kind === 'typecheck') {
      const tsInfo = bundledTypeScript()
      if (!tsInfo) throw new Error('TypeScript compiler is unavailable in this environment.')
      const inherited = resolveProjectCompilerOptions(files['tsconfig.json'], root)
      const compilerOptions: Record<string, unknown> = {
        target: 'es2022',
        module: 'nodenext',
        moduleResolution: 'nodenext',
        strict: true,
        allowImportingTsExtensions: true,
        ...inherited,
        noEmit: true,
        incremental: false,
        composite: false,
        skipLibCheck: true,
        ...(tsInfo.typesDir ? { typeRoots: [tsInfo.typesDir], types: ['node'] } : {}),
      }
      const cfgPath = join(scratch, 'tsconfig.json')
      await writeFile(cfgPath, JSON.stringify({
        compilerOptions,
        files: targets.map(path => join(root, path)),
      }, null, 2), { mode: 0o600 })
      const roDirs = [tsInfo.tsDir, scratch, ...(tsInfo.typesDir ? [tsInfo.typesDir] : [])]
      const fsAllow = [
        `--allow-fs-read=${root}`, `--allow-fs-read=${root}/*`,
        `--allow-fs-read=${scratch}`, `--allow-fs-read=${scratch}/*`,
        `--allow-fs-read=${tsInfo.tsDir}`, `--allow-fs-read=${tsInfo.tsDir}/*`,
        ...(tsInfo.typesDir ? [`--allow-fs-read=${tsInfo.typesDir}`, `--allow-fs-read=${tsInfo.typesDir}/*`] : []),
      ]
      const argv = [nodeReal, '--permission', ...fsAllow, tsInfo.tscBin, '-p', cfgPath, '--noEmit']
      const out = await execIsolated(argv, root, roDirs, [], baseEnv, signal)
      signal.throwIfAborted()
      return {
        kind: 'typecheck', sandbox: out.sandbox, passed: out.exitCode === 0, exitCode: out.exitCode,
        stdout: cleanOutput(out.stdout, root), stderr: cleanOutput(out.stderr, root),
        targets, ms: Date.now() - started,
      }
    }
    // kind === 'syntax'
    let sandbox: ProjectCheckSandbox = seatbeltAvailable() ? 'seatbelt+node-permission' : 'bwrap+node-permission'
    const stdouts: string[] = []
    const stderrs: string[] = []
    for (const target of targets) {
      signal.throwIfAborted()
      const argv = [
        nodeReal, '--permission',
        `--allow-fs-read=${root}`, `--allow-fs-read=${root}/*`,
        '--check', target,
      ]
      const out = await execIsolated(argv, root, [], [], baseEnv, signal)
      sandbox = out.sandbox
      if (out.stdout) stdouts.push(cleanOutput(out.stdout, root))
      if (out.stderr) stderrs.push(cleanOutput(out.stderr, root))
      if (out.exitCode !== 0) {
        return {
          kind: 'syntax', sandbox, passed: false, exitCode: out.exitCode,
          stdout: stdouts.join('\n'), stderr: stderrs.join('\n'),
          targets, ms: Date.now() - started,
        }
      }
    }
    return {
      kind: 'syntax', sandbox, passed: true, exitCode: 0,
      stdout: stdouts.join('\n') || `Syntax OK (${targets.length} file${targets.length === 1 ? '' : 's'})`,
      stderr: stderrs.join('\n'), targets, ms: Date.now() - started,
    }
  } finally {
    await Promise.allSettled([
      rm(root, { recursive: true, force: true }),
      rm(scratch, { recursive: true, force: true }),
      rm(meta, { recursive: true, force: true }),
    ])
  }
}
