import { execFile } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface RustModuleResolution {
  /** Rust test-name filters in module-path form, for example `foo::bar`. */
  modules: string[]
  /** True when the change can affect the crate broadly and cannot safely be narrowed. */
  requiresFullRun: boolean
  rustFiles: string[]
}

export interface RustRuntimeOptions {
  cwd?: string
  /** Explicit nextest test-name filters. Prefer this when Lane 2 already resolved modules. */
  affectedModules?: string[]
  /** Changed workspace-relative files used to derive affected Rust modules. */
  changedFiles?: string[]
  /** Explicitly widen to the full suite when the change cannot be module-scoped. */
  requiresFullRun?: boolean
  extraArgs?: string[]
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface RustRuntimeResult {
  passed: boolean
  skipped: boolean
  reason?: string
  affectedModules: string[]
  requiresFullRun: boolean
  command: string
  args: string[]
  exitCode: number | null
  stdout: string
  stderr: string
  failureSummary?: string
  durationMs: number
}

interface ExecError {
  code?: number | string
  stdout?: string
  stderr?: string
  message?: string
}

const normalizePath = (file: string): string =>
  file.replaceAll('\\', '/').replace(/^\.\//, '')

const rustModuleSegment = (segment: string): string | undefined => {
  const stem = segment.endsWith('.rs') ? segment.slice(0, -3) : segment
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem) ? stem : undefined
}

/** Map one Rust source/test file to the narrowest stable nextest module filter. */
export const rustModuleForFile = (file: string): string | undefined => {
  const parts = normalizePath(file).split('/').filter(Boolean)
  const fileName = parts.at(-1)
  if (!fileName?.endsWith('.rs')) return undefined

  const testsIndex = parts.indexOf('tests')
  if (testsIndex >= 0 && testsIndex === parts.length - 2) {
    return rustModuleSegment(fileName)
  }

  const sourceIndex = parts.lastIndexOf('src')
  if (sourceIndex < 0 || sourceIndex >= parts.length - 1) return undefined

  const moduleParts = parts.slice(sourceIndex + 1)
  if (moduleParts[0] === 'bin') return undefined
  if (
    moduleParts.length === 1 &&
    ['lib.rs', 'main.rs', 'mod.rs'].includes(moduleParts[0])
  ) {
    return undefined
  }
  if (moduleParts.at(-1) === 'mod.rs') moduleParts.pop()
  else moduleParts[moduleParts.length - 1] = moduleParts.at(-1)?.slice(0, -3) ?? ''

  const segments = moduleParts.map(rustModuleSegment)
  if (segments.some((segment) => segment === undefined) || segments.length === 0) {
    return undefined
  }
  return segments.join('::')
}

/** Derive nextest filters from changed files, widening to a full run for crate-wide changes. */
export const resolveAffectedRustTestModules = (
  changedFiles: string[]
): RustModuleResolution => {
  const modules = new Set<string>()
  const rustFiles: string[] = []
  let requiresFullRun = false

  for (const changedFile of changedFiles) {
    const file = normalizePath(changedFile)
    const isRustFile = file.endsWith('.rs')
    const isCargoManifest = /(^|\/)Cargo\.(toml|lock)$/.test(file)
    if (!isRustFile && !isCargoManifest) continue

    rustFiles.push(file)
    if (isCargoManifest || /(^|\/)build\.rs$/.test(file)) {
      requiresFullRun = true
      continue
    }

    const module = rustModuleForFile(file)
    if (module) modules.add(module)
    else requiresFullRun = true
  }

  return {
    modules: requiresFullRun ? [] : [...modules].sort(),
    requiresFullRun,
    rustFiles,
  }
}

const firstOutputLine = (stdout: string, stderr: string): string => {
  const output = stderr.trim() || stdout.trim()
  const firstLine = output
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  return firstLine ?? 'cargo nextest exited unsuccessfully'
}

/**
 * Run cargo nextest for affected Rust modules only.
 *
 * `requiresFullRun` intentionally means no positional filter: crate-wide changes such as
 * Cargo.toml, build.rs, lib.rs, or main.rs can affect tests outside a single module.
 */
export const runRustRuntime = async (
  options: RustRuntimeOptions = {}
): Promise<RustRuntimeResult> => {
  const started = performance.now()
  const cwd = resolve(options.cwd ?? process.cwd())
  const timeoutMs = options.timeoutMs ?? 120_000

  let modules: string[] | undefined = options.affectedModules
  let requiresFullRun = options.requiresFullRun ?? false
  if (modules === undefined && options.changedFiles !== undefined) {
    const resolution = resolveAffectedRustTestModules(options.changedFiles)
    modules = resolution.modules
    requiresFullRun = resolution.requiresFullRun
    if (!requiresFullRun && resolution.rustFiles.length > 0 && modules.length === 0) {
      return {
        passed: true,
        skipped: true,
        reason: 'No affected Rust test modules could be derived',
        affectedModules: [],
        requiresFullRun,
        command: 'cargo',
        args: [],
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: Math.round(performance.now() - started),
      }
    }
    if (!requiresFullRun && resolution.rustFiles.length === 0) {
      return {
        passed: true,
        skipped: true,
        reason: 'No Rust files changed',
        affectedModules: [],
        requiresFullRun,
        command: 'cargo',
        args: [],
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: Math.round(performance.now() - started),
      }
    }
  }

  if (modules !== undefined && modules.length === 0 && !requiresFullRun) {
    return {
      passed: true,
      skipped: true,
      reason: 'No affected Rust modules provided',
      affectedModules: [],
      requiresFullRun,
      command: 'cargo',
      args: [],
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: Math.round(performance.now() - started),
    }
  }

  const filters = requiresFullRun ? [] : (modules ?? [])
  const args = [
    'nextest',
    'run',
    '--no-fail-fast',
    ...(options.extraArgs ?? []),
    ...filters,
  ]

  try {
    const { stdout, stderr } = await execFileAsync('cargo', args, {
      cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
      maxBuffer: 32 * 1024 * 1024,
    })
    return {
      passed: true,
      skipped: false,
      affectedModules: filters,
      requiresFullRun,
      command: 'cargo',
      args,
      exitCode: 0,
      stdout,
      stderr,
      durationMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    const err = error as ExecError
    const stdout = err.stdout ?? ''
    const stderr = err.stderr || err.message || String(error)
    return {
      passed: false,
      skipped: false,
      affectedModules: filters,
      requiresFullRun,
      command: 'cargo',
      args,
      exitCode: typeof err.code === 'number' ? err.code : null,
      stdout,
      stderr,
      failureSummary: firstOutputLine(stdout, stderr),
      durationMs: Math.round(performance.now() - started),
    }
  }
}
