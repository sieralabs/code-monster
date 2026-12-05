import { existsSync, readdirSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { directCommandRunner, type CommandRunner } from './sandbox.js'

export type GatekeeperLanguage = 'typescript' | 'rust'
export type GatekeeperTool = 'tsc' | 'biome' | 'cargo-clippy'
export type GatekeeperCheckStatus = 'passed' | 'failed'

export interface GatekeeperCommandResult {
  language: GatekeeperLanguage
  tool: GatekeeperTool
  command: string
  args: string[]
  status: GatekeeperCheckStatus
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
}

export interface GatekeeperSkippedCheck {
  language: GatekeeperLanguage
  tool: GatekeeperTool
  reason: string
}

export interface GatekeeperResult {
  /** True only when every applicable compiler/linter check passed. */
  passed: boolean
  /** Lane 3 runs before any model call; this is the single gate the pipeline must honor. */
  shouldInvokeLLM: boolean
  languages: GatekeeperLanguage[]
  checks: GatekeeperCommandResult[]
  skippedChecks: GatekeeperSkippedCheck[]
  /** Non-command reasons that conservatively block model review, such as incomplete detection. */
  blockingReasons: string[]
  failureSummary: string[]
  durationMs: number
}

export interface GatekeeperOptions {
  cwd?: string
  typescript?: boolean
  rust?: boolean
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  commandRunner?: CommandRunner
}

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'target',
  'dist',
  'build',
  '.next',
  'coverage',
])

const TYPESCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])

type TypeScriptDetection = 'found' | 'absent' | 'incomplete'

const detectTypeScriptSources = (cwd: string, cap = 5_000): TypeScriptDetection => {
  if (existsSync(join(cwd, 'tsconfig.json'))) return 'found'

  const pending = [cwd]
  let visited = 0
  while (pending.length > 0) {
    if (visited >= cap) return 'incomplete'
    const directory = pending.shift()
    if (!directory) break

    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (visited >= cap) return 'incomplete'
      visited += 1
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) pending.push(path)
      } else if (entry.isFile() && TYPESCRIPT_EXTENSIONS.has(extname(entry.name))) {
        return 'found'
      }
    }
  }
  return 'absent'
}

const truncate = (value: string, maxLength = 1_000): string => {
  const trimmed = value.trim()
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed
}

const outputText = (value: unknown): string => (typeof value === 'string' ? value : '')

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const runCommand = async (
  language: GatekeeperLanguage,
  tool: GatekeeperTool,
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  commandRunner: CommandRunner = directCommandRunner
): Promise<GatekeeperCommandResult> => {
  const started = performance.now()
  try {
    const result = await commandRunner(command, args, {
      cwd,
      env,
      timeoutMs,
      preferLocal: true,
    })
    const stdout = outputText(result.stdout)
    const stderrOutput = outputText(result.stderr)
    const passed = !result.failed
    return {
      language,
      tool,
      command,
      args,
      status: passed ? 'passed' : 'failed',
      exitCode: result.exitCode ?? null,
      stdout,
      stderr:
        stderrOutput ||
        (passed || stdout
          ? ''
          : result.shortMessage || result.message || 'Command failed'),
      durationMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    return {
      language,
      tool,
      command,
      args,
      status: 'failed',
      exitCode: null,
      stdout: '',
      stderr: errorMessage(error),
      durationMs: Math.round(performance.now() - started),
    }
  }
}

const firstOutputLine = (check: GatekeeperCommandResult): string => {
  const output = check.stderr.trim() || check.stdout.trim()
  const firstLine = output
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  return firstLine ? truncate(firstLine, 240) : `exit code ${check.exitCode ?? 'unknown'}`
}

/**
 * Run language-native compiler and linter gates before any LLM tokens are spent.
 *
 * The function never throws for a failing compiler/linter: tool output is returned in
 * the result so the review pipeline can decide whether to repair or report it first.
 * If bounded project detection cannot prove whether TypeScript applies, the gate fails
 * closed unless the caller explicitly passes the `typescript` override.
 *
 * Security note: compiler and linter execution is repository-controlled code execution.
 * Callers reviewing untrusted checkouts must establish the outer sandbox and credential
 * boundary; this helper intentionally does not pretend to provide that isolation itself.
 */
export const runGatekeeper = async (
  options: GatekeeperOptions = {}
): Promise<GatekeeperResult> => {
  const started = performance.now()
  const cwd = resolve(options.cwd ?? process.cwd())
  const timeoutMs = options.timeoutMs ?? 120_000
  const typeScriptDetection = detectTypeScriptSources(cwd)
  const typeScriptDetectionIncomplete =
    options.typescript === undefined && typeScriptDetection === 'incomplete'
  const typescriptEnabled =
    options.typescript ??
    (!typeScriptDetectionIncomplete && typeScriptDetection === 'found')
  const rustEnabled = options.rust ?? existsSync(join(cwd, 'Cargo.toml'))

  const languages: GatekeeperLanguage[] = []
  if (typescriptEnabled) languages.push('typescript')
  if (rustEnabled) languages.push('rust')

  const skippedChecks: GatekeeperSkippedCheck[] = []
  const blockingReasons: string[] = []
  const pending: Array<Promise<GatekeeperCommandResult>> = []

  if (typeScriptDetectionIncomplete) {
    blockingReasons.push(
      'TypeScript detection reached its search limit; pass the typescript option explicitly'
    )
  }

  if (typescriptEnabled) {
    pending.push(
      runCommand(
        'typescript',
        'tsc',
        'tsc',
        ['--noEmit'],
        cwd,
        timeoutMs,
        options.env,
        options.commandRunner
      ),
      runCommand(
        'typescript',
        'biome',
        'biome',
        ['lint', '.'],
        cwd,
        timeoutMs,
        options.env,
        options.commandRunner
      )
    )
  } else {
    const reason = typeScriptDetectionIncomplete
      ? 'TypeScript detection incomplete; pass the typescript option explicitly'
      : 'No TypeScript sources or tsconfig.json found'
    skippedChecks.push(
      { language: 'typescript', tool: 'tsc', reason },
      { language: 'typescript', tool: 'biome', reason }
    )
  }

  if (rustEnabled) {
    pending.push(
      runCommand(
        'rust',
        'cargo-clippy',
        'cargo',
        existsSync(join(cwd, 'Cargo.lock'))
          ? ['clippy', '--locked', '--', '-D', 'warnings']
          : ['clippy', '--', '-D', 'warnings'],
        cwd,
        timeoutMs,
        options.env,
        options.commandRunner
      )
    )
  } else {
    skippedChecks.push({
      language: 'rust',
      tool: 'cargo-clippy',
      reason: 'No Cargo.toml found',
    })
  }

  const checks = await Promise.all(pending)
  const failures = checks.filter((check) => check.status === 'failed')
  const passed = failures.length === 0 && blockingReasons.length === 0

  return {
    passed,
    shouldInvokeLLM: passed,
    languages,
    checks,
    skippedChecks,
    blockingReasons,
    failureSummary: [
      ...blockingReasons,
      ...failures.map((check) => `${check.tool} failed: ${firstOutputLine(check)}`),
    ],
    durationMs: Math.round(performance.now() - started),
  }
}
