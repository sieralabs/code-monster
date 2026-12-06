import { existsSync } from 'node:fs'
import { execa } from 'execa'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { prepareFixWorktree, runFixer, type FixerRunResult } from './agents/fixer.js'
import { judgeFindings, type JudgeResult } from './agents/judge.js'
import type { Finding } from './agents/schema.js'
import {
  runSpecialists,
  type SpecialistRunResult,
  type UIAuditBundle,
} from './agents/specialists.js'
import { MONSTER_CONFIG } from './config.js'
import { packContext, type PackedContext } from './context-packer.js'
import { readLessons } from './memory.js'
import { runGatekeeper, type GatekeeperResult } from './gatekeeper.js'
import { runRustRuntime, type RustRuntimeResult } from './runtime-rust.js'
import { runRuntimeUIAudit } from './runtime-ui.js'
import { createVerificationCommandRunner, sandboxSupported } from './sandbox.js'

export interface PipelineRuntimeResult {
  ui?: PipelineUIAuditBundle
  rust?: RustRuntimeResult
  uiSkippedReason?: string
  rustSkippedReason?: string
  errors: Array<{ stage: 'runtime-ui' | 'runtime-rust'; error: string }>
}

type PipelineUIAuditBundle = UIAuditBundle & {
  cleanup?: () => Promise<void>
}

export interface PipelineResult {
  status: 'completed' | 'gatekeeper-blocked' | 'incomplete'
  workspace: string
  gatekeeper: GatekeeperResult
  packedContext?: PackedContext
  runtime?: PipelineRuntimeResult
  specialists?: SpecialistRunResult
  judge?: JudgeResult
  fixer?: FixerRunResult
  fixerError?: string
  findings: Finding[]
  reportable: Finding[]
  critical: Finding[]
}

export interface PipelineDependencies {
  runGatekeeper: typeof runGatekeeper
  packContext: typeof packContext
  runRuntimeUIAudit: typeof runRuntimeUIAudit
  runRustRuntime: typeof runRustRuntime
  runSpecialists: typeof runSpecialists
  judgeFindings: typeof judgeFindings
  runFixer: typeof runFixer
  sandboxSupported?: typeof sandboxSupported
}

export interface PipelineOptions {
  workspace?: string
  baseSha?: string
  headSha?: string
  fix?: boolean
  interactive?: boolean
  runtimeUI?: boolean
  runtimeRust?: boolean
  uiRoutes?: string[]
  outputDir?: string
  forceTwoDotDiff?: boolean
  deps?: Partial<PipelineDependencies>
}

const UI_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.css',
  '.scss',
  '.sass',
  '.html',
  '.vue',
  '.svelte',
])

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const hasDevScript = async (workspace: string): Promise<boolean> => {
  const packageJsonPath = join(workspace, 'package.json')
  if (!existsSync(packageJsonPath)) return false
  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
      scripts?: Record<string, string>
    }
    return Boolean(packageJson.scripts?.dev)
  } catch {
    return false
  }
}

const shouldInspectUI = async (
  workspace: string,
  files: readonly string[]
): Promise<{ run: boolean; reason?: string }> => {
  if (!files.some((file) => UI_EXTENSIONS.has(extname(file)))) {
    return { run: false, reason: 'No UI-affecting files changed' }
  }
  if (!(await hasDevScript(workspace))) {
    return { run: false, reason: 'No package.json dev script found' }
  }
  return { run: true }
}

const dependencies = (
  overrides: Partial<PipelineDependencies> = {}
): PipelineDependencies => ({
  runGatekeeper,
  packContext,
  runRuntimeUIAudit,
  runRustRuntime,
  runSpecialists,
  judgeFindings,
  runFixer,
  ...overrides,
})

const trustedLessonMemory = async (workspace: string) => {
  const gitCommonDir = (
    await execa('git', ['-C', workspace, 'rev-parse', '--git-common-dir'], {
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
  ).stdout.trim()
  return readLessons(resolve(workspace, gitCommonDir), 'monster-lessons.md')
}

/**
 * Run the Code Monster pipeline in its token-saving order: local gates first,
 * then context, runtime evidence, parallel specialists, Judge, and the fixer.
 */
export const runPipeline = async (
  options: PipelineOptions = {}
): Promise<PipelineResult> => {
  const workspace = resolve(options.workspace ?? process.cwd())
  if ((options.baseSha && !options.headSha) || (!options.baseSha && options.headSha)) {
    throw new Error('baseSha and headSha must be provided together')
  }
  const deps = dependencies(options.deps)
  const resolvedHeadSha = options.headSha
    ? (
        await execa(
          'git',
          ['-C', workspace, 'rev-parse', '--verify', `${options.headSha}^{commit}`],
          {
            env: {
              GIT_INDEX_FILE: undefined,
              GIT_DIR: undefined,
              GIT_WORK_TREE: undefined,
              GIT_COMMON_DIR: undefined,
              GIT_OBJECT_DIRECTORY: undefined,
              GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
              GIT_PREFIX: undefined,
            },
          }
        )
      ).stdout.trim()
    : undefined
  const reviewWorktree = await prepareFixWorktree({
    workspace,
    headSha: resolvedHeadSha,
    linkDependencies: false,
    copyDependencies: true,
  })
  const reviewWorkspace = reviewWorktree.path

  try {
    const commandRunner = createVerificationCommandRunner({
      workspace: reviewWorkspace,
      dependencyWorkspace: reviewWorkspace,
    })
    const gatekeeper = await deps.runGatekeeper({ cwd: reviewWorkspace, commandRunner })

    if (!gatekeeper.shouldInvokeLLM) {
      return {
        status: 'gatekeeper-blocked',
        workspace,
        gatekeeper,
        findings: [],
        reportable: [],
        critical: [],
      }
    }

    const packedContext = await deps.packContext({
      workspace: reviewWorkspace,
      ...(options.baseSha ? { memoryFile: '/dev/null' } : { lessonWorkspace: workspace }),
      baseSha: options.baseSha,
      headSha: resolvedHeadSha,
      forceTwoDotDiff: options.forceTwoDotDiff,
      reviewCapture: reviewWorktree.capture,
    })
    const changedFiles = packedContext.changedFiles.map((file) => file.filePath)
    const runtime: PipelineRuntimeResult = { errors: [] }

    const rustFiles = changedFiles.filter(
      (file) =>
        extname(file) === '.rs' ||
        /(^|\/)Cargo\.(toml|lock)$/.test(file.replaceAll('\\', '/'))
    )
    const uiDecision =
      options.runtimeUI === false
        ? { run: false, reason: 'UI runtime inspection disabled' }
        : !(deps.sandboxSupported ?? sandboxSupported)()
          ? { run: false, reason: 'Sandboxed UI inspection is unavailable' }
          : await shouldInspectUI(reviewWorkspace, changedFiles)
    const runRust = options.runtimeRust !== false && rustFiles.length > 0
    if (!uiDecision.run) runtime.uiSkippedReason = uiDecision.reason
    if (!runRust) {
      runtime.rustSkippedReason =
        options.runtimeRust === false
          ? 'Rust runtime inspection disabled'
          : 'No Rust files changed'
    }

    const [uiResult, rustResult] = await Promise.all([
      uiDecision.run
        ? deps
            .runRuntimeUIAudit({
              cwd: reviewWorkspace,
              routes: options.uiRoutes ?? MONSTER_CONFIG.uiCheckRoutes,
              port: MONSTER_CONFIG.devServerPort,
              ...(options.outputDir ? { outputDir: options.outputDir } : {}),
            })
            .then(
              (bundle) => ({ bundle }),
              (error: unknown) => ({ error: errorMessage(error) })
            )
        : Promise.resolve(null),
      runRust
        ? deps
            .runRustRuntime({
              cwd: reviewWorkspace,
              changedFiles: rustFiles,
              commandRunner,
            })
            .then(
              (result) => ({ result }),
              (error: unknown) => ({ error: errorMessage(error) })
            )
        : Promise.resolve(null),
    ])

    if (uiResult && 'bundle' in uiResult) runtime.ui = uiResult.bundle
    if (uiResult && 'error' in uiResult) {
      runtime.errors.push({ stage: 'runtime-ui', error: uiResult.error })
    }
    if (rustResult && 'result' in rustResult) runtime.rust = rustResult.result
    if (rustResult && 'error' in rustResult) {
      runtime.errors.push({ stage: 'runtime-rust', error: rustResult.error })
    }

    const runtimeEvidence = {
      ui: runtime.ui
        ? {
            passed: runtime.ui.passed,
            routes: runtime.ui.routes,
            screenshotCount: runtime.ui.screenshots.length,
            consoleErrorCount: runtime.ui.consoleErrors.length,
            pageErrorCount: runtime.ui.pageErrors.length,
            networkErrorCount: runtime.ui.networkErrors.length,
          }
        : { skipped: runtime.uiSkippedReason },
      rust: runtime.rust
        ? {
            passed: runtime.rust.passed,
            skipped: runtime.rust.skipped,
            reason: runtime.rust.reason,
            affectedModules: runtime.rust.affectedModules,
            requiresFullRun: runtime.rust.requiresFullRun,
            failureSummary: runtime.rust.failureSummary,
          }
        : { skipped: runtime.rustSkippedReason },
      errors: runtime.errors.map((error) => ({
        stage: error.stage,
        error: `${error.stage} failed before producing audit evidence`,
      })),
    }
    const specialistContext = {
      ...packedContext,
      prompt: `${packedContext.prompt}

## Runtime evidence

\`\`\`json
${JSON.stringify(runtimeEvidence, null, 2)}
\`\`\``,
      runtime,
    }
    let specialists: SpecialistRunResult
    let judge: JudgeResult
    try {
      specialists = await deps.runSpecialists(specialistContext, {
        uiAudit: runtime.ui,
      })
      const trustedLessons = options.baseSha ? await trustedLessonMemory(workspace) : []
      judge = deps.judgeFindings(specialists.findings, {
        workspace,
        packedContext: specialistContext,
        gatekeeper,
        lessons: trustedLessons,
        useLessons: !options.baseSha,
      })
    } finally {
      await runtime.ui?.cleanup?.()
    }
    const specialistErrors = [
      specialists.rust.error,
      specialists.typescript.error,
      specialists.uiVision.error,
    ].filter((error): error is string => Boolean(error))
    const uiAuditIncomplete =
      uiDecision.run &&
      (!runtime.ui ||
        !runtime.ui.passed ||
        runtime.errors.some((error) => error.stage === 'runtime-ui'))
    const incomplete = specialistErrors.length > 0 || uiAuditIncomplete

    let fixerError: string | undefined
    const fixer =
      !incomplete && options.fix !== false && judge.shouldAutoFix
        ? await deps
            .runFixer({
              workspace,
              findings: judge.autoFixable,
              packedContext: specialistContext,
              headSha: resolvedHeadSha,
              reviewTree: reviewWorktree.baselineTree,
              changedFiles,
              interactive: options.interactive,
            })
            .catch((error: unknown) => {
              fixerError = errorMessage(error)
              return undefined
            })
        : undefined

    return {
      status: incomplete ? 'incomplete' : 'completed',
      workspace,
      gatekeeper,
      packedContext,
      runtime,
      specialists,
      judge,
      fixer,
      fixerError,
      findings: specialists.findings,
      reportable: judge.reportable,
      critical: judge.reportable.filter(
        (finding) => finding.severity >= MONSTER_CONFIG.minSeverityToAutoFix
      ),
    }
  } finally {
    await reviewWorktree.cleanup()
  }
}
