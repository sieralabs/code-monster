import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MONSTER_CONFIG } from '../config.js'
import { findingFingerprint, findingMessageFingerprint } from './finding-identity.js'
import { FindingSchema, type Finding } from './schema.js'
import type { LessonEntry, PackedContextInput } from './specialists.js'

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
  passed: boolean
  shouldInvokeLLM: boolean
  languages: GatekeeperLanguage[]
  checks: GatekeeperCommandResult[]
  skippedChecks: GatekeeperSkippedCheck[]
  blockingReasons: string[]
  failureSummary: string[]
  durationMs: number
}

export interface JudgeThresholds {
  minSeverityToReport: number
  minSeverityToAutoFix: number
  maxFixRetries: number
}

export interface JudgeOptions {
  workspace?: string
  lessons?: string | readonly (string | LessonEntry)[]
  packedContext?: PackedContextInput
  validFiles?: readonly string[]
  gatekeeper?: GatekeeperResult
  thresholds?: Partial<JudgeThresholds>
  useLessons?: boolean
}

export type SuppressionReason =
  | 'invalid-schema'
  | 'unknown-file'
  | 'noise'
  | 'below-report-threshold'
  | 'lesson-memory'
  | 'duplicate'

export interface SuppressedFinding {
  finding: Finding
  reason: SuppressionReason
}

export interface JudgeResult {
  findings: Finding[]
  reportable: Finding[]
  autoFixable: Finding[]
  suppressed: SuppressedFinding[]
  thresholds: JudgeThresholds
  gatekeeperPassed: boolean
  shouldInvokeLLM: boolean
  shouldAutoFix: boolean
}

const NOISE_PATTERNS = [
  /^\s*(nit|nitpick|style)\b/i,
  /^\s*(?:minor\s+)?(?:whitespace|spelling)\s+(?:issue|inconsistency)\.?\s*$/i,
  /^\s*typo in (?:a\s+)?comment\.?\s*$/i,
  /^\s*missing semicolon(?:\s+at the end of (?:the\s+)?statement)?\.?\s*$/i,
  /\bformatting could be improved\b/i,
  /\bconsider adding (documentation|comments|tests)\b/i,
  /\bcould be (cleaner|more idiomatic|improved)\b/i,
]

const normalizePath = (file: string): string => file.replaceAll('\\', '/')

const normalizeText = (text: string): string => {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const tokenSet = (text: string): Set<string> => {
  const stopwords = new Set([
    'a',
    'an',
    'and',
    'are',
    'be',
    'do',
    'for',
    'in',
    'is',
    'it',
    'not',
    'of',
    'on',
    'or',
    'report',
    'the',
    'this',
    'to',
  ])

  return new Set(
    normalizeText(text)
      .split(/\s+/)
      .filter((token) => token.length > 2 && !stopwords.has(token))
  )
}

const tokenIntersection = (left: Set<string>, right: Set<string>): number => {
  let intersection = 0
  for (const token of left) {
    if (right.has(token)) intersection += 1
  }

  return intersection
}

const overlapSimilarity = (left: string, right: string): number => {
  const leftTokens = tokenSet(left)
  const rightTokens = tokenSet(right)
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0

  return (
    tokenIntersection(leftTokens, rightTokens) /
    Math.min(leftTokens.size, rightTokens.size)
  )
}

const jaccardSimilarity = (left: string, right: string): number => {
  const leftTokens = tokenSet(left)
  const rightTokens = tokenSet(right)
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0

  const intersection = tokenIntersection(leftTokens, rightTokens)
  const union = leftTokens.size + rightTokens.size - intersection
  return intersection / union
}

const isNoise = (finding: Finding): boolean => {
  return NOISE_PATTERNS.some((pattern) => pattern.test(finding.message))
}

const lessonLines = (
  lessons: string | readonly (string | LessonEntry)[] | undefined
): string[] => {
  if (!lessons) return []
  const lines = typeof lessons === 'string' ? lessons.split('\n') : lessons

  return lines
    .map((line) => {
      const text =
        typeof line === 'string'
          ? line
          : `${line.tags.length > 0 ? `[${line.tags.join(', ')}] ` : ''}${line.text}`

      return text
        .replace(/^\s*(?:[-*+]|\d+\.)\s*/, '')
        .replace(/^\d{4}-\d{2}-\d{2}:\s*/, '')
        .trim()
    })
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}

const SUPPRESSION_INSTRUCTION_PATTERN =
  /\b(false[ -]positive|do not report|don't report|never report|stop reporting|suppress|ignore|not a bug)\b/gi

const NEGATED_IGNORE_PATTERN =
  /\b(?:do|does|did|should|must|can|could|would)?\s*not\s+ignore\b|\bdon['’]t\s+ignore\b|\bnever\s+ignore\b/i

const isSuppressionLesson = (lesson: string): boolean => {
  if (/\b(false[ -]positive|not a bug)\b/i.test(lesson)) return true
  if (
    /\b(do not report|don't report|never report|stop reporting|suppress)\b/i.test(lesson)
  ) {
    return true
  }
  if (NEGATED_IGNORE_PATTERN.test(lesson)) return false

  return /\bignore\b/i.test(lesson)
}

const lessonTagValues = (lesson: string): string[] => {
  const prefix = lesson.match(/^((?:\[[^\]]+\]\s*)+)/)?.[1]
  if (!prefix) return []
  return [...prefix.matchAll(/\[([^\]]+)\]/g)].flatMap((match) =>
    match[1].split(',').map((tag) => tag.trim())
  )
}

const matchesLesson = (
  finding: Finding,
  lesson: string,
  allowLineShift: boolean
): boolean => {
  const normalizedFinding = normalizeText(finding.message)
  const normalizedLesson = normalizeText(
    lesson.replace(/^(?:\[[^\]]+\]\s*)+/, '').replace(SUPPRESSION_INSTRUCTION_PATTERN, '')
  )

  if (!normalizedFinding || !normalizedLesson) return false

  const tags = lessonTagValues(lesson)
  if (tags.includes('ignored-finding')) {
    const fileTag = tags.find((tag) => tag.startsWith('file:'))?.slice(5)
    const fingerprintTag = tags.find((tag) => tag.startsWith('fingerprint:'))?.slice(12)
    try {
      if (
        fileTag === undefined ||
        decodeURIComponent(fileTag) !== normalizePath(finding.file)
      ) {
        return false
      }

      const messageFingerprintTag = tags
        .find((tag) => tag.startsWith('message-fingerprint:'))
        ?.slice(20)
      const looseMatch =
        allowLineShift &&
        (fingerprintTag === findingMessageFingerprint(finding) ||
          messageFingerprintTag === findingMessageFingerprint(finding))
      return fingerprintTag === findingFingerprint(finding) || looseMatch
    } catch {
      return false
    }
  }

  return (
    normalizedFinding === normalizedLesson ||
    normalizedFinding.includes(normalizedLesson) ||
    (lessonScopeCompatible(finding, normalizedLesson) &&
      jaccardSimilarity(finding.message, normalizedLesson) >= 0.6)
  )
}

export const readLessonsFile = (workspace: string): string[] => {
  const lessonsPath = join(workspace, '.ai-lessons.md')
  if (!existsSync(lessonsPath)) return []

  return lessonLines(readFileSync(lessonsPath, 'utf8'))
}

const gatekeeperStatus = (gatekeeper: GatekeeperResult | undefined): boolean => {
  return gatekeeper?.passed ?? true
}

const GENERIC_FINDING_TOKENS = new Set([
  'app',
  'application',
  'break',
  'breaks',
  'broken',
  'bug',
  'can',
  'cause',
  'causes',
  'causing',
  'code',
  'crash',
  'crashes',
  'crashing',
  'during',
  'error',
  'fail',
  'fails',
  'failure',
  'incorrect',
  'incorrectly',
  'issue',
  'may',
  'might',
  'problem',
  'process',
  'when',
  'while',
])

const DEFECT_TOKEN_SYNONYMS = new Map([
  ['access', 'reference'],
  ['accessing', 'reference'],
  ['dereference', 'reference'],
  ['dereferencing', 'reference'],
])

const canonicalDefectText = (text: string): string => {
  return [...tokenSet(text)]
    .map((token) => DEFECT_TOKEN_SYNONYMS.get(token) ?? token)
    .join(' ')
}

const defectTokens = (text: string): Set<string> => {
  return new Set(
    [...tokenSet(text)]
      .filter((token) => !GENERIC_FINDING_TOKENS.has(token))
      .map((token) => DEFECT_TOKEN_SYNONYMS.get(token) ?? token)
  )
}

const lessonScopeCompatible = (finding: Finding, normalizedLesson: string): boolean => {
  const findingTokens = defectTokens(finding.message)
  const lessonTokens = defectTokens(normalizedLesson)

  return [...lessonTokens].every((token) => findingTokens.has(token))
}

const tokenDifference = (left: Set<string>, right: Set<string>): Set<string> => {
  return new Set([...left].filter((token) => !right.has(token)))
}

const hasConflictingDefectTokens = (left: string, right: string): boolean => {
  const leftTokens = defectTokens(left)
  const rightTokens = defectTokens(right)

  return (
    tokenDifference(leftTokens, rightTokens).size > 0 &&
    tokenDifference(rightTokens, leftTokens).size > 0
  )
}

const betterDuplicate = (current: Finding, candidate: Finding): Finding => {
  if (candidate.severity !== current.severity) {
    return candidate.severity > current.severity ? candidate : current
  }

  return candidate.suggestion.length > current.suggestion.length ? candidate : current
}

const duplicateIndex = (findings: Finding[], candidate: Finding): number => {
  const candidateFile = normalizePath(candidate.file)

  return findings.findIndex((existing) => {
    if (
      normalizePath(existing.file) !== candidateFile ||
      existing.line !== candidate.line
    ) {
      return false
    }

    if (normalizeText(existing.message) === normalizeText(candidate.message)) {
      return true
    }
    if (hasConflictingDefectTokens(existing.message, candidate.message)) return false

    return (
      overlapSimilarity(
        canonicalDefectText(existing.message),
        canonicalDefectText(candidate.message)
      ) >= 0.75
    )
  })
}

export const judgeFindings = (
  input: readonly Finding[],
  options: JudgeOptions = {}
): JudgeResult => {
  const thresholds: JudgeThresholds = {
    minSeverityToReport:
      options.thresholds?.minSeverityToReport ?? MONSTER_CONFIG.minSeverityToReport,
    minSeverityToAutoFix:
      options.thresholds?.minSeverityToAutoFix ?? MONSTER_CONFIG.minSeverityToAutoFix,
    maxFixRetries: options.thresholds?.maxFixRetries ?? MONSTER_CONFIG.maxFixRetries,
  }

  const suppressed: SuppressedFinding[] = []
  const packedContext =
    typeof options.packedContext === 'object' && options.packedContext !== null
      ? options.packedContext
      : undefined
  const contextFiles = packedContext?.changedFiles?.map((file) => file.filePath)
  const contextLessons = packedContext?.lessons ?? []
  const validFiles = (options.validFiles ?? contextFiles)?.map(normalizePath)
  const memoryLessons = [
    ...lessonLines(options.lessons),
    ...(options.useLessons === false
      ? []
      : [
          ...lessonLines(contextLessons),
          ...readLessonsFile(options.workspace ?? process.cwd()),
        ]),
  ].filter(isSuppressionLesson)
  const occurrenceLines = new Map<string, Set<number>>()
  for (const rawFinding of input) {
    const parsed = FindingSchema.safeParse(rawFinding)
    if (!parsed.success) continue
    const key = `${normalizePath(parsed.data.file)}\0${normalizeText(parsed.data.message)}`
    const lines = occurrenceLines.get(key) ?? new Set<number>()
    lines.add(parsed.data.line)
    occurrenceLines.set(key, lines)
  }

  const candidates: Finding[] = []

  for (const rawFinding of input) {
    const parsed = FindingSchema.safeParse(rawFinding)
    if (!parsed.success) {
      suppressed.push({ finding: rawFinding, reason: 'invalid-schema' })
      continue
    }

    const finding = { ...parsed.data, file: normalizePath(parsed.data.file) }

    if (validFiles && !validFiles.includes(finding.file)) {
      suppressed.push({ finding, reason: 'unknown-file' })
      continue
    }

    if (isNoise(finding)) {
      suppressed.push({ finding, reason: 'noise' })
      continue
    }

    if (finding.severity < thresholds.minSeverityToReport) {
      suppressed.push({ finding, reason: 'below-report-threshold' })
      continue
    }

    const occurrenceKey = `${finding.file}\0${normalizeText(finding.message)}`
    const allowLineShift = occurrenceLines.get(occurrenceKey)?.size === 1
    if (memoryLessons.some((lesson) => matchesLesson(finding, lesson, allowLineShift))) {
      suppressed.push({ finding, reason: 'lesson-memory' })
      continue
    }

    candidates.push(finding)
  }

  const deduped: Finding[] = []
  for (const candidate of candidates) {
    const index = duplicateIndex(deduped, candidate)
    if (index === -1) {
      deduped.push(candidate)
      continue
    }

    const existing = deduped[index]
    deduped[index] = betterDuplicate(existing, candidate)
    suppressed.push({
      finding: deduped[index] === candidate ? existing : candidate,
      reason: 'duplicate',
    })
  }

  const reportable = deduped.sort(
    (left, right) =>
      right.severity - left.severity ||
      left.file.localeCompare(right.file) ||
      left.line - right.line
  )
  const autoFixable = reportable.filter(
    (finding) => finding.severity >= thresholds.minSeverityToAutoFix
  )
  const passed = gatekeeperStatus(options.gatekeeper)

  return {
    findings: reportable,
    reportable,
    autoFixable,
    suppressed,
    thresholds,
    gatekeeperPassed: passed,
    shouldInvokeLLM: options.gatekeeper?.shouldInvokeLLM ?? true,
    shouldAutoFix: passed && autoFixable.length > 0,
  }
}

export const judge = judgeFindings
