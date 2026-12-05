import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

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
  failureSummary: string[]
  durationMs: number
}

export interface GatekeeperOptions {
  cwd?: string
  typescript?: boolean
  rust?: boolean
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

interface ExecError {
  code?: number | string
  stdout?: string
  stderr?: string
  message?: string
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

const localBin = (cwd: string, name: string): string => {
  const executable = process.platform === 'win32' ? `${name}.cmd` : name
  const path = join(cwd, 'node_modules', '.bin', executable)
  return existsSync(path) ? path : name
}

const hasTypeScriptSources = (cwd: string, cap = 500): boolean => {
  if (existsSync(join(cwd, 'tsconfig.json'))) return true

  const pending = [cwd]
  let visited = 0
  while (pending.length > 0 && visited < cap) {
    const directory = pending.pop()
    if (!directory) break

    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (visited >= cap) return false
      visited += 1
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) pending.push(path)
      } else if (entry.isFile() && TYPESCRIPT_EXTENSIONS.has(extname(entry.name))) {
        return true
      }
    }
  }
  return false
}

const truncate = (value: string, maxLength = 1_000): string => {
  const trimmed = value.trim()
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed
}

const runCommand = async (
  language: GatekeeperLanguage,
  tool: GatekeeperTool,
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<GatekeeperCommandResult> => {
  const started = performance.now()
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
      maxBuffer: 32 * 1024 * 1024,
    })
    return {
      language,
      tool,
      command,
      args,
      status: 'passed',
      exitCode: 0,
      stdout,
      stderr,
      durationMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    const err = error as ExecError
    return {
      language,
      tool,
      command,
      args,
      status: 'failed',
      exitCode: typeof err.code === 'number' ? err.code : null,
      stdout: err.stdout ?? '',
      stderr: err.stderr || err.message || String(error),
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
 */
export const runGatekeeper = async (
  options: GatekeeperOptions = {}
): Promise<GatekeeperResult> => {
  const started = performance.now()
  const cwd = resolve(options.cwd ?? process.cwd())
  const timeoutMs = options.timeoutMs ?? 120_000
  const typescriptEnabled = options.typescript ?? hasTypeScriptSources(cwd)
  const rustEnabled = options.rust ?? existsSync(join(cwd, 'Cargo.toml'))

  const languages: GatekeeperLanguage[] = []
  if (typescriptEnabled) languages.push('typescript')
  if (rustEnabled) languages.push('rust')

  const skippedChecks: GatekeeperSkippedCheck[] = []
  const pending: Array<Promise<GatekeeperCommandResult>> = []

  if (typescriptEnabled) {
    pending.push(
      runCommand(
        'typescript',
        'tsc',
        localBin(cwd, 'tsc'),
        ['--noEmit'],
        cwd,
        timeoutMs,
        options.env
      ),
      runCommand(
        'typescript',
        'biome',
        localBin(cwd, 'biome'),
        ['lint', '.'],
        cwd,
        timeoutMs,
        options.env
      )
    )
  } else {
    skippedChecks.push(
      {
        language: 'typescript',
        tool: 'tsc',
        reason: 'No TypeScript sources or tsconfig.json found',
      },
      {
        language: 'typescript',
        tool: 'biome',
        reason: 'No TypeScript sources or tsconfig.json found',
      }
    )
  }

  if (rustEnabled) {
    pending.push(
      runCommand(
        'rust',
        'cargo-clippy',
        'cargo',
        ['clippy', '--', '-D', 'warnings'],
        cwd,
        timeoutMs,
        options.env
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
  const passed = failures.length === 0

  return {
    passed,
    shouldInvokeLLM: passed,
    languages,
    checks,
    skippedChecks,
    failureSummary: failures.map(
      (check) => `${check.tool} failed: ${firstOutputLine(check)}`
    ),
    durationMs: Math.round(performance.now() - started),
  }
}
