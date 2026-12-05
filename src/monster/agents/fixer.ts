import { randomUUID, createHash } from 'node:crypto'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline/promises'
import { execa } from 'execa'
import { z } from 'zod'
import { MODELS, MONSTER_CONFIG } from '../config.js'
import { captureReviewState, type ReviewCapture } from '../context-packer.js'
import { findingFingerprint, findingMessageFingerprint } from './finding-identity.js'
import { runGatekeeper, type GatekeeperResult } from '../gatekeeper.js'
import { appendLesson } from '../memory.js'
import { runRustRuntime } from '../runtime-rust.js'
import {
  createVerificationCommandRunner,
  directCommandRunner,
  type CommandRunner,
} from '../sandbox.js'
import { formatPackedContext, type PackedContextInput } from './specialists.js'
import type { Finding } from './schema.js'
import { generateValidatedObject } from './structured-output.js'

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
  changedFiles?: readonly string[]
  dependencyWorkspace?: string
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
  reviewTree?: string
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
  capture?: ReviewCapture
  cleanup: () => Promise<void>
}

const outputText = (value: unknown): string => (typeof value === 'string' ? value : '')

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const gitResult = async (
  cwd: string,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {}
) =>
  execa('git', ['-C', cwd, ...(await filterOverrideArgs(cwd)), ...args], {
    reject: false,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    input: options.input,
    env: {
      GIT_CONFIG_COUNT: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_PREFIX: undefined,
      ...(await filterOverrideEnvironment(cwd)),
      ...options.env,
    },
  })

const gitRawOrThrow = async (
  cwd: string,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<string> => {
  const result = await gitResult(cwd, args, options)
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

/** Create a detached, temporary worktree and materialize the exact captured review tree. */
const copyDependencyDirectory = async (
  workspace: string,
  worktree: string,
  directory: string
): Promise<void> => {
  const source = join(workspace, directory)
  if (!existsSync(source)) return
  await cp(source, join(worktree, directory), {
    recursive: true,
    verbatimSymlinks: true,
  })
}

async function filterOverrideArgs(cwd: string): Promise<string[]> {
  const result = await execa('git', ['-C', cwd, 'config', '--get-regexp', '^filter[.]'], {
    reject: false,
    timeout: 30_000,
    env: {
      GIT_INDEX_FILE: undefined,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_PREFIX: undefined,
    },
  })
  if (result.failed && result.exitCode !== 1) {
    throw new Error(
      outputText(result.stderr) || 'could not read Git filter configuration'
    )
  }
  const drivers = new Set<string>()
  for (const line of outputText(result.stdout).split('\n')) {
    const key = line.split(/\s+/, 1)[0]
    const match = /^filter\.(.+)\.(?:clean|smudge|process)$/i.exec(key)
    if (match) drivers.add(match[1])
  }
  return [...drivers].flatMap((driver) => [
    '-c',
    `filter.${driver}.clean=`,
    '-c',
    `filter.${driver}.smudge=`,
    '-c',
    `filter.${driver}.process=`,
    '-c',
    `filter.${driver}.required=false`,
  ])
}

const filterOverrideEnvironment = async (
  cwd: string
): Promise<Record<string, string | undefined>> => {
  const result = await execa('git', ['-C', cwd, 'config', '--get-regexp', '^filter[.]'], {
    reject: false,
    timeout: 30_000,
    env: {
      GIT_INDEX_FILE: undefined,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_PREFIX: undefined,
    },
  })
  const drivers = new Set<string>()
  if (!result.failed) {
    for (const line of outputText(result.stdout).split('\n')) {
      const key = line.split(/\s+/, 1)[0]
      const match = /^filter\.(.+)\.(?:clean|smudge|process)$/i.exec(key)
      if (match) drivers.add(match[1])
    }
  }
  const keys = [...drivers].flatMap((driver) => [
    `filter.${driver}.clean=`,
    `filter.${driver}.smudge=`,
    `filter.${driver}.process=`,
    `filter.${driver}.required=false`,
  ])
  const preserved: Array<[string, string]> = []
  const inheritedCount = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '', 10)
  if (Number.isSafeInteger(inheritedCount) && inheritedCount > 0) {
    for (let index = 0; index < inheritedCount; index += 1) {
      const key = process.env[`GIT_CONFIG_KEY_${index}`]
      const value = process.env[`GIT_CONFIG_VALUE_${index}`]
      if (
        key !== undefined &&
        value !== undefined &&
        !/^filter\..+\.(?:clean|smudge|process|required)$/i.test(key)
      ) {
        preserved.push([key, value])
      }
    }
  }
  const entries = [
    ...preserved,
    ...keys.map((value): [string, string] => {
      const separator = value.indexOf('=')
      return [value.slice(0, separator), value.slice(separator + 1)]
    }),
  ]
  const env: Record<string, string | undefined> = {
    GIT_CONFIG_COUNT: entries.length > 0 ? String(entries.length) : undefined,
  }
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key
    env[`GIT_CONFIG_VALUE_${index}`] = value
  })
  return env
}

const gitOrThrowWithoutFilters = async (cwd: string, args: string[]): Promise<string> =>
  gitOrThrow(cwd, [...(await filterOverrideArgs(cwd)), ...args])

export const prepareFixWorktree = async (options: {
  workspace: string
  headSha?: string
  reviewTree?: string
  linkDependencies?: boolean
  copyDependencies?: boolean
}): Promise<PreparedFixWorktree> => {
  const workspace = resolve(options.workspace)
  const parent = await mkdtemp(join(tmpdir(), 'monster-fixer-'))
  const worktree = join(parent, 'repo')

  try {
    const stagedCapture = options.headSha
      ? undefined
      : await captureReviewState({ workspace })
    const reviewTree =
      options.reviewTree ??
      (options.headSha
        ? await gitOrThrow(workspace, [
            'rev-parse',
            '--verify',
            `${options.headSha}^{tree}`,
          ])
        : stagedCapture?.scanTree)
    if (!reviewTree) throw new Error('Review tree was not captured')

    let checkoutRevision = options.headSha ?? stagedCapture?.headCommit
    if (!checkoutRevision) {
      const emptyTree = await gitOrThrow(workspace, [
        'hash-object',
        '-t',
        'tree',
        '-w',
        '/dev/null',
      ])
      checkoutRevision = await gitOrThrow(workspace, [
        'commit-tree',
        emptyTree,
        '-m',
        'code-monster empty review baseline',
      ])
    }

    await gitOrThrow(workspace, [
      'worktree',
      'add',
      '--detach',
      '--no-checkout',
      worktree,
      checkoutRevision,
    ])
    await gitOrThrow(worktree, ['read-tree', reviewTree])
    await gitOrThrowWithoutFilters(worktree, ['checkout-index', '-f', '-a'])
    await gitOrThrow(worktree, ['clean', '-fdx'])

    if (options.copyDependencies) {
      await copyDependencyDirectory(workspace, worktree, 'node_modules')
    } else if (options.linkDependencies !== false) {
      await linkDependencyDirectory(workspace, worktree, 'node_modules')
    }

    return {
      path: worktree,
      baselineTree: reviewTree,
      capture: stagedCapture,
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

interface WorktreeIndexEntry {
  mode: string
  oid: string
  path: string
}

const parseGitIndexEntries = (output: string): WorktreeIndexEntry[] => {
  const entries: WorktreeIndexEntry[] = []
  for (const record of output.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const metadata = record.slice(0, tab).split(/\s+/)
    if (metadata.length < 2) continue
    entries.push({ mode: metadata[0], oid: metadata[1], path: record.slice(tab + 1) })
  }
  return entries
}

const hashWorktreeObject = async (
  worktree: string,
  path: string,
  stat: Awaited<ReturnType<typeof lstat>>
): Promise<{ mode: string; oid: string }> => {
  if (stat.isSymbolicLink()) {
    const target = await readlink(join(worktree, path))
    const result = await gitResult(
      worktree,
      ['hash-object', '-w', '--no-filters', '--stdin'],
      { input: target }
    )
    if (result.failed)
      throw new Error(outputText(result.stderr) || 'git hash-object failed')
    return { mode: '120000', oid: outputText(result.stdout).trim() }
  }
  if (!stat.isFile()) {
    throw new Error(`Cannot stage unsupported file type in candidate tree: ${path}`)
  }
  const result = await gitResult(worktree, [
    'hash-object',
    '-w',
    '--no-filters',
    '--',
    path,
  ])
  if (result.failed)
    throw new Error(outputText(result.stderr) || 'git hash-object failed')
  return {
    mode: Number(stat.mode) & 0o111 ? '100755' : '100644',
    oid: outputText(result.stdout).trim(),
  }
}

/** Stage the candidate bytes directly as Git objects so attribute clean filters never execute. */
const writeRawWorktreeTree = async (
  worktree: string,
  mutableFiles: readonly string[] = []
): Promise<string> => {
  const tempDir = await mkdtemp(join(tmpdir(), 'monster-raw-index-'))
  const indexPath = join(tempDir, 'index')
  try {
    const cachedOutput = await gitRawOrThrow(worktree, [
      '-c',
      'core.quotePath=false',
      'ls-files',
      '-z',
      '--cached',
      '--stage',
    ])
    const untrackedOutput = await gitRawOrThrow(worktree, [
      '-c',
      'core.quotePath=false',
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
    ])
    const paths = new Set<string>()
    const entries = new Map<string, WorktreeIndexEntry>()
    const cachedEntries = parseGitIndexEntries(cachedOutput)
    const cachedByPath = new Map(cachedEntries.map((entry) => [entry.path, entry]))
    for (const entry of cachedEntries) paths.add(entry.path)
    for (const path of untrackedOutput.split('\0').filter(Boolean)) paths.add(path)
    const mutable = new Set(mutableFiles)
    for (const path of mutableFiles) paths.add(path)

    for (const path of paths) {
      const cached = cachedByPath.get(path)
      if (cached && !mutable.has(path)) {
        entries.set(path, cached)
        continue
      }
      const absolute = resolveInside(worktree, path)
      let stat: Awaited<ReturnType<typeof lstat>>
      try {
        stat = await lstat(absolute)
      } catch {
        continue
      }
      if (cached?.mode === '160000') {
        if (stat.isDirectory()) entries.set(path, cached)
        continue
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) continue
      const object = await hashWorktreeObject(worktree, path, stat)
      entries.set(path, { ...object, path })
    }

    const input = [...entries.values()]
      .map((entry) => `${entry.mode} ${entry.oid}\t${entry.path}\0`)
      .join('')
    const update = await gitResult(worktree, ['update-index', '-z', '--index-info'], {
      input,
      env: { GIT_INDEX_FILE: indexPath },
    })
    if (update.failed) {
      throw new Error(outputText(update.stderr) || 'git update-index failed')
    }
    return await gitRawOrThrow(worktree, ['write-tree'], {
      env: { GIT_INDEX_FILE: indexPath },
    })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

const filesystemSnapshot = async (worktree: string): Promise<string> => {
  const cachedOutput = await gitRawOrThrow(worktree, [
    '-c',
    'core.quotePath=false',
    'ls-files',
    '-z',
    '--cached',
  ])
  const untrackedOutput = await gitRawOrThrow(worktree, [
    '-c',
    'core.quotePath=false',
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
  ])
  const paths = [
    ...new Set([
      ...cachedOutput.split('\0').filter(Boolean),
      ...untrackedOutput.split('\0').filter(Boolean),
    ]),
  ].sort()
  const entries: string[] = []
  for (const path of paths) {
    try {
      const stat = await lstat(resolveInside(worktree, path))
      let digest: string
      if (stat.isSymbolicLink()) {
        digest = createHash('sha256')
          .update(await readlink(join(worktree, path)))
          .digest('hex')
      } else if (stat.isFile()) {
        digest = createHash('sha256')
          .update(await readFile(join(worktree, path)))
          .digest('hex')
      } else {
        continue
      }
      entries.push(`${path}\0${stat.mode}\0${digest}`)
    } catch {
      entries.push(`${path}\0missing`)
    }
  }
  return entries.join('\n')
}

const resetWorktreeToBaseline = async (
  worktree: string,
  baselineTree: string
): Promise<void> => {
  await gitOrThrow(worktree, ['read-tree', baselineTree])
  await gitOrThrowWithoutFilters(worktree, ['checkout-index', '-f', '-a'])
  await gitOrThrow(worktree, ['clean', '-fdx'])
}

/** Extract a unified diff when a model wraps it in prose or a markdown fence. */
export const extractUnifiedDiff = (raw: string): string => {
  let text = raw
  const fenced = raw.trim().match(/^```(?:diff|patch)?\s*\n([\s\S]*?)\n?```$/i)
  if (fenced) text = fenced[1]

  const lines = text.split('\n')
  const start = lines.findIndex(
    (line) => line.startsWith('diff --git ') || line.startsWith('--- ')
  )
  if (start >= 0) text = lines.slice(start).join('\n')

  if (!text.includes('+++') || !text.includes('@@')) {
    throw new Error('Generated fix did not contain a valid unified diff')
  }
  return text.endsWith('\n') ? text : `${text}\n`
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
  return generateValidatedObject({
    model: MODELS.reasoning,
    schema: GeneratedPatchSchema,
    schemaName: 'verified_code_fix',
    schemaDescription: 'A minimal unified-diff fix for one correctness finding',
    prompt: buildPatchPrompt(input),
  })
}

const executableName = (name: string): string =>
  process.platform === 'win32' && ['npm', 'npx'].includes(name) ? `${name}.cmd` : name

const runTestCommand = async (
  kind: 'typescript' | 'rust',
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  commandRunner: CommandRunner = directCommandRunner
): Promise<RelatedTestResult> => {
  const started = performance.now()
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
  files: readonly string[]
): { command: string; args: string[] } | null => {
  const testScript = packageJson.scripts?.test
  if (!testScript) return null

  if (testScript.includes('vitest')) {
    return {
      command: executableName('npx'),
      args: ['vitest', 'related', '--run', ...files],
    }
  }
  if (/(?:^|[&;|\s])(?:npx\s+)?jest(?:\s|$)/.test(testScript)) {
    return {
      command: executableName('npx'),
      args: ['jest', '--runInBand', '--findRelatedTests', ...files],
    }
  }
  if (hasDependency(packageJson, 'vitest')) {
    return {
      command: executableName('npx'),
      args: ['vitest', 'related', '--run', ...files],
    }
  }
  if (hasDependency(packageJson, 'jest')) {
    return {
      command: executableName('npx'),
      args: ['jest', '--runInBand', '--findRelatedTests', ...files],
    }
  }
  return { command: executableName('npm'), args: ['test'] }
}

const unique = (values: readonly string[]): string[] => [...new Set(values)]

const runRelatedTests = async (
  input: VerifyFixInput,
  commandRunner: CommandRunner
): Promise<RelatedTestResult[]> => {
  const timeoutMs = input.timeoutMs ?? 120_000
  const files = unique(
    input.changedFiles && input.changedFiles.length > 0
      ? input.changedFiles
      : [input.finding.file]
  )
  const rustFiles = files.filter(
    (file) =>
      extname(file) === '.rs' ||
      /(^|\/)Cargo\.(toml|lock)$/.test(file.replaceAll('\\', '/'))
  )
  const typeScriptFiles = files.filter((file) =>
    ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(extname(file))
  )
  const results: RelatedTestResult[] = []

  if (rustFiles.length > 0) {
    const result = await runRustRuntime({
      cwd: input.cwd,
      changedFiles: rustFiles,
      timeoutMs,
      env: input.env,
      commandRunner,
    })
    results.push({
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
    })
  }

  if (typeScriptFiles.length > 0) {
    const packageJson = await readPackageJson(input.cwd)
    if (!packageJson) {
      results.push(skippedTest('typescript', 'No package.json found'))
    } else {
      const plan = typeScriptTestCommand(packageJson, typeScriptFiles)
      if (!plan) {
        results.push(skippedTest('typescript', 'No test script found'))
      } else {
        results.push(
          await runTestCommand(
            'typescript',
            plan.command,
            plan.args,
            input.cwd,
            timeoutMs,
            input.env,
            commandRunner
          )
        )
      }
    }
  }

  if (results.length === 0) {
    return [skippedTest('typescript', 'No TypeScript, JavaScript, or Rust test target')]
  }
  return results
}

/** Verify a candidate fix with compile/lint gates and the closest available tests. */
export const verifyFixWithGates: FixVerifier = async (input) => {
  const commandRunner = createVerificationCommandRunner({
    workspace: input.cwd,
    dependencyWorkspace: input.dependencyWorkspace,
  })
  const gatekeeper = await runGatekeeper({
    cwd: input.cwd,
    env: input.env,
    commandRunner,
  })
  if (!gatekeeper.passed) {
    return {
      passed: false,
      gatekeeper,
      tests: [],
      failureSummary: gatekeeper.failureSummary,
    }
  }

  const tests = await runRelatedTests(input, commandRunner)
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

const writePatchArtifact = async (
  patchPath: string,
  patches: readonly string[]
): Promise<void> => {
  await mkdir(dirname(patchPath), { recursive: true })
  const temporaryPath = join(
    dirname(patchPath),
    `.${basename(patchPath)}.${process.pid}.${randomUUID()}.tmp`
  )
  try {
    await writeFile(temporaryPath, patches.join(''), { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, patchPath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

const decodeGitQuotedPath = (path: string): string => {
  const bytes: number[] = []
  const simpleEscapes: Record<string, number> = {
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
    '\\': 92,
    '"': 34,
  }
  for (let index = 0; index < path.length; index++) {
    const character = path[index]
    if (character !== '\\') {
      bytes.push(...Buffer.from(character, 'utf8'))
      continue
    }
    const next = path[index + 1]
    if (next && /^[0-7]$/.test(next)) {
      const octal = path.slice(index + 1, index + 4)
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8))
        index += 3
        continue
      }
    }
    if (next !== undefined && next in simpleEscapes) {
      bytes.push(simpleEscapes[next])
      index += 1
    } else if (next !== undefined) {
      bytes.push(...Buffer.from(next, 'utf8'))
      index += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

const diffGitTokens = (line: string): string[] => {
  const unquoted = line.match(/^a\/(.*?) b\/(.*)$/)
  if (unquoted) return [`a/${unquoted[1]}`, `b/${unquoted[2]}`]
  return [...line.matchAll(/"((?:\\.|[^"])*)"|(\S+)/g)].map((match) =>
    match[1] === undefined ? match[2] : decodeGitQuotedPath(match[1])
  )
}

const traditionalPatchPath = (line: string): string | undefined => {
  const value = line.slice(4).trim()
  if (!value) return undefined
  if (value.startsWith('"')) {
    const end = value.match(/^"((?:\\.|[^"])*)"/)?.[1]
    return end === undefined ? undefined : decodeGitQuotedPath(end)
  }
  return value.split(/\t/, 1)[0]
}

const hunkLineCounts = (line: string): { oldLines: number; newLines: number } | null => {
  const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
  if (!match) return null
  return {
    oldLines: Number(match[2] ?? '1'),
    newLines: Number(match[4] ?? '1'),
  }
}

export const filesChangedByPatch = (patch: string): string[] => {
  const files: string[] = []
  const lines = patch.split('\n')
  let inHunk = false
  let remainingOld = 0
  let remainingNew = 0

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line.startsWith('diff --git ')) {
      inHunk = false
      const tokens = diffGitTokens(line.slice('diff --git '.length))
      files.push(...tokens.slice(0, 2).filter((token): token is string => Boolean(token)))
      continue
    }
    const hunk = hunkLineCounts(line)
    if (hunk) {
      inHunk = true
      remainingOld = hunk.oldLines
      remainingNew = hunk.newLines
      if (remainingOld === 0 && remainingNew === 0) inHunk = false
      continue
    }
    if (inHunk) {
      if (line.startsWith(' ') || line === '') {
        remainingOld--
        remainingNew--
      } else if (line.startsWith('-')) {
        remainingOld--
      } else if (line.startsWith('+')) {
        remainingNew--
      }
      if (remainingOld <= 0 && remainingNew <= 0 && !line.startsWith('\\')) inHunk = false
      continue
    }
    if (line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) {
      const oldPath = traditionalPatchPath(line)
      const newPath = traditionalPatchPath(lines[index + 1])
      if (oldPath && newPath && oldPath === newPath) {
        files.push(newPath)
        index++
        continue
      }
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const destination = traditionalPatchPath(line)
      if (destination) files.push(destination)
    }
  }

  return [
    ...new Set(
      files
        .map((file) => file.replace(/^[ab]\//, ''))
        .filter((file) => file && file !== '/dev/null')
    ),
  ]
}

const validatePatchPaths = (patch: string): void => {
  const files = filesChangedByPatch(patch)
  if (files.length === 0)
    throw new Error('Generated patch did not identify a destination file')
  for (const file of files) {
    const normalized = file.replaceAll('\\', '/')
    if (
      normalized.startsWith('/') ||
      normalized.split('/').includes('..') ||
      normalized.split('/').includes('.git') ||
      normalized.includes('\0')
    ) {
      throw new Error(`Generated patch contains an unsafe path: ${file}`)
    }
  }
}

const sanitizeModelText = (text: string, maxLength = 2_000): string =>
  text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(?:sk|xox[baprs]|ghp|github_pat|eyJ)[A-Za-z0-9._-]{8,}\b/g, '[redacted]')
    .slice(0, maxLength)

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
  await gitOrThrowWithoutFilters(workspace, [
    'apply',
    '--index',
    '--whitespace=nowarn',
    patchFile,
  ])
}

const ignoreFinding = async (
  workspace: string,
  finding: Finding,
  reason: string
): Promise<void> => {
  const reasonTag = reason.replaceAll(',', ';').replaceAll('[', '(').replaceAll(']', ')')
  const lesson = {
    text: `In ${finding.file.replaceAll('\\', '/')}, ${finding.message} is a false positive; do not report it.`,
    tags: [
      'ignored-finding',
      `file:${encodeURIComponent(finding.file.replaceAll('\\', '/'))}`,
      `fingerprint:${findingFingerprint(finding)}`,
      `message-fingerprint:${findingMessageFingerprint(finding)}`,
      `reason:${reasonTag}`,
    ],
  }
  const gitCommonDir = await gitOrThrow(workspace, ['rev-parse', '--git-common-dir'])
  await appendLesson(resolve(workspace, gitCommonDir), lesson, 'monster-lessons.md')
  await appendLesson(workspace, lesson)
}

/**
 * Generate, verify, export, and optionally apply fixes for critical findings.
 * Candidates are cumulative in one isolated worktree so the exported artifact is
 * a coherent patch series rather than independent alternatives.
 */
export const runFixer = async (options: FixerOptions): Promise<FixerRunResult> => {
  const workspace = resolve(options.workspace ?? process.cwd())
  const patchPath = options.patchPath ?? '/tmp/monster.patch'
  const maxRetries = options.maxRetries ?? MONSTER_CONFIG.maxFixRetries
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('maxRetries must be a non-negative integer')
  }
  const maxAttempts = maxRetries + 1
  const generatePatch = options.generatePatch ?? generateFixPatch
  const verifyFix = options.verifyFix ?? verifyFixWithGates
  const critical = options.findings.filter(
    (finding) => finding.severity >= MONSTER_CONFIG.minSeverityToAutoFix
  )
  const results: FixerFindingResult[] = []
  const verifiedPatches: string[] = []
  const pendingIgnoredFindings: Array<{ finding: Finding; reason: string }> = []
  let interactiveDecisionsFinished = false

  const lessonWriteErrors: string[] = []
  const flushIgnoredFindings = async (): Promise<void> => {
    while (pendingIgnoredFindings.length > 0) {
      const ignored = pendingIgnoredFindings.shift()
      if (!ignored) continue
      try {
        await ignoreFinding(workspace, ignored.finding, ignored.reason)
      } catch (error) {
        lessonWriteErrors.push(errorMessage(error))
      }
    }
  }

  const interactive = options.interactive ?? Boolean(process.stdin.isTTY)
  const ownsPrompter = interactive && !options.prompter
  const prompter = interactive
    ? (options.prompter ?? createInteractivePrompter())
    : undefined

  let prepared: PreparedFixWorktree | undefined
  try {
    if (critical.length > 0) {
      if (options.reviewTree && !options.headSha) {
        const currentReviewTree = (await captureReviewState({ workspace })).scanTree
        if (currentReviewTree !== options.reviewTree) {
          throw new Error(
            'Reviewed index changed before the fix stage; refusing to fix stale findings'
          )
        }
      }
      prepared = await prepareFixWorktree({
        workspace,
        headSha: options.headSha,
        reviewTree: options.reviewTree,
        linkDependencies: false,
      })
    }

    let currentTree = prepared?.baselineTree ?? ''
    for (const finding of critical) {
      if (!prepared) throw new Error('Fix worktree was not prepared')
      const preFindingTree = currentTree
      const attempts: FixAttempt[] = []
      let verifiedPatch: string | undefined
      let verifiedExplanation: string | undefined
      let verifiedChangedFiles: string[] = []
      let candidateTree: string | undefined

      const filePath = resolveInside(prepared.path, finding.file)
      const fileStat = existsSync(filePath) ? await lstat(filePath) : undefined
      if (fileStat && !fileStat.isFile()) {
        attempts.push({
          attempt: 0,
          verified: false,
          error: 'Finding path is not a regular file in the reviewed tree',
        })
      } else {
        const fileContent = existsSync(filePath) ? await readFile(filePath, 'utf8') : ''

        for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber++) {
          const feedback =
            attempts.length > 0
              ? sanitizeModelText(feedbackForAttempt(attempts[attempts.length - 1]))
              : undefined
          const attempt: FixAttempt = { attempt: attemptNumber, verified: false }

          try {
            if (attemptNumber > 1) {
              await resetWorktreeToBaseline(prepared.path, currentTree)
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
            validatePatchPaths(patch)
            attempt.patch = patch
            attempt.explanation = generated.explanation

            const candidatePath = join(
              dirname(prepared.path),
              `candidate-${attemptNumber}.patch`
            )
            await writeFile(candidatePath, patch, { encoding: 'utf8', mode: 0o600 })
            await gitOrThrowWithoutFilters(prepared.path, [
              'apply',
              '--check',
              candidatePath,
            ])
            await gitOrThrowWithoutFilters(prepared.path, ['apply', candidatePath])
            const changedFiles = filesChangedByPatch(patch)
            const patchCandidateTree = await writeRawWorktreeTree(
              prepared.path,
              changedFiles
            )
            await gitOrThrow(prepared.path, ['read-tree', patchCandidateTree])

            const preVerificationSnapshot = await filesystemSnapshot(prepared.path)
            const verification = await verifyFix({
              cwd: prepared.path,
              finding,
              timeoutMs: options.testTimeoutMs,
              changedFiles,
              dependencyWorkspace: workspace,
            })
            attempt.verification = verification

            const postVerificationSnapshot = await filesystemSnapshot(prepared.path)
            if (postVerificationSnapshot !== preVerificationSnapshot) {
              attempt.error = 'verification modified the candidate tree'
              attempt.verified = false
              attempts.push(attempt)
              continue
            }

            attempt.verified = verification.passed
            if (!verification.passed) {
              attempt.error =
                verification.failureSummary.join('\n') || 'verification failed'
              attempts.push(attempt)
              continue
            }

            const exportedPatchOutput = await gitRawOrThrow(prepared.path, [
              'diff',
              '--no-color',
              '--src-prefix=a/',
              '--dst-prefix=b/',
              currentTree,
              patchCandidateTree,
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
            verifiedChangedFiles = changedFiles
            candidateTree = patchCandidateTree
            attempts.push(attempt)
            break
          } catch (error) {
            attempt.error = errorMessage(error)
            attempts.push(attempt)
          }
        }
      }

      if (!verifiedPatch || !candidateTree) {
        results.push({ finding, status: 'failed', attempts, patchPath })
        if (prepared && currentTree !== preFindingTree) {
          currentTree = preFindingTree
        }
        await resetWorktreeToBaseline(prepared.path, currentTree)
        continue
      }

      let status: FixerFindingStatus = 'verified'
      let applyError: string | undefined
      let ignoreReason: string | undefined
      let includeInSeries = true

      if (interactive && prompter) {
        const decision = await prompter.decide({
          finding,
          patch: verifiedPatch,
          explanation: verifiedExplanation,
        })
        if (decision === 'apply') {
          let installed = false
          try {
            const liveReviewTree = (await captureReviewState({ workspace })).scanTree
            const unstaged = await gitResult(workspace, ['diff', '--quiet'])
            if (liveReviewTree !== currentTree || unstaged.failed) {
              applyError =
                'live workspace no longer matches the verified baseline; patch not applied'
            } else {
              await applyPatchToWorkspace(
                workspace,
                verifiedPatch,
                dirname(prepared.path)
              )
              installed = true
              const postApplyVerification = await verifyFix({
                cwd: workspace,
                finding,
                timeoutMs: options.testTimeoutMs,
                changedFiles: verifiedChangedFiles,
                dependencyWorkspace: workspace,
              })
              status = 'applied'
              if (!postApplyVerification.passed) {
                const patchFile = join(dirname(prepared.path), 'apply.patch')
                const rollback = await gitResult(workspace, [
                  'apply',
                  '-R',
                  '--index',
                  '--whitespace=nowarn',
                  patchFile,
                ])
                installed = rollback.failed
                status = rollback.failed ? 'applied' : 'verified'
                const rollbackNote = rollback.failed
                  ? 'rollback failed; manual cleanup required'
                  : 'patch rolled back'
                applyError = `live workspace verification failed; ${rollbackNote}: ${postApplyVerification.failureSummary.join('; ')}`
              }
            }
          } catch (error) {
            if (installed) {
              const patchFile = join(dirname(prepared.path), 'apply.patch')
              const rollback = await gitResult(workspace, [
                'apply',
                '-R',
                '--index',
                '--whitespace=nowarn',
                patchFile,
              ])
              status = rollback.failed ? 'applied' : 'verified'
              applyError = `${errorMessage(error)}; ${
                rollback.failed
                  ? 'rollback failed; manual cleanup required'
                  : 'patch rolled back'
              }`
            } else {
              applyError = errorMessage(error)
            }
          }
        } else {
          ignoreReason = await prompter.reason(finding)
          pendingIgnoredFindings.push({ finding, reason: ignoreReason })
          status = 'ignored'
          includeInSeries = false
        }
      }

      if (includeInSeries) {
        verifiedPatches.push(verifiedPatch)
        currentTree = candidateTree
      } else {
        currentTree = preFindingTree
        await resetWorktreeToBaseline(prepared.path, currentTree)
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
    }

    interactiveDecisionsFinished = true
    await flushIgnoredFindings()

    if (critical.length > 0) {
      await writePatchArtifact(patchPath, verifiedPatches)
    }
    if (lessonWriteErrors.length > 0) {
      throw new Error(
        `Failed to save ignored finding lessons: ${lessonWriteErrors.join('; ')}`
      )
    }
  } finally {
    if (!interactiveDecisionsFinished) await flushIgnoredFindings().catch(() => {})
    if (prepared) await prepared.cleanup()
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
