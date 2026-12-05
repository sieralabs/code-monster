import { execFile } from 'node:child_process'
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline/promises'
import { promisify } from 'node:util'
import { generateObject } from 'ai'
import { execa } from 'execa'
import { z } from 'zod'
import { MODELS, MONSTER_CONFIG } from '../config.js'
import { runGatekeeper, type GatekeeperResult } from '../gatekeeper.js'
import { appendLesson } from '../memory.js'
import { runRustRuntime } from '../runtime-rust.js'
import { formatPackedContext, type PackedContextInput } from './specialists.js'
import type { Finding } from './schema.js'

const execFileAsync = promisify(execFile)

export interface PatchGenerationInput {
  finding: Finding
  filePath: string
  fileContent: string
  packedContext: PackedContextInput
  feedback?: string
  attempt: number
  maxAttempts: number
}

export interface GeneratedPatch {
  patch: string
  explanation?: string
}

export type PatchGenerator = (input: PatchGenerationInput) => Promise<GeneratedPatch>

export interface RelatedTestResult {
  kind: 'typescript' | 'rust'
  command: string
  args: string[]
  passed: boolean
  skipped: boolean
  reason?: string
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
}

export interface VerifyFixInput {
  cwd: string
  finding: Finding
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface FixVerification {
  passed: boolean
  gatekeeper: GatekeeperResult
  tests: RelatedTestResult[]
  failureSummary: string[]
}

export type FixVerifier = (input: VerifyFixInput) => Promise<FixVerification>

export interface FixerPrompt {
  decide: (input: {
    finding: Finding
    patch: string
    explanation?: string
  }) => Promise<'apply' | 'ignore'>
  reason: (finding: Finding) => Promise<string>
  close?: () => void
}

export interface FixerOptions {
  workspace?: string
  findings: readonly Finding[]
  packedContext?: PackedContextInput
  headSha?: string
  changedFiles?: readonly string[]
  patchPath?: string
  maxRetries?: number
  interactive?: boolean
  prompter?: FixerPrompt
  generatePatch?: PatchGenerator
  verifyFix?: FixVerifier
  testTimeoutMs?: number
}

export interface FixAttempt {
  attempt: number
  patch?: string
  explanation?: string
  verified: boolean
  error?: string
  verification?: FixVerification
}

export type FixerFindingStatus = 'verified' | 'applied' | 'ignored' | 'failed' | 'skipped'

export interface FixerFindingResult {
  finding: Finding
  status: FixerFindingStatus
  attempts: FixAttempt[]
  patch?: string
  patchPath?: string
  applyError?: string
  ignoreReason?: string
}

export interface FixerRunResult {
  results: FixerFindingResult[]
  patchPath: string
  verifiedCount: number
  appliedCount: number
  ignoredCount: number
  failedCount: number
  skippedCount: number
}

export interface PreparedFixWorktree {
  path: string
  baselineTree: string
  cleanup: () => Promise<void>
}

const outputText = (value: unknown): string => (typeof value === 'string' ? value : '')

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const gitResult = async (cwd: string, args: string[]) =>
  execa('git', ['-C', cwd, ...args], {
    reject: false,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  })

const gitRawOrThrow = async (cwd: string, args: string[]): Promise<string> => {
  const result = await gitResult(cwd, args)
  if (result.failed) {
    const detail =
      outputText(result.stderr).trim() ||
      outputText(result.stdout).trim() ||
      result.shortMessage ||
      result.message
    throw new Error(`git ${args.join(' ')} failed: ${detail}`)
  }
  return outputText(result.stdout)
}

const gitOrThrow = async (cwd: string, args: string[]): Promise<string> =>
  (await gitRawOrThrow(cwd, args)).trim()

const readStagedFile = async (
  workspace: string,
  file: string
): Promise<Buffer | null> => {
  try {
    const result = (await execFileAsync('git', ['-C', workspace, 'show', `:${file}`], {
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
    })) as unknown as { stdout: Buffer }
    return result.stdout
  } catch {
    return null
  }
}

const resolveInside = (root: string, file: string): string => {
  const target = resolve(root, file)
  const offset = relative(root, target)
  if (offset.startsWith('..') || isAbsolute(offset)) {
    throw new Error(`Finding path escapes the repository: ${file}`)
  }
  return target
}

const linkDependencyDirectory = async (
  workspace: string,
  worktree: string,
  name: string
): Promise<void> => {
  const source = join(workspace, name)
  const target = join(worktree, name)
  if (!existsSync(source) || existsSync(target)) return
  try {
    await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    // Dependency mirrors are an optimization; verification still reports the failure.
  }
}

const copyReviewState = async (
  workspace: string,
  worktree: string,
  files: readonly string[]
): Promise<void> => {
  for (const file of new Set(files)) {
    const staged = await readStagedFile(workspace, file)
    const target = resolveInside(worktree, file)
    if (staged) {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, staged)
      continue
    }

    const source = resolveInside(workspace, file)
    if (existsSync(source)) {
      await mkdir(dirname(target), { recursive: true })
      await copyFile(source, target)
    } else {
      await rm(target, { force: true })
    }
  }
}

/** Create a detached, temporary worktree and capture the exact pre-fix tree. */
export const prepareFixWorktree = async (options: {
  workspace: string
  headSha?: string
  changedFiles?: readonly string[]
}): Promise<PreparedFixWorktree> => {
  const workspace = resolve(options.workspace)
  const parent = await mkdtemp(join(tmpdir(), 'monster-fixer-'))
  const worktree = join(parent, 'repo')

  try {
    await gitOrThrow(workspace, [
      'worktree',
      'add',
      '--detach',
      worktree,
      options.headSha ?? 'HEAD',
    ])

    if (!options.headSha && options.changedFiles && options.changedFiles.length > 0) {
      await copyReviewState(workspace, worktree, options.changedFiles)
    }
    await linkDependencyDirectory(workspace, worktree, 'node_modules')

    await gitOrThrow(worktree, ['add', '-A'])
    const baselineTree = await gitOrThrow(worktree, ['write-tree'])

    return {
      path: worktree,
      baselineTree,
      cleanup: async () => {
        await gitResult(workspace, ['worktree', 'remove', '--force', worktree])
        await rm(parent, { recursive: true, force: true }).catch(() => {})
      },
    }
  } catch (error) {
    await gitResult(workspace, ['worktree', 'remove', '--force', worktree]).catch(
      () => {}
    )
    await rm(parent, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

const resetWorktreeToBaseline = async (
  worktree: string,
  baselineTree: string,
  workspace: string
): Promise<void> => {
  await gitOrThrow(worktree, ['read-tree', baselineTree])
  await gitOrThrow(worktree, ['checkout-index', '-f', '-a'])
  await gitOrThrow(worktree, ['clean', '-fdx'])
  await linkDependencyDirectory(workspace, worktree, 'node_modules')
}

/** Extract a unified diff when a model wraps it in prose or a markdown fence. */
export const extractUnifiedDiff = (raw: string): string => {
  let text = raw.trim()
  const fence = text.match(/^```(?:diff|patch)?\s*\n([\s\S]*?)\n?```$/i)
  if (fence) text = fence[1].trim()

  const lines = text.split('\n')
  const start = lines.findIndex(
    (line) => line.startsWith('diff --git ') || line.startsWith('--- ')
  )
  if (start >= 0) text = lines.slice(start).join('\n').trim()

  if (!text.includes('+++') || !text.includes('@@')) {
    throw new Error('Generated fix did not contain a valid unified diff')
  }
  return `${text}\n`
}

const truncateText = (text: string, maxLength: number): string =>
  text.length > maxLength ? `${text.slice(0, maxLength)}\n...[truncated]` : text

const buildPatchPrompt = (input: PatchGenerationInput): string => {
  const context = truncateText(formatPackedContext(input.packedContext), 24_000)
  const source = truncateText(input.fileContent, 16_000)
  const feedback = input.feedback
    ? `\n\nPrevious verification failure feedback:\n${input.feedback}`
    : ''

  return `Produce the smallest safe code fix for this verified review finding.

Finding:
- file: ${input.finding.file}
- line: ${input.finding.line}
- severity: ${input.finding.severity}
- problem: ${input.finding.message}
- requested fix: ${input.finding.suggestion}

Attempt ${input.attempt} of ${input.maxAttempts}.

Requirements:
- Return a unified diff that applies with git apply from the repository root.
- Change only what is required to correct the defect.
- Do not add explanatory comments, unrelated formatting, or test-only weakening.
- Preserve public interfaces unless the finding requires changing one.
- The patch field must contain only the raw unified diff, not markdown.

Current file content at ${input.filePath}:
\`\`\`text
${source}
\`\`\`

Packed review context:
\`\`\`text
${context}
\`\`\`${feedback}`
}

const GeneratedPatchSchema = z.strictObject({
  patch: z.string().min(1),
  explanation: z.string().min(1),
})

/** Generate a candidate unified diff with the configured reasoning model. */
export const generateFixPatch: PatchGenerator = async (input) => {
  const { object } = await generateObject({
    model: MODELS.reasoning,
    schema: GeneratedPatchSchema,
    schemaName: 'verified_code_fix',
    schemaDescription: 'A minimal unified-diff fix for one correctness finding',
    prompt: buildPatchPrompt(input),
  })

  return object
}

const executableName = (name: string): string =>
  process.platform === 'win32' && ['npm', 'npx'].includes(name) ? `${name}.cmd` : name

const runTestCommand = async (
  kind: 'typescript' | 'rust',
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<RelatedTestResult> => {
  const started = performance.now()
  const result = await execa(command, args, {
    cwd,
    env,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    preferLocal: true,
    reject: false,
  })
  const stdout = outputText(result.stdout)
  const stderrOutput = outputText(result.stderr)
  const passed = !result.failed

  return {
    kind,
    command,
    args,
    passed,
    skipped: false,
    exitCode: result.exitCode ?? null,
    stdout,
    stderr:
      stderrOutput ||
      (passed || stdout ? '' : result.shortMessage || result.message || 'test failed'),
    durationMs: Math.round(performance.now() - started),
  }
}

const skippedTest = (kind: 'typescript' | 'rust', reason: string): RelatedTestResult => ({
  kind,
  command: '',
  args: [],
  passed: true,
  skipped: true,
  reason,
  exitCode: null,
  stdout: '',
  stderr: '',
  durationMs: 0,
})

interface PackageJsonForTests {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const readPackageJson = async (cwd: string): Promise<PackageJsonForTests | null> => {
  try {
    return JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

const hasDependency = (packageJson: PackageJsonForTests, name: string): boolean =>
  Boolean(packageJson.dependencies?.[name] || packageJson.devDependencies?.[name])

const typeScriptTestCommand = (
  packageJson: PackageJsonForTests,
  file: string
): { command: string; args: string[] } | null => {
  const testScript = packageJson.scripts?.test
  if (!testScript) return null

  if (testScript.includes('vitest') || hasDependency(packageJson, 'vitest')) {
    return {
      command: executableName('npx'),
      args: ['vitest', 'run', '--related', file],
    }
  }
  if (testScript.includes('jest') || hasDependency(packageJson, 'jest')) {
    return {
      command: executableName('npx'),
      args: ['jest', '--runInBand', '--findRelatedTests', file],
    }
  }
  return { command: executableName('npm'), args: ['test'] }
}

const runRelatedTests = async (input: VerifyFixInput): Promise<RelatedTestResult[]> => {
  const file = input.finding.file
  const timeoutMs = input.timeoutMs ?? 120_000
  if (extname(file) === '.rs') {
    const result = await runRustRuntime({
      cwd: input.cwd,
      changedFiles: [file],
      timeoutMs,
      env: input.env,
    })
    return [
      {
        kind: 'rust',
        command: result.command,
        args: result.args,
        passed: result.passed || result.skipped,
        skipped: result.skipped,
        reason: result.reason,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
      },
    ]
  }

  if (!['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts'].includes(extname(file))) {
    return [skippedTest('typescript', 'No TypeScript or JavaScript test target')]
  }

  const packageJson = await readPackageJson(input.cwd)
  if (!packageJson) return [skippedTest('typescript', 'No package.json found')]
  const plan = typeScriptTestCommand(packageJson, file)
  if (!plan) return [skippedTest('typescript', 'No test script found')]

  return [
    await runTestCommand(
      'typescript',
      plan.command,
      plan.args,
      input.cwd,
      timeoutMs,
      input.env
    ),
  ]
}

/** Verify a candidate fix with compile/lint gates and the closest available tests. */
export const verifyFixWithGates: FixVerifier = async (input) => {
  const gatekeeper = await runGatekeeper({ cwd: input.cwd, env: input.env })
  if (!gatekeeper.passed) {
    return {
      passed: false,
      gatekeeper,
      tests: [],
      failureSummary: gatekeeper.failureSummary,
    }
  }

  const tests = await runRelatedTests(input)
  const failedTests = tests.filter((test) => !test.passed && !test.skipped)
  return {
    passed: failedTests.length === 0,
    gatekeeper,
    tests,
    failureSummary: failedTests.map(
      (test) =>
        `${test.kind} tests failed: ${(test.stderr || test.stdout).split('\n')[0] ?? ''}`
    ),
  }
}

const createInteractivePrompter = (): FixerPrompt => {
  const readline = createInterface({ input: process.stdin, output: process.stdout })

  return {
    decide: async ({ finding, patch, explanation }) => {
      for (;;) {
        const answer = (
          await readline.question(
            `\n[${finding.severity}] ${finding.file}:${finding.line} ${finding.message}\n[A]pply / [D]iff / [I]gnore? `
          )
        )
          .trim()
          .toLowerCase()

        if (answer === 'a' || answer === 'apply') return 'apply'
        if (answer === 'i' || answer === 'ignore') return 'ignore'
        if (answer === 'd' || answer === 'diff') {
          if (explanation) process.stdout.write(`\n${explanation}\n`)
          process.stdout.write(`\n${patch}\n`)
        }
      }
    },
    reason: async () => {
      const reason = await readline.question(
        'Reason to remember for ignoring this finding? '
      )
      return reason.trim() || 'No reason provided'
    },
    close: () => readline.close(),
  }
}

const writePatchFile = async (patchPath: string, patch: string): Promise<void> => {
  await mkdir(dirname(patchPath), { recursive: true })
  await appendFile(patchPath, patch.endsWith('\n') ? patch : `${patch}\n`, 'utf8')
}

const feedbackForAttempt = (attempt: FixAttempt): string => {
  if (attempt.error) return attempt.error
  return attempt.verification?.failureSummary.join('\n') ?? 'verification failed'
}

const applyPatchToWorkspace = async (
  workspace: string,
  patch: string,
  parent: string
): Promise<void> => {
  const patchFile = join(parent, 'apply.patch')
  await writeFile(patchFile, patch, 'utf8')
  await gitOrThrow(workspace, ['apply', '--whitespace=nowarn', patchFile])
}

const ignoreFinding = async (
  workspace: string,
  finding: Finding,
  reason: string
): Promise<void> => {
  const reasonTag = reason.replaceAll(',', ';').replaceAll('[', '(').replaceAll(']', ')')
  await appendLesson(workspace, {
    text: `${finding.message} is a false positive; do not report it.`,
    tags: ['ignored-finding', `reason:${reasonTag}`],
  })
}

/**
 * Generate, verify, export, and optionally apply fixes for critical findings.
 * Every candidate is isolated in a temporary linked worktree before verification.
 */
export const runFixer = async (options: FixerOptions): Promise<FixerRunResult> => {
  const workspace = resolve(options.workspace ?? process.cwd())
  const patchPath = options.patchPath ?? '/tmp/monster.patch'
  const maxRetries = options.maxRetries ?? MONSTER_CONFIG.maxFixRetries
  const maxAttempts = maxRetries + 1
  const generatePatch = options.generatePatch ?? generateFixPatch
  const verifyFix = options.verifyFix ?? verifyFixWithGates
  const critical = options.findings.filter(
    (finding) => finding.severity >= MONSTER_CONFIG.minSeverityToAutoFix
  )
  const results: FixerFindingResult[] = []

  if (critical.length > 0) {
    await mkdir(dirname(patchPath), { recursive: true })
    await writeFile(patchPath, '', 'utf8')
  }

  const interactive = options.interactive ?? Boolean(process.stdin.isTTY)
  const ownsPrompter = interactive && !options.prompter
  const prompter = interactive
    ? (options.prompter ?? createInteractivePrompter())
    : undefined

  try {
    for (const finding of critical) {
      const attempts: FixAttempt[] = []
      let verifiedPatch: string | undefined
      let verifiedExplanation: string | undefined
      let prepared: PreparedFixWorktree | undefined

      try {
        prepared = await prepareFixWorktree({
          workspace,
          headSha: options.headSha,
          changedFiles:
            options.changedFiles && options.changedFiles.length > 0
              ? options.changedFiles
              : [finding.file],
        })
        const filePath = resolveInside(prepared.path, finding.file)
        const fileContent = existsSync(filePath) ? await readFile(filePath, 'utf8') : ''

        for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber++) {
          const feedback =
            attempts.length > 0
              ? feedbackForAttempt(attempts[attempts.length - 1])
              : undefined
          const attempt: FixAttempt = { attempt: attemptNumber, verified: false }

          try {
            if (attemptNumber > 1) {
              await resetWorktreeToBaseline(
                prepared.path,
                prepared.baselineTree,
                workspace
              )
            }
            const generated = await generatePatch({
              finding,
              filePath: finding.file,
              fileContent,
              packedContext: options.packedContext ?? '',
              feedback,
              attempt: attemptNumber,
              maxAttempts,
            })
            const patch = extractUnifiedDiff(generated.patch)
            attempt.patch = patch
            attempt.explanation = generated.explanation

            const candidatePath = join(
              dirname(prepared.path),
              `candidate-${attemptNumber}.patch`
            )
            await writeFile(candidatePath, patch, 'utf8')
            await gitOrThrow(prepared.path, ['apply', '--check', candidatePath])
            await gitOrThrow(prepared.path, ['apply', candidatePath])

            const verification = await verifyFix({
              cwd: prepared.path,
              finding,
              timeoutMs: options.testTimeoutMs,
            })
            attempt.verification = verification
            attempt.verified = verification.passed
            if (!verification.passed) {
              attempt.error =
                verification.failureSummary.join('\n') || 'verification failed'
              attempts.push(attempt)
              continue
            }

            await gitOrThrow(prepared.path, ['add', '-A'])
            const fixedTree = await gitOrThrow(prepared.path, ['write-tree'])
            const exportedPatchOutput = await gitRawOrThrow(prepared.path, [
              'diff',
              '--no-color',
              '--src-prefix=a/',
              '--dst-prefix=b/',
              prepared.baselineTree,
              fixedTree,
            ])
            const exportedPatch = exportedPatchOutput.endsWith('\n')
              ? exportedPatchOutput
              : `${exportedPatchOutput}\n`
            if (!exportedPatch.trim()) {
              attempt.error = 'verified patch produced an empty diff'
              attempts.push(attempt)
              continue
            }

            verifiedPatch = exportedPatch
            verifiedExplanation = generated.explanation
            attempts.push(attempt)
            await writePatchFile(patchPath, exportedPatch)
            break
          } catch (error) {
            attempt.error = errorMessage(error)
            attempts.push(attempt)
          }
        }
      } catch (error) {
        attempts.push({ attempt: 0, verified: false, error: errorMessage(error) })
      }

      if (!verifiedPatch) {
        results.push({ finding, status: 'failed', attempts, patchPath })
        if (prepared) await prepared.cleanup()
        continue
      }

      let status: FixerFindingStatus = 'verified'
      let applyError: string | undefined
      let ignoreReason: string | undefined

      if (interactive && prompter) {
        const decision = await prompter.decide({
          finding,
          patch: verifiedPatch,
          explanation: verifiedExplanation,
        })
        if (decision === 'apply') {
          try {
            await applyPatchToWorkspace(
              workspace,
              verifiedPatch,
              dirname(prepared?.path ?? patchPath)
            )
            status = 'applied'
          } catch (error) {
            applyError = errorMessage(error)
          }
        } else {
          ignoreReason = await prompter.reason(finding)
          await ignoreFinding(workspace, finding, ignoreReason)
          status = 'ignored'
        }
      }

      results.push({
        finding,
        status,
        attempts,
        patch: verifiedPatch,
        patchPath,
        applyError,
        ignoreReason,
      })
      if (prepared) await prepared.cleanup()
    }
  } finally {
    if (ownsPrompter) prompter?.close?.()
  }

  for (const finding of options.findings.filter(
    (entry) => entry.severity < MONSTER_CONFIG.minSeverityToAutoFix
  )) {
    results.push({ finding, status: 'skipped', attempts: [] })
  }

  return {
    results,
    patchPath,
    verifiedCount: results.filter((result) =>
      ['verified', 'applied', 'ignored'].includes(result.status)
    ).length,
    appliedCount: results.filter((result) => result.status === 'applied').length,
    ignoredCount: results.filter((result) => result.status === 'ignored').length,
    failedCount: results.filter((result) => result.status === 'failed').length,
    skippedCount: results.filter((result) => result.status === 'skipped').length,
  }
}
