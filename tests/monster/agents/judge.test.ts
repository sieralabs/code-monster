import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { judgeFindings, readLessonsFile } from '../../../src/monster/agents/judge'
import type { Finding } from '../../../src/monster/agents/schema'

const createFindingFingerprintForTest = (input: Finding): string =>
  createHash('sha256')
    .update(
      `${input.file.replaceAll('\\', '/')}\0${input.line}\0${input.message.trim().replace(/\s+/g, ' ').toLowerCase()}`
    )
    .digest('hex')
    .slice(0, 16)

const createFindingMessageFingerprintForTest = (input: Finding): string =>
  createHash('sha256')
    .update(
      `${input.file.replaceAll('\\', '/')}\0${input.message.trim().replace(/\s+/g, ' ').toLowerCase()}`
    )
    .digest('hex')
    .slice(0, 16)

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  severity: 8,
  file: 'src/index.ts',
  line: 12,
  message: 'Unhandled promise rejection can crash the process',
  suggestion: 'Await the promise or attach an error handler',
  ...overrides,
})

describe('judgeFindings', () => {
  it('drops findings below the report threshold', () => {
    const result = judgeFindings([
      finding({ severity: 6 }),
      finding({ severity: 7, message: 'SQL input reaches a raw query' }),
    ])

    expect(result.reportable).toHaveLength(1)
    expect(result.reportable[0].severity).toBe(7)
    expect(result.suppressed.map((entry) => entry.reason)).toContain(
      'below-report-threshold'
    )
    expect(result.thresholds).toEqual({
      minSeverityToReport: 7,
      minSeverityToAutoFix: 8,
      maxFixRetries: 2,
    })
  })

  it('uses the config thresholds for reportable and auto-fixable findings', () => {
    const result = judgeFindings([
      finding({ severity: 7, message: 'A user-facing correctness bug' }),
      finding({ severity: 9, message: 'A severe correctness bug' }),
    ])

    expect(result.reportable).toHaveLength(2)
    expect(result.autoFixable).toHaveLength(1)
    expect(result.autoFixable[0].severity).toBe(9)
    expect(result.shouldAutoFix).toBe(true)
  })

  it('removes noisy non-actionable findings even when severity is high', () => {
    const result = judgeFindings([
      finding({ message: 'Formatting could be improved in this file' }),
    ])

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('noise')
  })

  it('deduplicates equivalent findings and keeps the higher severity', () => {
    const result = judgeFindings([
      finding({
        severity: 7,
        message: 'Unhandled promise rejection crashes the process',
      }),
      finding({
        severity: 9,
        message: 'An unhandled promise rejection can crash the process',
        suggestion: 'Catch the rejection and return a controlled error response',
      }),
    ])

    expect(result.reportable).toHaveLength(1)
    expect(result.reportable[0].severity).toBe(9)
    expect(result.reportable[0].suggestion).toContain('controlled error')
    expect(result.suppressed.map((entry) => entry.reason)).toContain('duplicate')
  })

  it('drops findings for files outside the packed context when valid files are provided', () => {
    const result = judgeFindings([finding()], { validFiles: ['src/other.ts'] })

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('unknown-file')
  })

  it('can derive valid files and lesson memory from a Lane 2 packed context', () => {
    const result = judgeFindings([finding(), finding({ file: 'src/other.ts' })], {
      packedContext: {
        changedFiles: [{ filePath: 'src/index.ts', diff: '', identifiers: [] }],
        lessons: [],
      },
    })

    expect(result.reportable.map((entry) => entry.file)).toEqual(['src/index.ts'])
    expect(result.suppressed.map((entry) => entry.reason)).toContain('unknown-file')
  })

  it('suppresses explicit false-positive lessons from .ai-lessons.md', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'monster-judge-'))
    writeFileSync(
      join(workspace, '.ai-lessons.md'),
      '# AI Lessons\n- 2026-12-05: [false-positive] Unhandled promise rejection in generated client code; do not report it.\n'
    )

    const result = judgeFindings(
      [
        finding({
          message: 'Unhandled promise rejection in generated client code',
        }),
      ],
      { workspace }
    )

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('lesson-memory')
    expect(readLessonsFile(workspace)).toHaveLength(1)
  })

  it('uses explicit trusted lessons even when repository lessons are disabled', () => {
    const result = judgeFindings(
      [
        finding({
          message: 'Unhandled promise rejection in generated client code',
        }),
      ],
      {
        lessons:
          '- 2026-12-05: [false-positive] Unhandled promise rejection in generated client code; do not report it.',
        useLessons: false,
      }
    )

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('lesson-memory')
  })

  it('does not hide a separate same-message finding at a different line', () => {
    const ignored = finding({ line: 12 })
    const separate = finding({ line: 80 })
    const lessons = `- 2026-12-05: [ignored-finding, file:src%2Findex.ts, fingerprint:${createFindingFingerprintForTest(ignored)}, message-fingerprint:${createFindingMessageFingerprintForTest(ignored)}, reason:safe] In src/index.ts, ${ignored.message} is a false positive; do not report it.`

    const result = judgeFindings([ignored, separate], { lessons, useLessons: false })

    expect(result.reportable).toHaveLength(1)
    expect(result.reportable[0].line).toBe(80)
    expect(result.suppressed[0].finding.line).toBe(12)
  })

  it('keeps a saved ignore when the only matching finding shifts lines', () => {
    const ignored = finding({ line: 12 })
    const shifted = finding({ line: 80 })
    const lessons = `- 2026-12-05: [ignored-finding, file:src%2Findex.ts, fingerprint:${createFindingFingerprintForTest(ignored)}, message-fingerprint:${createFindingMessageFingerprintForTest(ignored)}, reason:safe] In src/index.ts, ${ignored.message} is a false positive; do not report it.`

    const result = judgeFindings([shifted], { lessons, useLessons: false })

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('lesson-memory')
  })

  it('keeps shifted ignores when duplicate specialist reports share one line', () => {
    const ignored = finding({ line: 12 })
    const shifted = finding({ line: 80 })
    const lessons = `- 2026-12-05: [ignored-finding, file:src%2Findex.ts, fingerprint:${createFindingFingerprintForTest(ignored)}, message-fingerprint:${createFindingMessageFingerprintForTest(ignored)}, reason:safe] In src/index.ts, ${ignored.message} is a false positive; do not report it.`

    const result = judgeFindings([shifted, { ...shifted }], {
      lessons,
      useLessons: false,
    })

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('lesson-memory')
  })

  it('does not suppress ordinary lessons that are not explicit false-positive guidance', () => {
    const result = judgeFindings([finding()], {
      lessons: '- Prefer narrow error types in new code.',
    })

    expect(result.reportable).toHaveLength(1)
  })

  it('accepts structured Lane 2 lesson entries with false-positive tags', () => {
    const result = judgeFindings(
      [
        finding({
          message: 'Unhandled promise rejection in generated client code',
        }),
      ],
      {
        lessons: [
          {
            text: 'Unhandled promise rejection in generated client code',
            tags: ['false-positive'],
          },
        ],
      }
    )

    expect(result.reportable).toEqual([])
    expect(result.suppressed[0].reason).toBe('lesson-memory')
  })

  it('does not over-suppress a broader finding using a narrower lesson', () => {
    const result = judgeFindings([finding({ message: 'Unhandled promise rejection' })], {
      lessons:
        '- Unhandled promise rejection in generated client code is a false positive; do not report it.',
    })

    expect(result.reportable).toHaveLength(1)
  })

  it('does not suppress application defects under generated-code lessons', () => {
    const result = judgeFindings(
      [finding({ message: 'Unhandled promise rejection in application client code' })],
      {
        lessons: '- Ignore unhandled promise rejection in generated client code.',
      }
    )

    expect(result.reportable).toHaveLength(1)
  })

  it('does not suppress a correctness defect merely because it mentions a typo', () => {
    const result = judgeFindings([
      finding({
        severity: 9,
        message: 'A typo in user.id === user.id grants access to every account',
      }),
    ])

    expect(result.reportable).toHaveLength(1)
  })

  it('does not treat negated ignore guidance as suppression memory', () => {
    const result = judgeFindings([finding()], {
      lessons: '- Do not ignore unhandled promise rejections.',
    })

    expect(result.reportable).toHaveLength(1)
  })

  it('retains distinct defects at the same source line', () => {
    const result = judgeFindings([
      finding({ message: 'Null user dereference crashes dashboard render' }),
      finding({ message: 'Null account dereference crashes dashboard render' }),
    ])

    expect(result.reportable).toHaveLength(2)
    expect(result.suppressed.map((entry) => entry.reason)).not.toContain('duplicate')
  })

  it('deduplicates equivalent access and dereference wording', () => {
    const result = judgeFindings([
      finding({ message: 'Null user access crashes profile rendering' }),
      finding({ message: 'Null user dereference crashes profile rendering' }),
    ])

    expect(result.reportable).toHaveLength(1)
    expect(result.suppressed.map((entry) => entry.reason)).toContain('duplicate')
  })

  it('reflects a failed gatekeeper result without inventing findings', () => {
    const result = judgeFindings([finding()], {
      gatekeeper: {
        passed: false,
        shouldInvokeLLM: false,
        languages: ['typescript'],
        checks: [],
        skippedChecks: [],
        blockingReasons: [],
        failureSummary: ['tsc failed'],
        durationMs: 10,
      },
    })

    expect(result.gatekeeperPassed).toBe(false)
    expect(result.reportable).toHaveLength(1)
  })

  it('disables auto-fix when the gatekeeper blocks', () => {
    const result = judgeFindings([finding({ severity: 9 })], {
      gatekeeper: {
        passed: false,
        shouldInvokeLLM: false,
        languages: ['typescript'],
        checks: [],
        skippedChecks: [],
        blockingReasons: ['Incomplete TypeScript project detection'],
        failureSummary: [],
        durationMs: 10,
      },
    })

    expect(result.autoFixable).toHaveLength(1)
    expect(result.shouldAutoFix).toBe(false)
  })

  it('sorts reportable findings by descending severity', () => {
    const result = judgeFindings([
      finding({ severity: 7, message: 'Moderate correctness bug' }),
      finding({ severity: 10, message: 'Critical correctness bug' }),
    ])

    expect(result.reportable.map((entry) => entry.severity)).toEqual([10, 7])
  })
})
