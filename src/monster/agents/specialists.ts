import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname, isAbsolute, resolve } from 'node:path'
import type { ImagePart } from 'ai'
import { MODELS } from '../config.js'
import { SpecialistResponseSchema, type Finding } from './schema.js'
import { generateValidatedObject } from './structured-output.js'

export interface DiffFileContext {
  filePath: string
  diff: string
  identifiers: string[]
}

export interface CrossFileSignature {
  name: string
  kind: string
  filePath: string
  line: number
  signature: string
  exported: boolean
}

export type SchemaKind = 'prisma' | 'drizzle' | 'sql'

export interface SchemaContextBlock {
  kind: SchemaKind
  filePath: string
  name: string
  line: number
  excerpt: string
  matched: boolean
}

export interface LessonEntry {
  text: string
  date?: string
  tags: string[]
  line?: number
}

export interface PackedContext {
  diff: string
  changedFiles: DiffFileContext[]
  signatures: CrossFileSignature[]
  schemas: SchemaContextBlock[]
  lessons: LessonEntry[]
  prompt: string
  truncated: {
    diff: boolean
    fileScan: boolean
    signatures: boolean
    schemas: boolean
  }
  runtime?: unknown
  [key: string]: unknown
}

export type PackedContextInput =
  | string
  | PackedContext
  | (Partial<PackedContext> & Record<string, unknown>)
export type SpecialistKind = 'rust' | 'typescript' | 'ui-vision'

export interface UIAuditViewport {
  name: 'desktop' | 'mobile'
  width: number
  height: number
  isMobile: boolean
  hasTouch: boolean
}

export interface UIAuditScreenshot {
  route: string
  viewport: UIAuditViewport['name']
  width: number
  height: number
  path: string
  fullPage: boolean
}

export interface UIConsoleError {
  route: string
  viewport: UIAuditViewport['name']
  text: string
  location?: string
}

export interface UIPageError {
  route: string
  viewport: UIAuditViewport['name']
  message: string
  stack?: string
}

export interface UINetworkError {
  route: string
  viewport: UIAuditViewport['name']
  type: 'request-failed' | 'http-error'
  url: string
  method: string
  resourceType: string
  failure?: string
  status?: number
}

export interface UIAuditDevServer {
  command: string
  args: string[]
  port: number
  url: string
  stdoutTail: string
  stderrTail: string
}

export interface UIAuditBundle {
  passed: boolean
  baseUrl: string
  routes: string[]
  outputDir: string
  screenshots: UIAuditScreenshot[]
  consoleErrors: UIConsoleError[]
  pageErrors: UIPageError[]
  networkErrors: UINetworkError[]
  devServer?: UIAuditDevServer
  durationMs: number
}

export interface SpecialistResult {
  specialist: SpecialistKind
  findings: Finding[]
  error?: string
}

export interface SpecialistRunResult {
  rust: SpecialistResult
  typescript: SpecialistResult
  uiVision: SpecialistResult
  findings: Finding[]
}

export interface UIVisionImageInput {
  path?: string
  url?: string
  data?: string | Uint8Array
  base64?: string
  mediaType?: string
}

export type UIVisionImage = string | UIVisionImageInput

export interface SpecialistRunOptions {
  uiAudit?: UIAuditBundle
  uiImages?: readonly UIVisionImage[]
}

type MonsterModel = (typeof MODELS)[keyof typeof MODELS]

const formatValue = (value: unknown): string => {
  if (value == null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

const mediaTypeForPath = (path: string): string => {
  switch (extname(path).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    default:
      return 'image/png'
  }
}

const parseDataUrl = (value: string): { data: string; mediaType: string } | null => {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(value)
  return match ? { mediaType: match[1], data: match[2] } : null
}

const imagePartFromData = (
  data: string | Uint8Array,
  mediaType = 'image/png'
): ImagePart => {
  if (typeof data !== 'string') return { type: 'image', image: data, mediaType }

  const dataUrl = parseDataUrl(data)
  return {
    type: 'image',
    image: dataUrl?.data ?? data,
    mediaType: dataUrl?.mediaType ?? mediaType,
  }
}

const imagePartFromUrl = (url: string, mediaType = 'image/png'): ImagePart | null => {
  try {
    return { type: 'image', image: new URL(url), mediaType }
  } catch {
    return null
  }
}

const resolveImagePath = (path: string, baseDir?: string): string => {
  if (isAbsolute(path)) return path

  const cwdPath = resolve(process.cwd(), path)
  if (existsSync(cwdPath)) return cwdPath

  return resolve(baseDir ?? process.cwd(), path)
}

const imagePartFromPath = (
  path: string,
  baseDir?: string,
  mediaType?: string
): ImagePart | null => {
  const resolvedPath = resolveImagePath(path, baseDir)
  if (!existsSync(resolvedPath)) return null
  return {
    type: 'image',
    image: readFileSync(resolvedPath),
    mediaType: mediaType ?? mediaTypeForPath(resolvedPath),
  }
}

export const toUIVisionImagePart = (input: UIVisionImage): ImagePart | null => {
  if (typeof input === 'string') {
    if (input.startsWith('data:image/')) return imagePartFromData(input)
    if (/^https?:\/\//i.test(input)) return imagePartFromUrl(input)
    return imagePartFromPath(input)
  }

  const mediaType =
    input.mediaType ??
    (input.path ? mediaTypeForPath(input.path) : undefined) ??
    'image/png'

  if (input.data != null) return imagePartFromData(input.data, mediaType)
  if (input.base64 != null) return imagePartFromData(input.base64, mediaType)
  if (input.url) return imagePartFromUrl(input.url, mediaType)
  if (input.path) return imagePartFromPath(input.path, undefined, input.mediaType)

  return null
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isUIAuditBundle = (value: unknown): value is UIAuditBundle => {
  return (
    isRecord(value) &&
    Array.isArray(value.screenshots) &&
    Array.isArray(value.consoleErrors) &&
    Array.isArray(value.pageErrors) &&
    Array.isArray(value.networkErrors)
  )
}

const resolveUIAudit = (
  context: PackedContextInput,
  explicit?: UIAuditBundle
): UIAuditBundle | undefined => {
  if (explicit) return explicit
  if (typeof context === 'string') return undefined
  if (isUIAuditBundle(context.uiAudit)) return context.uiAudit

  const runtime = context.runtime
  if (!isRecord(runtime)) return undefined
  if (isUIAuditBundle(runtime.uiAudit)) return runtime.uiAudit
  if (isUIAuditBundle(runtime.ui)) return runtime.ui

  return undefined
}

const digest = (data: string | Uint8Array): string => {
  return createHash('sha256').update(data).digest('hex')
}

const imagePathKey = (path: string): string => {
  const resolvedPath = resolveImagePath(path)
  if (!existsSync(resolvedPath)) return `path:${resolvedPath}`

  return `path-content:${digest(readFileSync(resolvedPath))}`
}

const imageInputKey = (input: UIVisionImage): string => {
  if (typeof input === 'string') {
    if (input.startsWith('data:image/')) return `data:${digest(input)}`
    if (/^https?:\/\//i.test(input)) return `url:${input}`
    return imagePathKey(input)
  }

  if (typeof input.data === 'string') return `data:${digest(input.data)}`
  if (input.data) return `data-bytes:${digest(input.data)}`
  if (input.base64) return `data:${digest(input.base64)}`
  if (input.url) return `url:${input.url}`
  if (input.path) return imagePathKey(input.path)
  return JSON.stringify(input)
}

const uiImageParts = (
  uiAudit: UIAuditBundle | undefined,
  additionalImages: readonly UIVisionImage[] = []
): ImagePart[] => {
  const screenshotInputs: UIVisionImage[] =
    uiAudit?.screenshots.map((screenshot) => {
      const path = resolveImagePath(screenshot.path, uiAudit.outputDir)
      return {
        path,
        mediaType: mediaTypeForPath(path),
      }
    }) ?? []

  const seen = new Set<string>()
  const parts: ImagePart[] = []

  for (const input of [...screenshotInputs, ...additionalImages]) {
    const key = imageInputKey(input)
    if (seen.has(key)) continue
    seen.add(key)

    const part = toUIVisionImagePart(input)
    if (part) parts.push(part)
    if (parts.length === 6) break
  }

  return parts
}

const SENSITIVE_FIELD_PATTERN =
  /(password|passwd|secret|token|api[-_]?key|authorization|cookie|credential|session)/i

const sanitizeAuditText = (text: string): string => {
  const redacted = text
    .replace(
      /([?&][^=\s&]*(?:token|key|secret|password|signature|auth|session)[^=\s&]*=)[^&\s]+/gi,
      '$1[redacted]'
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(
      /(["']?(?:token|password|passwd|secret|api[-_]?key|authorization|cookie|credential|session)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]?|[^"\\])*(?:"|$)|'(?:\\[\s\S]?|[^'\\])*(?:'|$)|[^\s,}"']+)/gi,
      '$1[redacted]'
    )
    .replace(/\b(?:sk|xox[baprs]|ghp|github_pat|eyJ)[A-Za-z0-9._-]{8,}\b/g, '[redacted]')

  return redacted.length > 1000 ? `${redacted.slice(0, 1000)}...[truncated]` : redacted
}

const sanitizeAuditValue = (value: unknown, key = ''): unknown => {
  if (key === 'stdoutTail' || key === 'stderrTail') return '[omitted]'
  if (SENSITIVE_FIELD_PATTERN.test(key)) return '[redacted]'
  if (typeof value === 'string') return sanitizeAuditText(value)
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => sanitizeAuditValue(entry))
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        sanitizeAuditValue(entryValue, entryKey),
      ])
    )
  }

  return value
}

const sanitizeUIAudit = (uiAudit: UIAuditBundle): unknown => {
  return sanitizeAuditValue(uiAudit)
}

const sanitizeAuditBundles = (value: unknown): unknown => {
  if (isUIAuditBundle(value)) return sanitizeUIAudit(value)
  if (Array.isArray(value)) return value.map((entry) => sanitizeAuditBundles(entry))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeAuditBundles(entry)])
    )
  }

  return value
}

export const formatPackedContext = (context: PackedContextInput): string => {
  if (typeof context === 'string') return context
  if (typeof context.prompt === 'string' && context.prompt.trim()) return context.prompt

  const sections = Object.entries(context)
    .map(([key, value]) => {
      const formatted = formatValue(sanitizeAuditBundles(value)).trim()
      return formatted ? `## ${key}\n${formatted}` : ''
    })
    .filter(Boolean)

  return sections.join('\n\n')
}

const specialistInstructions: Record<SpecialistKind, string> = {
  rust: [
    'You are the Rust Specialist.',
    'Review only Rust correctness problems: ownership, borrowing, lifetimes, unsafe code, concurrency, panic paths, error propagation, trait misuse, and cargo-visible breakage.',
    'Ignore style nits and findings outside Rust code.',
  ].join('\n'),
  typescript: [
    'You are the TypeScript Specialist.',
    'Review only TypeScript/JavaScript correctness problems: type holes, async races, nullability, runtime exceptions, incorrect API use, state inconsistencies, and security bugs.',
    'Ignore style nits, formatting, and purely subjective feedback.',
  ].join('\n'),
  'ui-vision': [
    'You are the UI Vision Specialist.',
    'Review visual and browser-runtime evidence for user-visible breakage: blank screens, broken layouts, overflow, inaccessible controls, console errors, failed network requests, and mobile/desktop regressions.',
    'Use file/line for the most relevant source location. Do not invent visual evidence that is not present in the packed context.',
  ].join('\n'),
}

const buildPrompt = (
  kind: SpecialistKind,
  context: PackedContextInput,
  uiAudit?: UIAuditBundle
): string => {
  const packed = formatPackedContext(context)
  const auditEvidence =
    kind === 'ui-vision' && uiAudit
      ? `\n\nUI audit evidence:\n\`\`\`json\n${JSON.stringify(sanitizeUIAudit(uiAudit), null, 2)}\n\`\`\``
      : ''

  return `${specialistInstructions[kind]}

Return findings using the exact structured schema. Every finding must include:
- severity: integer 1-10, where 10 is catastrophic and 7 is the minimum normally worth reporting
- file: exact repository-relative path
- line: exact positive source line number when known; use 1 only for file-level evidence
- message: concrete defect and impact, not a vague concern
- suggestion: concrete corrective action

Do not report hypothetical issues, missing tests, documentation gaps, formatting, or style preferences.

Packed context:
\`\`\`text
${packed}
\`\`\`${auditEvidence}`
}

const errorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error)
}

const runSpecialist = async (
  kind: SpecialistKind,
  model: MonsterModel,
  context: PackedContextInput,
  imageParts: ImagePart[] = [],
  uiAudit?: UIAuditBundle
): Promise<SpecialistResult> => {
  try {
    const prompt = buildPrompt(kind, context, uiAudit)
    const input =
      imageParts.length > 0
        ? {
            messages: [
              {
                role: 'user' as const,
                content: [{ type: 'text' as const, text: prompt }, ...imageParts],
              },
            ],
          }
        : { prompt }

    const object = await generateValidatedObject({
      model,
      schema: SpecialistResponseSchema,
      schemaName: 'code_review_findings',
      schemaDescription: 'Correctness findings produced by one specialist reviewer',
      ...input,
    })

    return { specialist: kind, findings: object.findings }
  } catch (error) {
    return { specialist: kind, findings: [], error: errorMessage(error) }
  }
}

export const runRustSpecialist = (
  context: PackedContextInput
): Promise<SpecialistResult> => {
  return runSpecialist('rust', MODELS.fast, context)
}

export const runTypeScriptSpecialist = (
  context: PackedContextInput
): Promise<SpecialistResult> => {
  return runSpecialist('typescript', MODELS.fast, context)
}

export const runTsSpecialist = runTypeScriptSpecialist

export const runUIVisionSpecialist = async (
  context: PackedContextInput,
  options: SpecialistRunOptions = {}
): Promise<SpecialistResult> => {
  try {
    const uiAudit = resolveUIAudit(context, options.uiAudit)
    const images = uiImageParts(uiAudit, options.uiImages)
    return await runSpecialist('ui-vision', MODELS.vision, context, images, uiAudit)
  } catch (error) {
    return { specialist: 'ui-vision', findings: [], error: errorMessage(error) }
  }
}

export const runUiVisionSpecialist = runUIVisionSpecialist

export const runSpecialists = async (
  context: PackedContextInput,
  options: SpecialistRunOptions = {}
): Promise<SpecialistRunResult> => {
  const [rust, typescript, uiVision] = await Promise.all([
    runRustSpecialist(context),
    runTypeScriptSpecialist(context),
    runUIVisionSpecialist(context, options),
  ])

  return {
    rust,
    typescript,
    uiVision,
    findings: [...rust.findings, ...typescript.findings, ...uiVision.findings],
  }
}
