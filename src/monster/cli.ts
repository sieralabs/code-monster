#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { runPipeline, type PipelineResult } from './pipeline.js'

interface ParsedArgs {
  command?: string
  workspace: string
  baseSha?: string
  headSha?: string
  json: boolean
  fix: boolean
  interactive: boolean
  force: boolean
  directBase: boolean
  help: boolean
}

const usage = `Usage:
  monster review [--workspace <path>] [--base <sha> --head <sha>] [--json] [--no-fix] [--no-interactive]
  monster init [--workspace <path>] [--force]

Commands:
  review  Run the full review pipeline on a diff or the staged changes
  init    Install the pre-push hook that blocks critical findings
`

const parseArgs = (argv: string[]): ParsedArgs => {
  const firstIsHelp = argv[0] === '--help' || argv[0] === '-h'
  const parsed: ParsedArgs = {
    command: firstIsHelp ? undefined : argv[0],
    workspace: process.cwd(),
    json: false,
    fix: true,
    interactive: process.stdin.isTTY && !process.env.CI,
    force: false,
    directBase: false,
    help: firstIsHelp,
  }

  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]
    const value = (): string => {
      const next = argv[++index]
      if (!next) throw new Error(`Missing value for ${arg}`)
      return next
    }

    switch (arg) {
      case '--workspace':
        parsed.workspace = resolve(value())
        break
      case '--base':
        parsed.baseSha = value()
        break
      case '--head':
        parsed.headSha = value()
        break
      case '--json':
        parsed.json = true
        break
      case '--no-fix':
        parsed.fix = false
        break
      case '--no-interactive':
        parsed.interactive = false
        break
      case '--direct-base':
        parsed.directBase = true
        break
      case '--force':
        parsed.force = true
        break
      case '--help':
      case '-h':
        parsed.help = true
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (parsed.json) parsed.interactive = false
  if ((parsed.baseSha && !parsed.headSha) || (!parsed.baseSha && parsed.headSha)) {
    throw new Error('--base and --head must be provided together')
  }
  return parsed
}

const summarizeResult = (result: PipelineResult) => ({
  status: result.status,
  gatekeeper: {
    passed: result.gatekeeper.passed,
    shouldInvokeLLM: result.gatekeeper.shouldInvokeLLM,
    failureSummary: result.gatekeeper.failureSummary,
    durationMs: result.gatekeeper.durationMs,
  },
  reportable: result.reportable,
  critical: result.critical,
  specialistErrors: result.specialists
    ? [
        result.specialists.rust.error,
        result.specialists.typescript.error,
        result.specialists.uiVision.error,
      ].filter((error): error is string => Boolean(error))
    : undefined,
  suppressed: result.judge?.suppressed.map((entry) => ({
    finding: entry.finding,
    reason: entry.reason,
  })),
  runtime: result.runtime
    ? {
        uiPassed: result.runtime.ui?.passed,
        rustPassed: result.runtime.rust?.passed,
        uiSkippedReason: result.runtime.uiSkippedReason,
        rustSkippedReason: result.runtime.rustSkippedReason,
        errors: result.runtime.errors,
      }
    : undefined,
  fixerError: result.fixerError,
  fixer: result.fixer
    ? {
        patchPath: result.fixer.patchPath,
        verifiedCount: result.fixer.verifiedCount,
        appliedCount: result.fixer.appliedCount,
        ignoredCount: result.fixer.ignoredCount,
        failedCount: result.fixer.failedCount,
        results: result.fixer.results.map((entry) => ({
          file: entry.finding.file,
          line: entry.finding.line,
          severity: entry.finding.severity,
          status: entry.status,
          applyError: entry.applyError,
        })),
      }
    : undefined,
})

const printHumanResult = (result: PipelineResult): void => {
  console.log(`Code Monster review: ${result.status}`)
  console.log(`Gatekeeper: ${result.gatekeeper.passed ? 'passed' : 'failed'}`)
  for (const failure of result.gatekeeper.failureSummary) {
    console.log(`  ${failure}`)
  }
  if (result.specialists) {
    for (const specialist of [
      result.specialists.rust,
      result.specialists.typescript,
      result.specialists.uiVision,
    ]) {
      if (specialist.error)
        console.log(`${specialist.specialist} specialist error: review incomplete`)
    }
  }

  if (result.runtime) {
    if (result.runtime.uiSkippedReason) {
      console.log(`Runtime UI: skipped (${result.runtime.uiSkippedReason})`)
    } else if (result.runtime.ui) {
      console.log(`Runtime UI: ${result.runtime.ui.passed ? 'passed' : 'failed'}`)
    }
    if (result.runtime.rustSkippedReason) {
      console.log(`Runtime Rust: skipped (${result.runtime.rustSkippedReason})`)
    } else if (result.runtime.rust) {
      console.log(`Runtime Rust: ${result.runtime.rust.passed ? 'passed' : 'failed'}`)
    }
    for (const error of result.runtime.errors) {
      console.log(`${error.stage}: ${error.error}`)
    }
  }

  if (result.reportable.length === 0) {
    console.log('Findings: none')
  } else {
    console.log(`Findings: ${result.reportable.length}`)
    for (const finding of result.reportable) {
      console.log(
        `  [${finding.severity}] ${finding.file}:${finding.line} ${finding.message}`
      )
      console.log(`    Fix: ${finding.suggestion}`)
    }
  }

  if (result.judge) {
    console.log(`Suppressed by Judge: ${result.judge.suppressed.length}`)
  }
  if (result.fixerError) console.log(`Fixer: ${result.fixerError}`)
  if (result.fixer) {
    console.log(
      `Fixer: ${result.fixer.verifiedCount} verified, ${result.fixer.appliedCount} applied, ${result.fixer.failedCount} failed`
    )
    console.log(`Patches: ${result.fixer.patchPath}`)
    for (const entry of result.fixer.results) {
      if (entry.applyError) console.log(`  ${entry.finding.file}: ${entry.applyError}`)
    }
  }
}

const runReview = async (args: ParsedArgs): Promise<number> => {
  const result = await runPipeline({
    workspace: args.workspace,
    baseSha: args.baseSha,
    forceTwoDotDiff: args.directBase,
    headSha: args.headSha,
    fix: args.fix,
    interactive: args.interactive,
  })

  if (args.json) {
    console.log(JSON.stringify(summarizeResult(result), null, 2))
  } else {
    printHumanResult(result)
  }

  if (result.status !== 'completed') return 1
  return result.critical.length > 0 ? 1 : 0
}

const hookBlock = `#!/bin/sh
# code-monster pre-push start
while read local_ref local_sha remote_ref remote_sha
do
  case "$local_sha" in
    *[!0]*)
      ;;
    *)
      continue
      ;;
  esac

  direct_base=""
  case "$remote_sha" in
    *[!0]*)
      base="$remote_sha"
      if ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then
        direct_base="--direct-base"
      fi
      ;;
    *)
      base=$(git merge-base "$local_sha" "$1/HEAD" 2>/dev/null)
      if [ -z "$base" ]; then
        base=$(git merge-base "$local_sha" "$1/main" 2>/dev/null)
      fi
      if [ -z "$base" ]; then
        base=$(git merge-base "$local_sha" "$1/master" 2>/dev/null)
      fi
      if [ -z "$base" ]; then
        base=$(git hash-object -t tree -w /dev/null 2>/dev/null)
      fi
      if [ -z "$base" ]; then
        echo "code-monster: cannot establish review baseline" >&2
        exit 1
      fi
      ;;
  esac

  if ! monster review --base "$base" --head "$local_sha" --no-fix --no-interactive $direct_base; then
    echo "code-monster: push blocked because critical findings exist" >&2
    exit 1
  fi
done
# code-monster pre-push end
`

const gitOutput = async (workspace: string, args: string[]): Promise<string> => {
  const { stdout } = await execa('git', ['-C', workspace, ...args])
  return stdout.trim()
}

const physicalPath = async (path: string): Promise<string> => {
  const missing: string[] = []
  let current = path
  for (;;) {
    try {
      const resolved = await realpath(current)
      return join(resolved, ...missing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      missing.unshift(basename(current))
      const parent = dirname(current)
      if (parent === current) return path
      current = parent
    }
  }
}

const installPrePushHook = async (workspace: string, force: boolean): Promise<string> => {
  const configuredHooksPath = await execa(
    'git',
    ['-C', workspace, 'config', '--type=path', '--get', 'core.hooksPath'],
    { reject: false }
  )
  const hooksPathScope = await execa(
    'git',
    ['-C', workspace, 'config', '--show-scope', '--get', 'core.hooksPath'],
    { reject: false }
  )
  let hooksDir: string
  if (configuredHooksPath.exitCode === 0 && configuredHooksPath.stdout.trim()) {
    const topLevel = await gitOutput(workspace, ['rev-parse', '--show-toplevel'])
    hooksDir = resolve(topLevel, configuredHooksPath.stdout.trim())
  } else {
    const commonDirOutput = await gitOutput(workspace, ['rev-parse', '--git-common-dir'])
    const commonDir = resolve(workspace, commonDirOutput)
    hooksDir = join(commonDir, 'hooks')
  }
  if (configuredHooksPath.exitCode === 0 && !force) {
    const topLevel = await gitOutput(workspace, ['rev-parse', '--show-toplevel'])
    const physicalTopLevel = await physicalPath(topLevel)
    const physicalHooksDir = await physicalPath(hooksDir)
    const relativeHooksDir = relative(physicalTopLevel, physicalHooksDir)
    const outsideRepository =
      relativeHooksDir === '..' ||
      relativeHooksDir.startsWith(`..${sep}`) ||
      isAbsolute(relativeHooksDir)
    const sharedAbsolutePath =
      hooksPathScope.exitCode === 0 &&
      !hooksPathScope.stdout.startsWith('local') &&
      !hooksPathScope.stdout.startsWith('worktree') &&
      isAbsolute(configuredHooksPath.stdout.trim())
    if (outsideRepository || sharedAbsolutePath) {
      throw new Error(
        `Refusing to modify core.hooksPath at ${hooksDir}; use --force only if this installation should affect locations outside this repository`
      )
    }
  }
  const hookPath = join(hooksDir, 'pre-push')
  await mkdir(hooksDir, { recursive: true })

  let existing = ''
  try {
    existing = await readFile(hookPath, 'utf8')
  } catch {
    existing = ''
  }

  const start = '# code-monster pre-push start'
  const end = '# code-monster pre-push end'
  let next: string
  if (existing.includes(start) && existing.includes(end)) {
    next = existing.replace(
      /#!\/bin\/sh\n# code-monster pre-push start[\s\S]*?# code-monster pre-push end\n?/,
      hookBlock
    )
  } else if (existing.trim()) {
    if (!force) {
      throw new Error(
        `Refusing to compose with existing pre-push hook at ${hookPath}; use --force to replace it after backup`
      )
    }
    const backupPath = `${hookPath}.pre-monster-backup`
    await writeFile(backupPath, existing, 'utf8')
    await chmod(backupPath, 0o755)
    next = hookBlock
  } else {
    next = hookBlock
  }

  const temporaryPath = join(hooksDir, `.pre-push.monster-${randomUUID()}`)
  await writeFile(temporaryPath, next, {
    encoding: 'utf8',
    mode: 0o755,
    flag: 'wx',
  })
  try {
    await chmod(temporaryPath, 0o755)
    await rename(temporaryPath, hookPath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
  return hookPath
}

const runInit = async (args: ParsedArgs): Promise<number> => {
  const hookPath = await installPrePushHook(args.workspace, args.force)
  console.log(`Installed pre-push hook: ${hookPath}`)
  return 0
}

export const main = async (argv = process.argv.slice(2)): Promise<number> => {
  try {
    const args = parseArgs(argv)
    if (args.help) {
      console.log(usage)
      return 0
    }
    if (!args.command) {
      console.log(usage)
      return 2
    }

    switch (args.command) {
      case 'review':
        return await runReview(args)
      case 'init':
        return await runInit(args)
      default:
        throw new Error(`Unknown command: ${args.command}`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
}

const isDirectEntrypoint = (() => {
  if (process.argv[1] === undefined) return false
  try {
    return (
      realpathSync(resolve(process.argv[1])) ===
      realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
})()

if (isDirectEntrypoint) {
  void main().then((code) => {
    process.exitCode = code
  })
}
