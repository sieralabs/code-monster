import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { Lang, parse } from '@ast-grep/napi'
import { AI_LESSONS_FILE, readLessons, type LessonEntry } from './memory.js'

const execFileAsync = promisify(execFile)

interface AstNode {
  kind(): string
  text(): string
  range(): { start: { line: number; index: number } }
  children(): AstNode[]
  parent(): AstNode | null
  ancestors(): AstNode[]
  field(name: string): AstNode | null
}

const asAstNode = (node: unknown): AstNode => node as AstNode

export const CONTEXT_DIFF_LINES = 15
export const DEFAULT_MAX_DIFF_CHARS = 60_000
export const DEFAULT_MAX_FILES_TO_SCAN = 400
export const DEFAULT_MAX_SIGNATURES = 30
export const DEFAULT_MAX_SCHEMA_BLOCKS = 8
export const DEFAULT_MAX_SCHEMA_CHARS = 2_500

export interface ContextPackOptions {
  workspace: string
  baseSha?: string
  headSha?: string
  memoryFile?: string
  lessonWorkspace?: string
  forceTwoDotDiff?: boolean
  maxDiffChars?: number
  maxFilesToScan?: number
  maxSignatures?: number
  maxSchemaBlocks?: number
  maxSchemaChars?: number
  reviewCapture?: ReviewCapture
}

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
}

const SAFE_REF = /^[\w./~^-]+$/
const assertSafeRef = (value: string, label: string): string => {
  if (!SAFE_REF.test(value) || value.startsWith('-')) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

/** Build the argv for the wide diff used as review context. */
export const buildContextDiffArgs = (
  options: Pick<
    ContextPackOptions,
    'workspace' | 'baseSha' | 'headSha' | 'forceTwoDotDiff'
  >
): string[] => {
  const args = [
    '-C',
    options.workspace,
    'diff',
    '--no-color',
    '--no-textconv',
    '--diff-filter=AMDRT',
    `-U${CONTEXT_DIFF_LINES}`,
    '--src-prefix=a/',
    '--dst-prefix=b/',
  ]
  if (options.baseSha && options.headSha) {
    const base = assertSafeRef(options.baseSha, 'baseSha')
    const head = assertSafeRef(options.headSha, 'headSha')
    if (options.forceTwoDotDiff === true) {
      args.push(base, head)
    } else {
      args.push(`${base}...${head}`)
    }
  } else if (options.baseSha || options.headSha) {
    throw new Error('baseSha and headSha must be provided together')
  } else {
    args.push('--cached')
  }
  return args
}

const EMPTY_TREES: Record<string, string> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
}

export interface ReviewCapture {
  diffBase: string
  diffHead: string
  scanTree: string
  useThreeDotDiff: boolean
  headCommit?: string
}

const gitChildEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_INDEX_FILE: undefined,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_PREFIX: undefined,
})

const gitStdout = async (workspace: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync('git', ['-C', workspace, ...args], {
    env: gitChildEnv(),
  })
  return stdout.trim()
}

const resolveCommit = async (workspace: string, ref: string): Promise<string> =>
  gitStdout(workspace, ['rev-parse', '--verify', `${ref}^{commit}`])

const resolveBaseObject = async (
  workspace: string,
  ref: string
): Promise<{ object: string; isCommit: boolean }> => {
  try {
    return {
      object: await gitStdout(workspace, ['rev-parse', '--verify', `${ref}^{commit}`]),
      isCommit: true,
    }
  } catch (commitError) {
    try {
      return {
        object: await gitStdout(workspace, ['rev-parse', '--verify', `${ref}^{tree}`]),
        isCommit: false,
      }
    } catch {
      throw commitError
    }
  }
}

/** Capture immutable tree/commit IDs once so the diff and scans describe the same review. */
export const captureReviewState = async (
  options: Pick<
    ContextPackOptions,
    'workspace' | 'baseSha' | 'headSha' | 'forceTwoDotDiff'
  >
): Promise<ReviewCapture> => {
  if (options.baseSha && options.headSha) {
    const baseInput = assertSafeRef(options.baseSha, 'baseSha')
    const headInput = assertSafeRef(options.headSha, 'headSha')
    const [baseResolution, head] = await Promise.all([
      resolveBaseObject(options.workspace, baseInput),
      resolveCommit(options.workspace, headInput),
    ])
    const base = baseResolution.object
    return {
      diffBase: base,
      diffHead: head,
      scanTree: await gitStdout(options.workspace, [
        'rev-parse',
        '--verify',
        `${head}^{tree}`,
      ]),
      useThreeDotDiff: baseResolution.isCommit && options.forceTwoDotDiff !== true,
      headCommit: head,
    }
  }
  if (options.baseSha || options.headSha) {
    throw new Error('baseSha and headSha must be provided together')
  }

  const objectFormat = await gitStdout(options.workspace, [
    'rev-parse',
    '--show-object-format',
  ])
  const emptyTree = EMPTY_TREES[objectFormat] ?? EMPTY_TREES.sha1
  const resolveOptionalHeadCommit = async (): Promise<string | undefined> => {
    try {
      return await gitStdout(options.workspace, [
        'rev-parse',
        '--verify',
        'HEAD^{commit}',
      ])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (
        !/ambiguous argument|Needed a single revision|unknown revision/i.test(message)
      ) {
        throw error
      }
      return undefined
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const beforeCommit = await resolveOptionalHeadCommit()
    const before = beforeCommit
      ? await gitStdout(options.workspace, [
          'rev-parse',
          '--verify',
          `${beforeCommit}^{tree}`,
        ])
      : emptyTree
    const indexTree = await gitStdout(options.workspace, ['write-tree'])
    const afterCommit = await resolveOptionalHeadCommit()
    if (beforeCommit === afterCommit) {
      return {
        diffBase: before,
        diffHead: indexTree,
        scanTree: indexTree,
        useThreeDotDiff: false,
        headCommit: beforeCommit,
      }
    }
  }
  throw new Error('HEAD changed repeatedly while capturing the staged review')
}

const diffFromCapture = async (
  workspace: string,
  capture: ReviewCapture
): Promise<string> => {
  const args = [
    '-C',
    workspace,
    'diff',
    '--no-color',
    '--no-textconv',
    '--diff-filter=AMDRT',
    `-U${CONTEXT_DIFF_LINES}`,
    '--src-prefix=a/',
    '--dst-prefix=b/',
    capture.useThreeDotDiff
      ? `${capture.diffBase}...${capture.diffHead}`
      : capture.diffBase,
  ]
  if (!capture.useThreeDotDiff) args.push(capture.diffHead)
  const { stdout } = await execFileAsync('git', args, {
    maxBuffer: 1024 * 1024 * 30,
    env: gitChildEnv(),
  })
  return stdout
}

export const getWideDiff = async (
  options: Pick<
    ContextPackOptions,
    'workspace' | 'baseSha' | 'headSha' | 'forceTwoDotDiff'
  >
): Promise<string> => {
  const { stdout } = await execFileAsync('git', buildContextDiffArgs(options), {
    maxBuffer: 1024 * 1024 * 30,
    env: gitChildEnv(),
  })
  return stdout
}

const JS_TS_KEYWORDS = new Set([
  'abstract',
  'any',
  'as',
  'async',
  'await',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'constructor',
  'continue',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'never',
  'new',
  'null',
  'number',
  'object',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'set',
  'static',
  'string',
  'super',
  'switch',
  'symbol',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'unknown',
  'var',
  'void',
  'while',
  'yield',
])

const COMMON_GLOBALS = new Set([
  'Array',
  'Boolean',
  'console',
  'Date',
  'Error',
  'JSON',
  'Map',
  'Math',
  'Number',
  'Object',
  'Promise',
  'RegExp',
  'Set',
  'String',
])

/** Extract identifier candidates from source or diff text. */
export const extractCandidateIdentifiers = (
  text: string,
  maxIdentifiers = 120
): string[] => {
  const seen = new Set<string>()
  const result: string[] = []

  for (const match of text.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
    const identifier = match[0]
    if (
      identifier.length < 3 ||
      JS_TS_KEYWORDS.has(identifier) ||
      COMMON_GLOBALS.has(identifier) ||
      seen.has(identifier)
    ) {
      continue
    }
    seen.add(identifier)
    result.push(identifier)
    if (result.length >= maxIdentifiers) break
  }

  return result
}

const changedTextFromDiff = (diff: string): string => {
  const changedLines: string[] = []
  let inHunk = false

  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true
      continue
    }
    if (!inHunk || !/^[+-]/.test(line)) continue
    changedLines.push(line.slice(1))
  }

  return changedLines.join('\n')
}

const unquoteGitPath = (path: string): string => {
  const withoutLabelTab = path.endsWith('\t') ? path.slice(0, -1) : path
  if (!withoutLabelTab.startsWith('"')) return withoutLabelTab

  const inner = withoutLabelTab.slice(1, -1)
  const parts: Buffer[] = []
  let literal = ''
  const flushLiteral = (): void => {
    if (literal) parts.push(Buffer.from(literal, 'utf8'))
    literal = ''
  }

  for (let index = 0; index < inner.length; index++) {
    const char = inner[index]
    if (char !== '\\') {
      literal += char
      continue
    }

    const next = inner[index + 1]
    if (next === undefined) {
      literal += char
      continue
    }

    if (/[0-7]/.test(next)) {
      flushLiteral()
      let octal = next
      let end = index + 2
      while (end < inner.length && octal.length < 3 && /[0-7]/.test(inner[end])) {
        octal += inner[end]
        end++
      }
      parts.push(Buffer.from([Number.parseInt(octal, 8)]))
      index = end - 1
      continue
    }

    const escapes: Record<string, string> = {
      a: '\x07',
      b: '\b',
      t: '\t',
      n: '\n',
      v: '\v',
      f: '\f',
      r: '\r',
      '"': '"',
      '\\': '\\',
    }
    literal += escapes[next] ?? next
    index++
  }

  flushLiteral()
  return Buffer.concat(parts).toString('utf8')
}

const stripGitPrefix = (path: string): string =>
  unquoteGitPath(path).replace(/^[ab]\//, '')

const splitGitHeaderPaths = (text: string): string[] => {
  if (!text.startsWith('"')) {
    const boundary = text.indexOf(' b/')
    if (boundary > 0) return [text.slice(0, boundary), text.slice(boundary + 1)]
  }
  const tokens: string[] = []
  let token = ''
  let quote: string | null = null
  let escaped = false

  for (const char of text) {
    if (escaped) {
      token += `\\${char}`
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      token += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"') {
      quote = char
      token += char
      continue
    }
    if (/\s/.test(char)) {
      if (token) {
        tokens.push(token)
        token = ''
      }
      continue
    }
    token += char
  }
  if (escaped) token += '\\'
  if (token) tokens.push(token)
  return tokens
}

const parseDiffGitHeader = (line: string): string | null => {
  const prefix = 'diff --git '
  if (!line.startsWith(prefix)) return null
  const paths = splitGitHeaderPaths(line.slice(prefix.length))
  return paths.length >= 2 ? stripGitPrefix(paths[1]) : ''
}

/** Split a combined git diff into per-file sections and reference candidates. */
export const parseDiffFileContexts = (
  rawDiff: string,
  maxIdentifiersPerFile = 80
): DiffFileContext[] => {
  const files: DiffFileContext[] = []
  let current: DiffFileContext | null = null
  let inHunk = false

  for (const line of rawDiff.split('\n')) {
    const filePath = parseDiffGitHeader(line)
    if (filePath !== null) {
      current = { filePath, diff: line, identifiers: [] }
      files.push(current)
      inHunk = false
      continue
    }
    if (!current) continue
    current.diff += `\n${line}`

    if (line.startsWith('@@')) {
      inHunk = true
    } else if (!inHunk && line.startsWith('+++ ')) {
      const newPath = line.slice(4)
      if (newPath !== '/dev/null') current.filePath = stripGitPrefix(newPath)
    }
  }

  for (const file of files) {
    file.identifiers = extractCandidateIdentifiers(
      changedTextFromDiff(file.diff),
      maxIdentifiersPerFile
    )
  }

  return files
}

const truncateText = (text: string, maxChars: number): string => {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n[truncated]`
}

const normalizePath = (path: string): string => path.split(sep).join('/')

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.next',
  '.turbo',
  '.venv',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'target',
])

const listFiles = async (
  workspace: string,
  extensions: Set<string>,
  maxFiles: number
): Promise<{ files: string[]; truncated: boolean }> => {
  const root = resolve(workspace)
  const files: string[] = []
  let truncated = false

  const visit = async (directory: string): Promise<void> => {
    if (files.length >= maxFiles) {
      truncated = true
      return
    }

    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
      if (entry.name.startsWith('.') && entry.name !== '.github') continue
      const absolute = join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await visit(absolute)
      } else if (entry.isFile()) {
        const extension = extname(entry.name).toLowerCase()
        if (extensions.has(extension)) {
          files.push(normalizePath(relative(root, absolute)))
        }
      }
    }
  }

  await visit(root)
  return { files, truncated }
}

const languageForFile = (filePath: string): Lang | null => {
  if (/\.tsx$/i.test(filePath)) return Lang.Tsx
  if (/\.ts$/i.test(filePath) || /\.mts$/i.test(filePath) || /\.cts$/i.test(filePath)) {
    return Lang.TypeScript
  }
  if (/\.jsx$/i.test(filePath)) return Lang.Tsx
  if (/\.js$/i.test(filePath) || /\.mjs$/i.test(filePath) || /\.cjs$/i.test(filePath)) {
    return Lang.JavaScript
  }
  return null
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim()

const shortenSignature = (text: string, maxLength = 240): string =>
  text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text

const isExported = (node: AstNode): boolean =>
  node.ancestors().some((ancestor) => ancestor.kind() === 'export_statement')

const collectExportedNames = (root: AstNode): Set<string> => {
  const names = new Set<string>()

  const visit = (node: AstNode): void => {
    if (node.kind() === 'export_specifier') {
      const exportStatement = node
        .ancestors()
        .find((ancestor) => ancestor.kind() === 'export_statement')
      if (exportStatement?.text().includes(' from ')) return
      const localName = node
        .children()
        .find((child) => ['identifier', 'type_identifier'].includes(child.kind()))
      if (localName) names.add(localName.text())
    }

    if (
      node.kind() === 'export_statement' &&
      node.children().some((child) => child.kind() === 'default')
    ) {
      const defaultName = node
        .children()
        .find((child) => ['identifier', 'type_identifier'].includes(child.kind()))
      if (defaultName) names.add(defaultName.text())
    }

    for (const child of node.children()) visit(child)
  }

  visit(root)
  return names
}

const hasExportedDeclarationAncestor = (
  node: AstNode,
  exportedNames: Set<string>
): boolean =>
  node.ancestors().some((ancestor) => {
    if (
      ![
        'class_declaration',
        'enum_declaration',
        'interface_declaration',
        'type_alias_declaration',
      ].includes(ancestor.kind())
    ) {
      return false
    }
    return exportedNames.has(fieldText(ancestor, 'name'))
  })

const isExportedSymbol = (
  node: AstNode,
  name: string,
  exportedNames: Set<string>
): boolean =>
  isExported(node) ||
  exportedNames.has(name) ||
  hasExportedDeclarationAncestor(node, exportedNames)

const isModuleLevel = (node: AstNode): boolean =>
  node
    .ancestors()
    .every((ancestor) =>
      [
        'program',
        'export_statement',
        'lexical_declaration',
        'variable_declaration',
      ].includes(ancestor.kind())
    )

const fieldText = (node: AstNode, field: string): string => {
  try {
    return node.field(field)?.text() ?? ''
  } catch {
    return ''
  }
}

const leadingModifiers = (node: AstNode): string[] => {
  const modifiers: string[] = []
  for (const child of node.children()) {
    if (
      [
        'abstract',
        'accessibility_modifier',
        'async',
        'override_modifier',
        'readonly',
        'static',
      ].includes(child.kind())
    ) {
      modifiers.push(child.text())
      continue
    }
    if (['identifier', 'property_identifier', 'type_identifier'].includes(child.kind()))
      break
  }
  return modifiers
}

const textBeforeChild = (parent: AstNode, child: AstNode): string =>
  parent.text().slice(0, child.range().start.index - parent.range().start.index)

const SIMPLE_DEFAULT_KINDS = new Set([
  'false',
  'identifier',
  'null',
  'number',
  'regex',
  'string',
  'template_string',
  'true',
  'unary_expression',
  'undefined',
])

const formatParameter = (parameter: AstNode): string => {
  const children = parameter.children()
  const equalsIndex = children.findIndex((child) => child.kind() === '=')
  if (equalsIndex === -1) return collapse(parameter.text())

  const equals = children[equalsIndex]
  const prefix = collapse(textBeforeChild(parameter, equals))
  const defaultNodes = children.slice(equalsIndex + 1)
  const [defaultNode] = defaultNodes
  const defaultText =
    defaultNodes.length === 1 && SIMPLE_DEFAULT_KINDS.has(defaultNode.kind())
      ? collapse(defaultNode.text())
      : '…'
  return `${prefix} = ${defaultText}`
}

const formatParameters = (node: AstNode): string => {
  const parametersNode = node.field('parameters')
  if (!parametersNode) {
    const singleParameter = node.field('parameter')
    return singleParameter ? collapse(singleParameter.text()) : '()'
  }

  const parameters = parametersNode
    .children()
    .filter((child) => ![',', '(', ')', 'comment'].includes(child.kind()))
  if (parameters.length === 0) return '()'
  return `(${parameters.map(formatParameter).join(', ')})`
}

const callableSignature = (node: AstNode, prefix: string): string | null => {
  const name = fieldText(node, 'name')
  if (!name) return null
  const modifiers = leadingModifiers(node).join(' ')
  const keyword = [modifiers, prefix.trim()].filter(Boolean).join(' ')
  const typeParameters = fieldText(node, 'type_parameters')
  const parameters = formatParameters(node)
  const returnType = fieldText(node, 'return_type')
  return collapse(
    `${keyword}${keyword ? ' ' : ''}${name}${typeParameters}${parameters}${returnType}`
  )
}

const variableCallableSignature = (node: AstNode): string | null => {
  const name = fieldText(node, 'name')
  const value = node.field('value')
  if (
    !name ||
    !value ||
    !['arrow_function', 'function_expression'].includes(value.kind())
  ) {
    return null
  }

  const declaration = node.parent()
  const declarationKind = declaration?.children()[0]?.kind() ?? 'const'
  const typeAnnotation = fieldText(node, 'type')
  const parameters = formatParameters(value)
  const returnType = fieldText(value, 'return_type')
  const asyncPrefix = value.text().trimStart().startsWith('async') ? 'async ' : ''
  const callable =
    value.kind() === 'arrow_function'
      ? `${asyncPrefix}${parameters}${returnType} =>`
      : `${asyncPrefix}function${parameters}${returnType}`
  return collapse(`${declarationKind} ${name}${typeAnnotation} = ${callable}`)
}

const classLikeSignature = (node: AstNode, keyword: string): string | null => {
  const name = fieldText(node, 'name')
  if (!name) return null
  const heritage = node
    .children()
    .filter((child) => ['class_heritage', 'extends_type_clause'].includes(child.kind()))
    .map((child) => {
      const text = child.text()
      return text.includes('=>') || text.includes('{') ? 'extends …' : text
    })
    .join(' ')
  return collapse(`${keyword} ${name}${heritage ? ` ${heritage}` : ''}`)
}

const signatureForNode = (
  node: AstNode,
  exportedNames: Set<string>
): Omit<CrossFileSignature, 'filePath' | 'line' | 'exported'> | null => {
  const nodeKind = node.kind()

  if (nodeKind === 'function_declaration' || nodeKind === 'function_signature') {
    if (!isModuleLevel(node)) return null
    const signature = callableSignature(node, 'function ')
    return signature
      ? { name: fieldText(node, 'name'), kind: 'function', signature }
      : null
  }

  if (nodeKind === 'method_definition' || nodeKind === 'method_signature') {
    const modifiers = leadingModifiers(node)
    if (modifiers.includes('private') || modifiers.includes('protected')) return null

    const declaringType = node
      .ancestors()
      .find((ancestor) =>
        ['class_declaration', 'interface_declaration'].includes(ancestor.kind())
      )
    if (
      !declaringType ||
      !isModuleLevel(declaringType) ||
      !isExportedSymbol(declaringType, fieldText(declaringType, 'name'), exportedNames)
    ) {
      return null
    }

    const signature = callableSignature(node, '')
    return signature ? { name: fieldText(node, 'name'), kind: 'method', signature } : null
  }

  if (nodeKind === 'variable_declarator') {
    if (!isModuleLevel(node)) return null
    const signature = variableCallableSignature(node)
    return signature
      ? { name: fieldText(node, 'name'), kind: 'function', signature }
      : null
  }

  if (!isModuleLevel(node)) return null

  if (nodeKind === 'class_declaration') {
    const signature = classLikeSignature(node, 'class')
    return signature ? { name: fieldText(node, 'name'), kind: 'class', signature } : null
  }
  if (nodeKind === 'interface_declaration') {
    const signature = classLikeSignature(node, 'interface')
    return signature
      ? { name: fieldText(node, 'name'), kind: 'interface', signature }
      : null
  }
  if (nodeKind === 'type_alias_declaration') {
    const name = fieldText(node, 'name')
    return name ? { name, kind: 'type', signature: collapse(node.text()) } : null
  }
  if (nodeKind === 'enum_declaration') {
    const name = fieldText(node, 'name')
    return name ? { name, kind: 'enum', signature: `enum ${name}` } : null
  }

  return null
}

const SIGNATURE_NODE_KINDS = new Set([
  'class_declaration',
  'enum_declaration',
  'function_declaration',
  'function_signature',
  'interface_declaration',
  'method_definition',
  'method_signature',
  'type_alias_declaration',
  'variable_declarator',
])

/**
 * Extract public API-shaped signatures from one JavaScript/TypeScript source file.
 * Only declaration signatures are returned; implementation bodies are discarded.
 */
export const extractSignaturesFromSource = (
  source: string,
  filePath: string,
  language?: Lang
): CrossFileSignature[] => {
  const lang = language ?? languageForFile(filePath)
  if (!lang) return []

  let root
  try {
    root = asAstNode(parse(lang, source).root())
  } catch {
    return []
  }

  const exportedNames = collectExportedNames(root)
  const signatures: CrossFileSignature[] = []
  const visit = (node: AstNode): void => {
    if (SIGNATURE_NODE_KINDS.has(node.kind())) {
      const extracted = signatureForNode(node, exportedNames)
      if (extracted) {
        signatures.push({
          ...extracted,
          filePath,
          line: node.range().start.line + 1,
          exported: isExportedSymbol(node, extracted.name, exportedNames),
          signature: shortenSignature(extracted.signature),
        })
      }
    }
    for (const child of node.children()) visit(child)
  }
  visit(root)

  return signatures
}

/**
 * Scan the workspace with ast-grep and return signatures for identifiers referenced
 * by changed files but defined in other files. Full source file contents are never
 * included in the returned context.
 */
export const findCrossFileSignatures = async (
  workspace: string,
  changedFiles: DiffFileContext[],
  options: Pick<ContextPackOptions, 'maxFilesToScan' | 'maxSignatures'> = {}
): Promise<{
  signatures: CrossFileSignature[]
  fileScanTruncated: boolean
  signaturesTruncated: boolean
}> => {
  const maxFiles = options.maxFilesToScan ?? DEFAULT_MAX_FILES_TO_SCAN
  const maxSignatures = options.maxSignatures ?? DEFAULT_MAX_SIGNATURES
  const sourceExtensions = new Set([
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
  ])
  const { files, truncated: fileScanTruncated } = await listFiles(
    workspace,
    sourceExtensions,
    maxFiles
  )

  const definitions = new Map<string, CrossFileSignature[]>()
  for (const filePath of files) {
    let source = ''
    try {
      const fileStat = await stat(join(workspace, filePath))
      if (fileStat.size > 1024 * 1024) continue
      source = await readFile(join(workspace, filePath), 'utf8')
    } catch {
      continue
    }

    for (const signature of extractSignaturesFromSource(source, filePath)) {
      if (!signature.exported) continue
      const existing = definitions.get(signature.name) ?? []
      existing.push(signature)
      definitions.set(signature.name, existing)
    }
  }

  const results: CrossFileSignature[] = []
  const seen = new Set<string>()
  let signaturesTruncated = false

  for (const changedFile of changedFiles) {
    const changedPath = normalizePath(changedFile.filePath)
    for (const identifier of changedFile.identifiers) {
      for (const definition of definitions.get(identifier) ?? []) {
        if (normalizePath(definition.filePath) === changedPath) continue
        const key = `${definition.filePath}:${definition.line}:${definition.name}:${definition.kind}`
        if (seen.has(key)) continue
        if (results.length >= maxSignatures) {
          signaturesTruncated = true
          break
        }
        seen.add(key)
        results.push(definition)
      }
      if (signaturesTruncated) break
    }
    if (signaturesTruncated) break
  }

  return { signatures: results, fileScanTruncated, signaturesTruncated }
}

interface GitTreeEntry {
  oid: string
  mode: string
  path: string
}

const execFileBuffer = async (command: string, args: string[]): Promise<Buffer> =>
  new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      { encoding: 'buffer', maxBuffer: 1024 * 1024 * 30 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : stderr
          rejectPromise(new Error(detail || error.message))
          return
        }
        resolvePromise(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
      }
    )
  })

const SNAPSHOT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.prisma',
  '.sql',
])

const listGitTreeEntries = async (
  workspace: string,
  tree: string
): Promise<GitTreeEntry[]> => {
  const output = await execFileBuffer('git', [
    '-C',
    workspace,
    'ls-tree',
    '--full-tree',
    '-r',
    '-z',
    tree,
  ])
  const entries: GitTreeEntry[] = []
  for (const record of output.toString('utf8').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    if (type !== 'blob' || !mode.startsWith('100')) continue
    const path = record.slice(tab + 1)
    if (!SNAPSHOT_EXTENSIONS.has(extname(path).toLowerCase())) continue
    entries.push({ oid, mode, path })
  }
  return entries
}

const SOURCE_SNAPSHOT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
])

const selectSnapshotEntries = (
  entries: GitTreeEntry[],
  maxFiles: number
): GitTreeEntry[] => {
  const selected = new Set<GitTreeEntry>()
  let sourceCount = 0
  let schemaCount = 0

  for (const entry of entries) {
    const extension = extname(entry.path).toLowerCase()
    const isSource = SOURCE_SNAPSHOT_EXTENSIONS.has(extension)
    const isSchema = isSource || extension === '.prisma' || extension === '.sql'
    if (isSource && sourceCount < maxFiles) {
      sourceCount++
      selected.add(entry)
    }
    if (isSchema && schemaCount < maxFiles) {
      schemaCount++
      selected.add(entry)
    }
  }

  return entries.filter((entry) => selected.has(entry))
}

/** Materialize exact Git blobs from a tree without checkout filters or archive attributes. */
export const materializeReviewSnapshot = async (
  workspace: string,
  tree: string,
  maxFiles = DEFAULT_MAX_FILES_TO_SCAN
): Promise<string> => {
  const snapshotDirectory = await mkdtemp(join(tmpdir(), 'code-monster-context-'))
  try {
    const entries = selectSnapshotEntries(
      await listGitTreeEntries(workspace, tree),
      maxFiles
    )
    let nextIndex = 0
    const workers = Array.from({ length: Math.min(8, entries.length) }, async () => {
      while (nextIndex < entries.length) {
        const entry = entries[nextIndex]
        nextIndex++
        const target = resolve(snapshotDirectory, entry.path)
        if (
          target !== snapshotDirectory &&
          !target.startsWith(`${snapshotDirectory}${sep}`)
        ) {
          continue
        }
        let blob: Buffer
        try {
          blob = await execFileBuffer('git', [
            '-C',
            workspace,
            'cat-file',
            'blob',
            entry.oid,
          ])
        } catch {
          // Missing objects are treated like the existing scanner's unreadable files.
          continue
        }
        if (blob.length > 1024 * 1024) continue
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, blob)
      }
    })
    const results = await Promise.allSettled(workers)
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    if (failure) throw failure.reason
    return snapshotDirectory
  } catch (error) {
    await rm(snapshotDirectory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

const normalizeSymbol = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/s$/, '')

const findMatchingDelimiter = (
  text: string,
  openIndex: number,
  open: string,
  close: string
): number => {
  let depth = 0
  let quote: string | null = null
  let escaped = false
  let lineComment = false
  let blockComment = false

  for (let index = openIndex; index < text.length; index++) {
    const char = text[index]
    const next = text[index + 1]

    if (lineComment) {
      if (char === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        index++
      }
      continue
    }
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === quote) {
        quote = null
      }
      continue
    }
    if ((char === '/' && next === '/') || (char === '-' && next === '-')) {
      lineComment = true
      index++
      continue
    }
    if (char === '/' && next === '*') {
      blockComment = true
      index++
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === open) depth++
    if (char === close) {
      depth--
      if (depth === 0) return index
    }
  }

  return -1
}

const createLineIndex = (text: string): number[] => {
  const lineStarts = [0]
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\n') lineStarts.push(index + 1)
  }
  return lineStarts
}

const lineNumberAt = (lineStarts: number[], index: number): number => {
  let low = 0
  let high = lineStarts.length - 1
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (lineStarts[middle] <= index) {
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return high + 1
}

const makeSchemaBlock = (
  kind: SchemaKind,
  filePath: string,
  name: string,
  text: string,
  start: number,
  end: number,
  maxSchemaChars: number,
  candidates: Set<string>,
  lineStarts: number[]
): SchemaContextBlock => ({
  kind,
  filePath,
  name,
  line: lineNumberAt(lineStarts, start),
  excerpt: truncateText(text.slice(start, end + 1).trim(), maxSchemaChars),
  matched: candidates.has(normalizeSymbol(name)),
})

const extractPrismaBlocks = (
  text: string,
  filePath: string,
  maxSchemaChars: number,
  candidates: Set<string>
): SchemaContextBlock[] => {
  const blocks: SchemaContextBlock[] = []
  const lineStarts = createLineIndex(text)
  const pattern = /\b(model|enum|type|view)\s+([A-Za-z_]\w*)\s*\{/g
  for (const match of text.matchAll(pattern)) {
    const openIndex = text.indexOf('{', match.index)
    const closeIndex = findMatchingDelimiter(text, openIndex, '{', '}')
    if (closeIndex === -1) continue
    blocks.push(
      makeSchemaBlock(
        'prisma',
        filePath,
        match[2],
        text,
        match.index,
        closeIndex,
        maxSchemaChars,
        candidates,
        lineStarts
      )
    )
  }
  return blocks
}

const extractDrizzleBlocks = (
  text: string,
  filePath: string,
  maxSchemaChars: number,
  candidates: Set<string>
): SchemaContextBlock[] => {
  if (!/\b(pgTable|mysqlTable|sqliteTable)\s*\(/.test(text)) return []

  const blocks: SchemaContextBlock[] = []
  const lineStarts = createLineIndex(text)
  const pattern =
    /\bexport\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(pgTable|mysqlTable|sqliteTable)\s*\(/g
  for (const match of text.matchAll(pattern)) {
    const openIndex = text.indexOf('(', match.index)
    const closeIndex = findMatchingDelimiter(text, openIndex, '(', ')')
    if (closeIndex === -1) continue
    const argsStart = text.slice(openIndex, Math.min(openIndex + 240, closeIndex))
    const tableName = argsStart.match(/['"`]([A-Za-z_]\w*)['"`]/)?.[1]
    const block = makeSchemaBlock(
      'drizzle',
      filePath,
      match[1],
      text,
      match.index,
      closeIndex,
      maxSchemaChars,
      candidates,
      lineStarts
    )
    block.matched =
      block.matched || (tableName ? candidates.has(normalizeSymbol(tableName)) : false)
    blocks.push(block)
  }
  return blocks
}

const extractSqlBlocks = (
  text: string,
  filePath: string,
  maxSchemaChars: number,
  candidates: Set<string>
): SchemaContextBlock[] => {
  const blocks: SchemaContextBlock[] = []
  const lineStarts = createLineIndex(text)
  const identifierComponent = '(?:"[^"\\n]+"|`[^`\\n]+`|\\[[^\\]\\n]+\\]|[A-Za-z_]\\w*)'
  const pattern = new RegExp(
    `\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${identifierComponent}(?:\\s*\\.\\s*(${identifierComponent}))?)\\s*\\(`,
    'gi'
  )
  for (const match of text.matchAll(pattern)) {
    const openIndex = match.index + match[0].length - 1
    const closeIndex = findMatchingDelimiter(text, openIndex, '(', ')')
    if (closeIndex === -1) continue
    const rawName = (match[2] ?? match[1]).trim()
    const pairs = new Set(['``', '""', "''", '[]'])
    const name =
      rawName.length >= 2 && pairs.has(`${rawName[0]}${rawName[rawName.length - 1]}`)
        ? rawName.slice(1, -1)
        : rawName
    blocks.push(
      makeSchemaBlock(
        'sql',
        filePath,
        name,
        text,
        match.index,
        closeIndex,
        maxSchemaChars,
        candidates,
        lineStarts
      )
    )
  }
  return blocks
}

const candidateKeys = (changedFiles: DiffFileContext[]): Set<string> => {
  const keys = new Set<string>()
  for (const file of changedFiles) {
    for (const identifier of file.identifiers) {
      keys.add(normalizeSymbol(identifier))
    }
  }
  return keys
}

/** Collect relevant Prisma, Drizzle, and SQL schema blocks without reading them into the prompt wholesale. */
export const collectSchemaContext = async (
  workspace: string,
  changedFiles: DiffFileContext[],
  options: Pick<
    ContextPackOptions,
    'maxFilesToScan' | 'maxSchemaBlocks' | 'maxSchemaChars'
  > = {}
): Promise<{
  schemas: SchemaContextBlock[]
  fileScanTruncated: boolean
  schemasTruncated: boolean
}> => {
  const maxFiles = options.maxFilesToScan ?? DEFAULT_MAX_FILES_TO_SCAN
  const maxBlocks = options.maxSchemaBlocks ?? DEFAULT_MAX_SCHEMA_BLOCKS
  const maxSchemaChars = options.maxSchemaChars ?? DEFAULT_MAX_SCHEMA_CHARS
  const schemaExtensions = new Set([
    '.prisma',
    '.sql',
    '.ts',
    '.mts',
    '.cts',
    '.js',
    '.mjs',
    '.cjs',
  ])
  const { files, truncated: fileScanTruncated } = await listFiles(
    workspace,
    schemaExtensions,
    maxFiles
  )
  const candidates = candidateKeys(changedFiles)
  const blocks: SchemaContextBlock[] = []

  for (const filePath of files) {
    let text = ''
    try {
      const fileStat = await stat(join(workspace, filePath))
      if (fileStat.size > 1024 * 1024) continue
      text = await readFile(join(workspace, filePath), 'utf8')
    } catch {
      continue
    }

    const extension = extname(filePath).toLowerCase()
    if (extension === '.prisma') {
      blocks.push(...extractPrismaBlocks(text, filePath, maxSchemaChars, candidates))
    } else if (extension === '.sql') {
      blocks.push(...extractSqlBlocks(text, filePath, maxSchemaChars, candidates))
    } else {
      blocks.push(...extractDrizzleBlocks(text, filePath, maxSchemaChars, candidates))
    }
  }

  const kindRank: Record<SchemaKind, number> = { prisma: 0, drizzle: 1, sql: 2 }
  const sorted = blocks.sort((a, b) => {
    if (a.matched !== b.matched) return a.matched ? -1 : 1
    if (kindRank[a.kind] !== kindRank[b.kind]) return kindRank[a.kind] - kindRank[b.kind]
    return `${a.filePath}:${a.line}`.localeCompare(`${b.filePath}:${b.line}`)
  })
  const relevant = sorted.filter((block) => block.matched)
  const selected = relevant.length > 0 ? relevant : sorted
  const returnedSchemas = selected.slice(0, maxBlocks)
  const schemasTruncated =
    selected.length > maxBlocks ||
    returnedSchemas.some((schema) => schema.excerpt.endsWith('\n[truncated]'))
  return { schemas: returnedSchemas, fileScanTruncated, schemasTruncated }
}

const formatLessons = (lessons: LessonEntry[]): string => {
  if (lessons.length === 0) return '- No lessons recorded yet.'
  return lessons
    .map((lesson) => {
      const tags = lesson.tags.length > 0 ? ` [${lesson.tags.join(', ')}]` : ''
      const date = lesson.date ? `${lesson.date}: ` : ''
      return `- ${date}${lesson.text}${tags}`
    })
    .join('\n')
}

const markdownFence = (content: string): string => {
  let longestRun = 0
  let currentRun = 0
  for (const char of content) {
    if (char === '`') {
      currentRun++
      longestRun = Math.max(longestRun, currentRun)
    } else {
      currentRun = 0
    }
  }
  return '`'.repeat(Math.max(3, longestRun + 1))
}

/** Render the packed context as a deterministic markdown prompt section. */
export const buildContextPrompt = (context: Omit<PackedContext, 'prompt'>): string => {
  const sections: string[] = []

  sections.push(`## Lessons learned\n\n${formatLessons(context.lessons)}`)

  if (context.signatures.length > 0) {
    const signatures = context.signatures
      .map(
        (signature) =>
          `- \`${signature.signature}\` — ${signature.filePath}:${signature.line}`
      )
      .join('\n')
    sections.push(
      `## Cross-file signatures\n\nOnly API signatures are included here; implementation bodies are intentionally omitted.\n\n${signatures}`
    )
  }

  if (context.schemas.length > 0) {
    const schemas = context.schemas
      .map((schema) => {
        const language =
          schema.kind === 'sql' ? 'sql' : schema.kind === 'prisma' ? 'prisma' : 'ts'
        const fence = markdownFence(schema.excerpt)
        return `### ${schema.kind}: ${schema.name} — ${schema.filePath}:${schema.line}\n\n${fence}${language}\n${schema.excerpt}\n${fence}`
      })
      .join('\n\n')
    sections.push(`## Schema context\n\n${schemas}`)
  }

  const diffFence = markdownFence(context.diff)
  sections.push(
    `## Diff with ${CONTEXT_DIFF_LINES} lines of context\n\n${diffFence}diff\n${context.diff}\n${diffFence}`
  )
  return sections.join('\n\n')
}

const compactHunk = (lines: string[]): string[] => {
  const header = lines[0]
  const match = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/)
  if (!match) return lines
  let oldLine = Number(match[1])
  let newLine = Number(match[3])
  const suffix = match[5]
  const groups: Array<{ oldStart: number; newStart: number; lines: string[] }> = []
  let current: { oldStart: number; newStart: number; lines: string[] } | undefined

  const flush = (): void => {
    if (current && current.lines.length > 0) groups.push(current)
    current = undefined
  }

  for (const line of lines.slice(1)) {
    if (line.startsWith('\\')) {
      current?.lines.push(line)
      continue
    }
    if (line.startsWith('-')) {
      if (!current) current = { oldStart: oldLine, newStart: newLine, lines: [] }
      current.lines.push(line)
      oldLine++
      continue
    }
    if (line.startsWith('+')) {
      if (!current) current = { oldStart: oldLine, newStart: newLine, lines: [] }
      current.lines.push(line)
      newLine++
      continue
    }
    flush()
    if (line.startsWith(' ')) {
      oldLine++
      newLine++
    } else if (line === '') {
      oldLine++
      newLine++
    }
  }
  flush()

  return groups.map((group, groupIndex) => {
    const oldCount = group.lines.filter((line) => line.startsWith('-')).length
    const newCount = group.lines.filter((line) => line.startsWith('+')).length
    const oldStart = oldCount === 0 ? Math.max(0, group.oldStart - 1) : group.oldStart
    const newStart = newCount === 0 ? Math.max(0, group.newStart - 1) : group.newStart
    return [
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${groupIndex === 0 ? suffix : ''}`,
      ...group.lines,
    ].join('\n')
  })
}

const truncateFileDiff = (diff: string, maxChars: number): string => {
  if (diff.length <= maxChars) return diff
  const lines = diff.split('\n')
  const firstHunk = lines.findIndex((line) => line.startsWith('@@'))
  if (firstHunk < 0) return truncateText(diff, maxChars)

  const metadata = lines
    .slice(0, firstHunk)
    .filter(
      (line) =>
        line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('old mode') ||
        line.startsWith('new mode') ||
        line.startsWith('new file mode') ||
        line.startsWith('deleted file mode') ||
        line.startsWith('similarity index') ||
        line.startsWith('dissimilarity index') ||
        line.startsWith('rename from') ||
        line.startsWith('rename to') ||
        line.startsWith('copy from') ||
        line.startsWith('copy to') ||
        line.startsWith('Binary files') ||
        line.startsWith('GIT binary patch')
    )
  const hunks: string[] = []
  let current: string[] = []
  for (const line of lines.slice(firstHunk)) {
    if (line.startsWith('@@')) {
      if (current.length > 0) {
        for (const compacted of compactHunk(current)) hunks.push(compacted)
      }
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) {
    for (const compacted of compactHunk(current)) hunks.push(compacted)
  }
  return truncateText([...metadata, ...hunks].join('\n'), maxChars)
}

const truncateDiffByFile = (
  rawDiff: string,
  changedFiles: readonly DiffFileContext[],
  maxDiffChars: number
): string => {
  if (maxDiffChars <= 0 || rawDiff.length <= maxDiffChars) return rawDiff
  if (changedFiles.length === 0) return truncateText(rawDiff, maxDiffChars)

  const orderedFiles = [...changedFiles].sort((left, right) => {
    const leftDeleted = left.diff.includes('\n+++ /dev/null') ? 1 : 0
    const rightDeleted = right.diff.includes('\n+++ /dev/null') ? 1 : 0
    return leftDeleted - rightDeleted
  })
  const parts: string[] = []
  let remaining = maxDiffChars
  for (const [index, file] of orderedFiles.entries()) {
    const slots = orderedFiles.length - index
    const allocation = Math.max(1, Math.floor(remaining / slots))
    const part = truncateFileDiff(file.diff, allocation)
    parts.push(part)
    remaining -= part.length
    if (remaining <= 0) break
  }
  return `${parts.join('\n')}\n[truncated]`
}

/**
 * Build the Lane 2 context pack: wide diff, cross-file signatures, schema excerpts,
 * and `.ai-lessons.md` memory in one deterministic object.
 */
export const packContext = async (
  options: ContextPackOptions
): Promise<PackedContext> => {
  const workspace = resolve(options.workspace)
  const capture =
    options.reviewCapture ?? (await captureReviewState({ ...options, workspace }))
  const rawDiff = await diffFromCapture(workspace, capture)
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS
  const changedFiles = parseDiffFileContexts(rawDiff)
  const diff = truncateDiffByFile(rawDiff, changedFiles, maxDiffChars)

  const snapshotDirectory = await materializeReviewSnapshot(
    workspace,
    capture.scanTree,
    options.maxFilesToScan ?? DEFAULT_MAX_FILES_TO_SCAN
  )
  let signatureResult: Awaited<ReturnType<typeof findCrossFileSignatures>>
  let schemaResult: Awaited<ReturnType<typeof collectSchemaContext>>
  try {
    ;[signatureResult, schemaResult] = await Promise.all([
      findCrossFileSignatures(snapshotDirectory, changedFiles, options),
      collectSchemaContext(snapshotDirectory, changedFiles, options),
    ])
  } finally {
    await rm(snapshotDirectory, { recursive: true, force: true }).catch(() => {})
  }
  const lessons = await readLessons(
    options.lessonWorkspace ?? workspace,
    options.memoryFile ?? AI_LESSONS_FILE
  )

  const packed = {
    diff,
    changedFiles,
    signatures: signatureResult.signatures,
    schemas: schemaResult.schemas,
    lessons,
    truncated: {
      diff: maxDiffChars > 0 && rawDiff.length > maxDiffChars,
      fileScan: signatureResult.fileScanTruncated || schemaResult.fileScanTruncated,
      signatures: signatureResult.signaturesTruncated,
      schemas: schemaResult.schemasTruncated,
    },
  }

  return {
    ...packed,
    prompt: buildContextPrompt(packed),
  }
}
