import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { judgeFindings } from '../../src/monster/agents/judge'
import type { Finding } from '../../src/monster/agents/schema'
import type { UIAuditBundle } from '../../src/monster/agents/specialists'
import type { PackedContext } from '../../src/monster/context-packer'
import type { GatekeeperResult } from '../../src/monster/gatekeeper'
import { runPipeline } from '../../src/monster/pipeline'
import type { RustRuntimeResult } from '../../src/monster/runtime-rust'

const fixtureGitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.GIT_INDEX_FILE
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  return env
}

const workspace = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'monster-pipeline-test-'))
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ scripts: { dev: 'node server.js' } })
  )
  execFileSync('git', ['init'], { cwd: directory, stdio: 'ignore', env: fixtureGitEnv() })
  execFileSync('git', ['add', '-A'], { cwd: directory, env: fixtureGitEnv() })
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'initial',
    ],
    { cwd: directory, stdio: 'ignore', env: fixtureGitEnv() }
  )
  return directory
}

const gatekeeper = (passed = true): GatekeeperResult => ({
  passed,
  shouldInvokeLLM: passed,
  languages: ['typescript'],
  checks: [],
  skippedChecks: [],
  blockingReasons: passed ? [] : ['blocked'],
  failureSummary: passed ? [] : ['tsc failed'],
  durationMs: 1,
})

const packedContext = (): PackedContext => ({
  diff: 'diff',
  changedFiles: [
    { filePath: 'src/app.ts', diff: '+ui', identifiers: [] },
    { filePath: 'src/lib.rs', diff: '+rust', identifiers: [] },
  ],
  signatures: [],
  schemas: [],
  lessons: [],
  prompt: 'packed',
  truncated: { diff: false, fileScan: false, signatures: false, schemas: false },
})

const uiAudit = (): UIAuditBundle => ({
  passed: true,
  baseUrl: 'http://localhost:3099',
  routes: ['/'],
  outputDir: '/tmp/audit',
  screenshots: [],
  consoleErrors: [],
  pageErrors: [],
  networkErrors: [],
  durationMs: 1,
})

const rustRuntime = (): RustRuntimeResult => ({
  passed: true,
  skipped: false,
  affectedModules: ['lib'],
  requiresFullRun: false,
  command: 'cargo',
  args: ['nextest', 'run'],
  exitCode: 0,
  stdout: '',
  stderr: '',
  durationMs: 1,
})

const finding = (severity: number, message: string): Finding => ({
  severity,
  file: 'src/app.ts',
  line: 1,
  message,
  suggestion: 'Fix the correctness defect',
})

const specialistResult = (findings: Finding[]) => ({
  rust: { specialist: 'rust' as const, findings: [] },
  typescript: { specialist: 'typescript' as const, findings },
  uiVision: { specialist: 'ui-vision' as const, findings: [] },
  findings,
})

describe('runPipeline', () => {
  it('runs stages in order and sends only Judge-approved critical findings to the fixer', async () => {
    const events: string[] = []
    const critical = finding(9, 'Null dereference crashes the page')
    const belowThreshold = finding(6, 'Unrelated low severity defect')
    const fixerFindings: Finding[][] = []

    const result = await runPipeline({
      workspace: workspace(),
      deps: {
        sandboxSupported: () => true,
        runGatekeeper: async () => {
          events.push('gatekeeper')
          return gatekeeper()
        },
        packContext: async () => {
          events.push('context-packer')
          return packedContext()
        },
        runRuntimeUIAudit: async () => {
          events.push('runtime-ui')
          return uiAudit()
        },
        runRustRuntime: async () => {
          events.push('runtime-rust')
          return rustRuntime()
        },
        runSpecialists: async () => {
          events.push('specialists')
          return specialistResult([critical, belowThreshold])
        },
        judgeFindings: (input, options) => {
          events.push('judge')
          return judgeFindings(input, options)
        },
        runFixer: async (options) => {
          events.push('fixer')
          fixerFindings.push([...options.findings])
          return {
            results: [],
            patchPath: '/tmp/monster.patch',
            verifiedCount: 0,
            appliedCount: 0,
            ignoredCount: 0,
            failedCount: 0,
            skippedCount: 0,
          }
        },
      },
    })

    expect(events[0]).toBe('gatekeeper')
    expect(events[1]).toBe('context-packer')
    expect(events.indexOf('runtime-ui')).toBeGreaterThan(events.indexOf('context-packer'))
    expect(events.indexOf('runtime-rust')).toBeGreaterThan(
      events.indexOf('context-packer')
    )
    expect(events.indexOf('specialists')).toBeGreaterThan(events.indexOf('runtime-ui'))
    expect(events.indexOf('specialists')).toBeGreaterThan(events.indexOf('runtime-rust'))
    expect(events.indexOf('judge')).toBeGreaterThan(events.indexOf('specialists'))
    expect(events.indexOf('fixer')).toBeGreaterThan(events.indexOf('judge'))

    expect(result.reportable).toEqual([critical])
    expect(fixerFindings).toEqual([[critical]])
    expect(result.judge?.suppressed).toEqual([
      { finding: belowThreshold, reason: 'below-report-threshold' },
    ])
  })

  it('stops before packing context or calling specialists when the gatekeeper fails', async () => {
    const packContext = vi.fn()
    const runSpecialists = vi.fn()

    const result = await runPipeline({
      workspace: workspace(),
      deps: {
        runGatekeeper: async () => gatekeeper(false),
        packContext,
        runSpecialists,
      },
    })

    expect(result.status).toBe('gatekeeper-blocked')
    expect(packContext).not.toHaveBeenCalled()
    expect(runSpecialists).not.toHaveBeenCalled()
    expect(result.reportable).toEqual([])
  })

  it('passes outputDir to the UI audit and cleans the bundle after Judge consumption', async () => {
    const outputDir = join(tmpdir(), 'pipeline-ui-output')
    const order: string[] = []
    const cleanup = vi.fn(async () => {
      order.push('cleanup')
    })
    const audit = { ...uiAudit(), cleanup }

    await runPipeline({
      workspace: workspace(),
      outputDir,
      deps: {
        sandboxSupported: () => true,
        runGatekeeper: async () => gatekeeper(),
        packContext: async () => packedContext(),
        runRuntimeUIAudit: async (options) => {
          expect(options.outputDir).toBe(outputDir)
          order.push('runtime-ui')
          return audit
        },
        runRustRuntime: async () => rustRuntime(),
        runSpecialists: async () => {
          order.push('specialists')
          return specialistResult([])
        },
        judgeFindings: () => {
          order.push('judge')
          return judgeFindings([], {
            workspace: outputDir,
            packedContext: packedContext(),
            gatekeeper: gatekeeper(),
            lessons: [],
            useLessons: true,
          })
        },
      },
    })

    expect(order).toEqual(['runtime-ui', 'specialists', 'judge', 'cleanup'])
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('marks a required UI audit failure as incomplete', async () => {
    const result = await runPipeline({
      workspace: workspace(),
      deps: {
        sandboxSupported: () => true,
        runGatekeeper: async () => gatekeeper(),
        packContext: async () => packedContext(),
        runRuntimeUIAudit: async () => {
          throw new Error('browser failed to start')
        },
        runRustRuntime: async () => rustRuntime(),
        runSpecialists: async () => specialistResult([]),
        judgeFindings: (input, options) => judgeFindings(input, options),
      },
    })

    expect(result.status).toBe('incomplete')
    expect(result.runtime?.errors).toEqual([
      { stage: 'runtime-ui', error: 'browser failed to start' },
    ])
  })
})
