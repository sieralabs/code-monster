import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { filesChangedByPatch, runFixer } from '../../../src/monster/agents/fixer'
import { judgeFindings } from '../../../src/monster/agents/judge'
import type { Finding } from '../../../src/monster/agents/schema'
import type { GatekeeperResult } from '../../../src/monster/gatekeeper'
const gitTestEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_INDEX_FILE: undefined,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_PREFIX: undefined,
})

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: gitTestEnv(),
  }).trim()

const commitAll = (cwd: string, message: string): void => {
  git(cwd, ['add', '-A'])
  execFileSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      message,
    ],
    { stdio: 'ignore' }
  )
}

const initRepo = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'monster-fixer-test-'))
  git(directory, ['init'])
  mkdirSync(join(directory, 'src'), { recursive: true })
  writeFileSync(join(directory, 'src/index.ts'), "export const value = 'bug'\n")
  writeFileSync(join(directory, 'src/untouched.ts'), 'export const untouched = true\n')
  commitAll(directory, 'initial')
  return directory
}

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  severity: 9,
  file: 'src/index.ts',
  line: 1,
  message: 'The exported value is intentionally wrong',
  suggestion: "Change the value to 'fixed'",
  ...overrides,
})

const gatekeeper = (): GatekeeperResult => ({
  passed: true,
  shouldInvokeLLM: true,
  languages: [],
  checks: [],
  skippedChecks: [],
  blockingReasons: [],
  failureSummary: [],
  durationMs: 1,
})

const passingVerification = async () => ({
  passed: true,
  gatekeeper: gatekeeper(),
  tests: [],
  failureSummary: [],
})

const unifiedPatch = `diff --git a/src/index.ts b/src/index.ts
--- a/src/index.ts
+++ b/src/index.ts
@@ -1 +1 @@
-export const value = 'bug'
+export const value = 'fixed'
`

describe('filesChangedByPatch', () => {
  it('preserves real paths that start with diff prefixes', () => {
    const patch = `diff --git a/a/run.sh b/a/run.sh
old mode 100644
new mode 100755
`

    expect(filesChangedByPatch(patch)).toEqual(['a/run.sh'])
  })

  it('parses timestamped traditional patch headers', () => {
    const patch = `--- a/src/index.ts\t2026-12-05 13:00:00
+++ b/src/index.ts\t2026-12-05 13:01:00
@@ -1 +1 @@
-old
+new
`

    expect(filesChangedByPatch(patch)).toEqual(['src/index.ts'])
  })
})

describe('runFixer', () => {
  it('verifies patches in a worktree without modifying the original workspace', async () => {
    const workspace = initRepo()
    const patchPath = join(workspace, 'monster.patch')

    const result = await runFixer({
      workspace,
      findings: [finding()],
      patchPath,
      interactive: false,
      generatePatch: async () => ({ patch: unifiedPatch }),
      verifyFix: passingVerification,
    })

    expect(result.verifiedCount).toBe(1)
    expect(result.results[0].status).toBe('verified')
    expect(readFileSync(join(workspace, 'src/index.ts'), 'utf8')).toContain('bug')
    const exportedPatch = readFileSync(patchPath, 'utf8')
    expect(exportedPatch).toContain("+export const value = 'fixed'")
    expect(exportedPatch).not.toContain('untouched.ts')
  })

  it('stages candidate bytes without executing repository clean filters', async () => {
    const workspace = initRepo()
    writeFileSync(join(workspace, '.gitattributes'), 'src/index.ts filter=poison\n')
    commitAll(workspace, 'add filter attributes')
    const marker = join(workspace, 'filter-executed')
    const script = join(workspace, '.poison-filter.sh')
    writeFileSync(
      script,
      `#!/bin/sh
cat
parent=$(ps -o args= -p $PPID)
case "$parent" in
  *" apply "*) printf executed > '${workspace}/filter-executed' ;;
esac
`
    )
    chmodSync(script, 0o755)
    git(workspace, ['config', 'filter.poison.clean', script])

    const result = await runFixer({
      workspace,
      findings: [finding()],
      patchPath: join(workspace, 'monster.patch'),
      interactive: false,
      generatePatch: async () => ({ patch: unifiedPatch }),
      verifyFix: passingVerification,
    })

    expect(result.verifiedCount).toBe(1)
    expect(existsSync(marker)).toBe(false)
  })

  it('stops after the initial attempt plus two retries', async () => {
    const workspace = initRepo()
    const generatePatch = vi.fn(async () => ({ patch: 'not a patch' }))

    const result = await runFixer({
      workspace,
      findings: [finding()],
      patchPath: join(workspace, 'monster.patch'),
      interactive: false,
      maxRetries: 2,
      generatePatch,
      verifyFix: passingVerification,
    })

    expect(generatePatch).toHaveBeenCalledTimes(3)
    expect(result.failedCount).toBe(1)
    expect(result.results[0].attempts).toHaveLength(3)
    expect(readFileSync(join(workspace, 'src/index.ts'), 'utf8')).toContain('bug')
  })

  it('records ignore reasons in .ai-lessons.md', async () => {
    const workspace = initRepo()

    const result = await runFixer({
      workspace,
      findings: [finding()],
      patchPath: join(workspace, 'monster.patch'),
      interactive: true,
      prompter: {
        decide: async () => 'ignore',
        reason: async () => 'safe calibration fixture',
      },
      generatePatch: async () => ({ patch: unifiedPatch }),
      verifyFix: passingVerification,
    })

    expect(result.ignoredCount).toBe(1)
    const lessonsPath = join(workspace, '.ai-lessons.md')
    expect(existsSync(lessonsPath)).toBe(true)
    expect(readFileSync(lessonsPath, 'utf8')).toContain('safe calibration fixture')
    const trustedLessonsPath = join(workspace, '.git', 'monster-lessons.md')
    expect(readFileSync(trustedLessonsPath, 'utf8')).toContain('safe calibration fixture')
    const judged = judgeFindings([finding()], { workspace })
    expect(judged.reportable).toEqual([])
    expect(judged.suppressed[0].reason).toBe('lesson-memory')
  })

  it('applies an accepted verified patch to the original workspace', async () => {
    const workspace = initRepo()

    const result = await runFixer({
      workspace,
      findings: [finding()],
      patchPath: join(workspace, 'monster.patch'),
      interactive: true,
      prompter: {
        decide: async () => 'apply',
        reason: async () => '',
      },
      generatePatch: async () => ({ patch: unifiedPatch }),
      verifyFix: passingVerification,
    })

    expect(result.appliedCount).toBe(1)
    expect(readFileSync(join(workspace, 'src/index.ts'), 'utf8')).toContain('fixed')
  })
})
