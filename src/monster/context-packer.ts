import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { Lang, parse } from '@ast-grep/napi'
import { AI_LESSONS_FILE, readLessons, type LessonEntry } from './memory'

const execFileAsync = promisify(execFile)

interface AstNode {
  kind(): string
  text(): string
  range(): { start: { line: number } }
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
  maxDiffChars?: number
  maxFilesToScan?: number
  maxSignatures?: number
  maxSchemaBlocks?: number
  maxSchemaChars?: number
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
  options: Pick<ContextPackOptions, 'workspace' | 'baseSha' | 'headSha'>
): string[] => {
  const args = [
    '-C',
    options.workspace,
    'diff',
    '--diff-filter=AMRT',
    `-U${CONTEXT_DIFF_LINES}`,
  ]
  if (options.baseSha && options.headSha) {
    const base = assertSafeRef(options.baseSha, 'baseSha')
    const head = assertSafeRef(options.headSha, 'headSha')
    args.push(`${base}...${head}`)
  } else {
    args.push('--cached')
  }
  return args
}

export const getWideDiff = async (
  options: Pick<ContextPackOptions, 'workspace' | 'baseSha' | 'headSha'>
): Promise<string> => {
  const { stdout } = await execFileAsync('git', buildContextDiffArgs(options), {
    maxBuffer: 1024 * 1024 * 30,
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

const changedTextFromDiff = (diff: string): string =>
  diff
    .split('\n')
    .filter(
      (line) => /^[+-]/.test(line) && !line.startsWith('+++') && !line.startsWith('---')
    )
    .map((line) => line.slice(1))
    .join('\n')

const unquoteGitPath = (path: string): string => {
  if (!path.startsWith('"')) return path
  try {
    return JSON.parse(path) as string
  } catch {
    return path.slice(1, -1)
  }
}

const stripGitPrefix = (path: string): string =>
  unquoteGitPath(path).replace(/^[ab]\//, '')

const parseDiffGitHeader = (line: string): string | null => {
  const prefix = 'diff --git '
  if (!line.startsWith(prefix)) return null
  const rest = line.slice(prefix.length)
  const separator = rest.lastIndexOf(' b/')
  if (separator === -1) return ''
  return stripGitPrefix(rest.slice(separator + 1))
}

/** Split a combined git diff into per-file sections and reference candidates. */
export const parseDiffFileContexts = (
  rawDiff: string,
  maxIdentifiersPerFile = 80
): DiffFileContext[] => {
  const files: DiffFileContext[] = []
  let current: DiffFileContext | null = null

  for (const line of rawDiff.split('\n')) {
    const filePath = parseDiffGitHeader(line)
    if (filePath !== null) {
      current = { filePath, diff: line, identifiers: [] }
      files.push(current)
      continue
    }
    if (!current) continue
    current.diff += `\n${line}`

    if (line.startsWith('+++ ')) {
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

const callableSignature = (node: AstNode, prefix: string): string | null => {
  const name = fieldText(node, 'name')
  if (!name) return null
  const modifiers = leadingModifiers(node).join(' ')
  const keyword = [modifiers, prefix.trim()].filter(Boolean).join(' ')
  const typeParameters = fieldText(node, 'type_parameters')
  const parameters = fieldText(node, 'parameters') || '()'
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
  const parameters = fieldText(value, 'parameters') || '()'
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
    .map((child) => child.text())
    .join(' ')
  return collapse(`${keyword} ${name}${heritage ? ` ${heritage}` : ''}`)
}

const signatureForNode = (
  node: AstNode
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
      const extracted = signatureForNode(node)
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

const lineNumberAt = (text: string, index: number): number => {
  let line = 1
  for (let position = 0; position < index; position++) {
    if (text[position] === '\n') line++
  }
  return line
}

const makeSchemaBlock = (
  kind: SchemaKind,
  filePath: string,
  name: string,
  text: string,
  start: number,
  end: number,
  maxSchemaChars: number,
  candidates: Set<string>
): SchemaContextBlock => ({
  kind,
  filePath,
  name,
  line: lineNumberAt(text, start),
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
        candidates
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
      candidates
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
  const pattern =
    /\bCREATE\s+(?:OR\s+REPLACE\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)["'`]?\s*\(/gi
  for (const match of text.matchAll(pattern)) {
    const openIndex = text.indexOf('(', match.index)
    const closeIndex = findMatchingDelimiter(text, openIndex, '(', ')')
    if (closeIndex === -1) continue
    const name = match[1].split('.').pop() ?? match[1]
    blocks.push(
      makeSchemaBlock(
        'sql',
        filePath,
        name,
        text,
        match.index,
        closeIndex,
        maxSchemaChars,
        candidates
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

    if (filePath.endsWith('.prisma')) {
      blocks.push(...extractPrismaBlocks(text, filePath, maxSchemaChars, candidates))
    } else if (filePath.endsWith('.sql')) {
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
  const schemasTruncated = selected.length > maxBlocks
  return { schemas: selected.slice(0, maxBlocks), fileScanTruncated, schemasTruncated }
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
      .map(
        (schema) =>
          `### ${schema.kind}: ${schema.name} — ${schema.filePath}:${schema.line}\n\n\`\`\`${schema.kind === 'sql' ? 'sql' : schema.kind === 'prisma' ? 'prisma' : 'ts'}\n${schema.excerpt}\n\`\`\``
      )
      .join('\n\n')
    sections.push(`## Schema context\n\n${schemas}`)
  }

  sections.push(
    `## Diff with ${CONTEXT_DIFF_LINES} lines of context\n\n\`\`\`diff\n${context.diff}\n\`\`\``
  )
  return sections.join('\n\n')
}

/**
 * Build the Lane 2 context pack: wide diff, cross-file signatures, schema excerpts,
 * and `.ai-lessons.md` memory in one deterministic object.
 */
export const packContext = async (
  options: ContextPackOptions
): Promise<PackedContext> => {
  const workspace = resolve(options.workspace)
  const rawDiff = await getWideDiff(options)
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS
  const diff = truncateText(rawDiff, maxDiffChars)
  const changedFiles = parseDiffFileContexts(rawDiff)

  const [signatureResult, schemaResult, lessons] = await Promise.all([
    findCrossFileSignatures(workspace, changedFiles, options),
    collectSchemaContext(workspace, changedFiles, options),
    readLessons(workspace, options.memoryFile ?? AI_LESSONS_FILE),
  ])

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
