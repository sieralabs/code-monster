import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { directCommandRunner, type CommandRunner } from './sandbox.js'

export interface RustModuleResolution {
  /** Rust test-name filters in module-path form, for example `foo::bar`. */
  modules: string[]
  /** True when the change can affect the crate broadly and cannot safely be narrowed. */
  requiresFullRun: boolean
  rustFiles: string[]
}

export interface RustRuntimeOptions {
  cwd?: string
  /** Explicit nextest test-name filters. Prefer this when Lane 2 already resolved modules. */
  affectedModules?: string[]
  /** Changed workspace-relative files used to derive affected Rust modules. */
  changedFiles?: string[]
  /** Explicitly widen to the full suite when the change cannot be module-scoped. */
  requiresFullRun?: boolean
  extraArgs?: string[]
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  commandRunner?: CommandRunner
}

export interface RustRuntimeResult {
  passed: boolean
  skipped: boolean
  reason?: string
  affectedModules: string[]
  requiresFullRun: boolean
  command: string
  args: string[]
  exitCode: number | null
  stdout: string
  stderr: string
  failureSummary?: string
  durationMs: number
}

interface CargoTargetInfo {
  targetRoots: Set<string>
  moduleRoots: string[]
}

interface ModuleDeclaration {
  name: string
  path?: string
}

type CargoTargetCache = Map<string, CargoTargetInfo>

interface RustResolverCache {
  cargoTargets: CargoTargetCache
  moduleMaps: Map<string, Map<string, string[]> | undefined>
  manifests: Map<string, string[] | undefined>
}

const createRustResolverCache = (): RustResolverCache => ({
  cargoTargets: new Map(),
  moduleMaps: new Map(),
  manifests: new Map(),
})

const MAX_MODULE_FILES = 1_000
const MAX_CARGO_SCAN_ENTRIES = 5_000
const MAX_CARGO_MANIFESTS = 200

const normalizePath = (file: string): string =>
  file.replaceAll('\\', '/').replace(/^\.\//, '')

const canonicalPath = (file: string): string => normalizePath(file)

const CARGO_SCAN_IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'target',
  'dist',
  'build',
  '.next',
  'coverage',
])

const discoverCargoManifests = (cwd: string): string[] | undefined => {
  const manifests: string[] = []
  const pending = [cwd]
  let visited = 0

  while (pending.length > 0) {
    const directory = pending.shift()
    if (!directory) break

    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (visited >= MAX_CARGO_SCAN_ENTRIES || manifests.length >= MAX_CARGO_MANIFESTS) {
        return undefined
      }
      visited += 1
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!CARGO_SCAN_IGNORED_DIRECTORIES.has(entry.name)) pending.push(path)
      } else if (entry.isFile() && entry.name === 'Cargo.toml') {
        manifests.push(path)
      }
    }
  }

  return manifests.sort()
}

const cargoManifests = (cwd: string, cache: RustResolverCache): string[] | undefined => {
  const key = canonicalPath(cwd)
  if (!cache.manifests.has(key)) cache.manifests.set(key, discoverCargoManifests(cwd))
  return cache.manifests.get(key)
}

const stripTomlComment = (line: string): string => {
  let quote: 'single' | 'double' | undefined
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (quote === 'double' && character === '\\') {
      index += 1
      continue
    }
    if (quote === 'double' && character === '"') quote = undefined
    else if (quote === 'single' && character === "'") quote = undefined
    else if (!quote && character === '"') quote = 'double'
    else if (!quote && character === "'") quote = 'single'
    else if (!quote && character === '#') return line.slice(0, index)
  }
  return line
}

const decodeTomlString = (value: string, doubleQuoted: boolean): string => {
  if (!doubleQuoted) return value
  try {
    return JSON.parse(`"${value}"`) as string
  } catch {
    return value.replaceAll('\\"', '"').replaceAll('\\\\', '\\')
  }
}

const decodeTomlKey = (key: string): string => {
  if (key.startsWith("'") && key.endsWith("'")) return key.slice(1, -1)
  if (key.startsWith('"') && key.endsWith('"')) {
    return decodeTomlString(key.slice(1, -1), true)
  }
  return key
}

const discoverConventionTargetRoots = (
  manifestDirectory: string,
  ...relativeParts: string[]
): string[] => {
  const targetDirectory = join(manifestDirectory, ...relativeParts)
  if (!existsSync(targetDirectory)) return []

  const roots: string[] = []
  let entries
  try {
    entries = readdirSync(targetDirectory, { withFileTypes: true })
  } catch {
    return roots
  }

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.rs')) {
      roots.push(join(targetDirectory, entry.name))
    } else if (entry.isDirectory()) {
      const main = join(targetDirectory, entry.name, 'main.rs')
      if (existsSync(main)) roots.push(main)
    }
  }
  return roots
}

const discoverBinaryRoots = (manifestDirectory: string): string[] =>
  discoverConventionTargetRoots(manifestDirectory, 'src', 'bin')

const readCargoTargets = (manifest: string): CargoTargetInfo => {
  const manifestDirectory = dirname(manifest)
  const targetRoots = new Set<string>()
  const binaryRoots: string[] = []
  const otherTargetRoots: string[] = []
  let libraryRoot: string | undefined
  let section: 'lib' | 'bin' | 'test' | 'bench' | 'example' | 'other' = 'other'

  let contents = ''
  try {
    contents = readFileSync(manifest, 'utf8')
  } catch {
    return { targetRoots, moduleRoots: [] }
  }

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue

    if (/^\[\s*["']?lib["']?\s*\]$/.test(line)) {
      section = 'lib'
      continue
    }
    const tableTarget = line.match(
      /^\[\[\s*["']?(bin|test|bench|example)["']?\s*\]\]$/
    )?.[1]
    if (tableTarget) {
      section = tableTarget as 'bin' | 'test' | 'bench' | 'example'
      continue
    }
    if (line.startsWith('[')) {
      section = 'other'
      continue
    }

    if (section === 'other') continue
    const pathMatch = line.match(
      /^((?:[A-Za-z0-9_-]+)|"(?:\\.|[^"\\])*"|'[^']*')\s*=\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)')/
    )
    if (!pathMatch || decodeTomlKey(pathMatch[1] ?? '') !== 'path') continue

    const doubleQuoted = pathMatch[2] !== undefined
    const targetPath = resolve(
      manifestDirectory,
      decodeTomlString(pathMatch[2] ?? pathMatch[3] ?? '', doubleQuoted)
    )
    targetRoots.add(canonicalPath(targetPath))
    if (section === 'lib') libraryRoot = targetPath
    if (section === 'bin') binaryRoots.push(targetPath)
    if (section === 'test' || section === 'bench' || section === 'example') {
      otherTargetRoots.push(targetPath)
    }
  }

  if (!libraryRoot) {
    const defaultLibrary = join(manifestDirectory, 'src', 'lib.rs')
    if (existsSync(defaultLibrary)) libraryRoot = defaultLibrary
  }

  const defaultMain = join(manifestDirectory, 'src', 'main.rs')
  if (existsSync(defaultMain)) binaryRoots.push(defaultMain)
  binaryRoots.push(...discoverBinaryRoots(manifestDirectory))
  for (const targetType of ['tests', 'benches', 'examples']) {
    otherTargetRoots.push(...discoverConventionTargetRoots(manifestDirectory, targetType))
  }

  if (libraryRoot) targetRoots.add(canonicalPath(libraryRoot))
  for (const targetRoot of [...binaryRoots, ...otherTargetRoots]) {
    targetRoots.add(canonicalPath(targetRoot))
  }

  const uniqueBinaryRoots = [...new Set(binaryRoots.map(canonicalPath))]
  const uniqueOtherRoots = [...new Set(otherTargetRoots.map(canonicalPath))]
  const moduleRoots = [
    ...(libraryRoot ? [canonicalPath(libraryRoot)] : []),
    ...uniqueBinaryRoots,
    ...uniqueOtherRoots,
  ]
  return {
    targetRoots,
    moduleRoots: [...new Set(moduleRoots)],
  }
}

const cargoTargets = (manifest: string, cache: CargoTargetCache): CargoTargetInfo => {
  const key = canonicalPath(manifest)
  const cached = cache.get(key)
  if (cached) return cached
  const targets = readCargoTargets(manifest)
  cache.set(key, targets)
  return targets
}

interface RustSourceScan {
  text: string
  stringRanges: Array<[number, number]>
}

const scanRustSource = (source: string): RustSourceScan => {
  const characters = source.split('')
  const stringRanges: Array<[number, number]> = []
  let index = 0

  const blankRange = (start: number, end: number): void => {
    for (let position = start; position < end; position += 1) {
      if (characters[position] !== '\n') characters[position] = ' '
    }
  }

  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const start = index
      while (index < source.length && source[index] !== '\n') index += 1
      blankRange(start, index)
      continue
    }

    if (source.startsWith('/*', index)) {
      const start = index
      let depth = 1
      index += 2
      while (index < source.length && depth > 0) {
        if (source.startsWith('/*', index)) {
          depth += 1
          index += 2
        } else if (source.startsWith('*/', index)) {
          depth -= 1
          index += 2
        } else {
          index += 1
        }
      }
      blankRange(start, index)
      continue
    }

    if (source[index] === 'r') {
      let hashEnd = index + 1
      while (source[hashEnd] === '#') hashEnd += 1
      if (source[hashEnd] === '"') {
        const hashes = '#'.repeat(hashEnd - index - 1)
        const terminator = `"${hashes}`
        const end = source.indexOf(terminator, hashEnd + 1)
        const rawEnd = end < 0 ? source.length : end + terminator.length
        stringRanges.push([index, rawEnd])
        index = rawEnd
        continue
      }
    }

    if (source[index] === '"') {
      const start = index
      index += 1
      while (index < source.length) {
        if (source[index] === '\\') index += 2
        else if (source[index] === '"') {
          index += 1
          break
        } else index += 1
      }
      stringRanges.push([start, index])
      continue
    }

    index += 1
  }

  return { text: characters.join(''), stringRanges }
}

const decodeRustString = (value: string): string => {
  try {
    return JSON.parse(`"${value}"`) as string
  } catch {
    return value.replaceAll('\\"', '"').replaceAll('\\\\', '\\')
  }
}

const MODULE_DECLARATION_PATTERN =
  /(?<attributes>(?:\s*#\s*\[[\s\S]*?\]\s*)*)(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(?<name>[A-Za-z_][A-Za-z0-9_]*)\s*;/g
const PATH_ATTRIBUTE_PATTERN = /#\s*\[\s*path\s*=\s*"((?:\\.|[^"\\])*)"\s*\]/

const nestingDepths = (text: string, stringRanges: Array<[number, number]>): number[] => {
  const depths = Array.from({ length: text.length + 1 }, () => 0)
  let depth = 0
  let rangeIndex = 0
  let index = 0
  while (index < text.length) {
    depths[index] = depth
    const range = stringRanges[rangeIndex]
    if (range && index === range[0]) {
      for (let position = index; position < range[1]; position += 1) {
        depths[position] = depth
      }
      index = range[1]
      rangeIndex += 1
      continue
    }
    if (['{', '(', '['].includes(text[index])) depth += 1
    else if (['}', ')', ']'].includes(text[index])) depth = Math.max(0, depth - 1)
    index += 1
  }
  depths[text.length] = depth
  return depths
}

interface ModuleDeclarationScan {
  declarations: ModuleDeclaration[]
  indeterminate: boolean
}

const CONDITIONAL_ATTRIBUTE_COUNT_PATTERN = /#\s*\[\s*cfg(?:_attr)?\s*\(/g
const ACTIVE_TEST_CFG_PATTERN = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/
const INACTIVE_TEST_CFG_PATTERN = /#\s*\[\s*cfg\s*\(\s*not\s*\(\s*test\s*\)\s*\)\s*\]/
const TEST_CFG_ATTR_PATH_PATTERN =
  /#\s*\[\s*cfg_attr\s*\(\s*test\s*,\s*path\s*=\s*"((?:\\.|[^"\\])*)"\s*\)\s*\]/

const matchesOutsideStrings = (
  pattern: RegExp,
  text: string,
  absoluteOffset: number,
  stringRanges: Array<[number, number]>
): RegExpMatchArray[] => {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  const globalPattern = new RegExp(pattern.source, flags)
  return [...text.matchAll(globalPattern)].filter((match) => {
    const position = absoluteOffset + (match.index ?? 0)
    return !stringRanges.some(([start, end]) => position >= start && position < end)
  })
}

const parseModuleDeclarations = (source: string): ModuleDeclarationScan => {
  const scan = scanRustSource(source)
  const depths = nestingDepths(scan.text, scan.stringRanges)
  const declarations: ModuleDeclaration[] = []
  let indeterminate = false
  for (const match of scan.text.matchAll(MODULE_DECLARATION_PATTERN)) {
    const name = match.groups?.name
    const matchIndex = match.index ?? 0
    const insideString = scan.stringRanges.some(
      ([start, end]) => matchIndex >= start && matchIndex < end
    )
    if (!name || insideString) continue
    if (depths[matchIndex] !== 0) {
      indeterminate = true
      continue
    }
    const attributes = match.groups?.attributes ?? ''
    const attributeMatches = (pattern: RegExp): RegExpMatchArray[] =>
      matchesOutsideStrings(pattern, attributes, matchIndex, scan.stringRanges)
    const conditionalAttributeCount = attributeMatches(
      CONDITIONAL_ATTRIBUTE_COUNT_PATTERN
    ).length
    const hasConditionalAttributes = conditionalAttributeCount > 0
    const activeInTests = attributeMatches(ACTIVE_TEST_CFG_PATTERN).length > 0
    const inactiveInTests = attributeMatches(INACTIVE_TEST_CFG_PATTERN).length > 0
    const testPathMatch = attributeMatches(TEST_CFG_ATTR_PATH_PATTERN)[0]
    if (inactiveInTests && conditionalAttributeCount === 1) continue
    const hasOnlyKnownTestCfg =
      !hasConditionalAttributes ||
      (conditionalAttributeCount === 1 && (activeInTests || testPathMatch !== undefined))
    if (hasConditionalAttributes && !hasOnlyKnownTestCfg) {
      indeterminate = true
      continue
    }
    const pathMatch = attributeMatches(PATH_ATTRIBUTE_PATTERN)[0]
    const configuredPath = testPathMatch?.[1] ?? pathMatch?.[1]
    const hasUnsupportedPathAttribute =
      attributeMatches(/#\s*\[\s*path\s*=/).length > 0 && !pathMatch
    const hasUnsupportedCfgAttrPath =
      attributeMatches(/#\s*\[\s*cfg_attr\s*\([\s\S]*?path\s*=/).length > 0 &&
      !testPathMatch
    if (hasUnsupportedPathAttribute || hasUnsupportedCfgAttrPath) {
      indeterminate = true
      continue
    }
    declarations.push({
      name,
      path: configuredPath ? decodeRustString(configuredPath) : undefined,
    })
  }
  return { declarations, indeterminate }
}

const conventionalModuleFile = (
  parentFile: string,
  parentIsRoot: boolean,
  name: string
): string | undefined => {
  const parentDirectory = dirname(parentFile)
  const moduleDirectory =
    parentIsRoot || basename(parentFile) === 'mod.rs'
      ? parentDirectory
      : join(parentDirectory, basename(parentFile, '.rs'))
  const direct = join(moduleDirectory, `${name}.rs`)
  const nested = join(moduleDirectory, name, 'mod.rs')
  const directExists = existsSync(direct)
  const nestedExists = existsSync(nested)
  if (directExists === nestedExists) return undefined
  return directExists ? direct : nested
}

interface ModuleNode {
  file: string
  logicalPath: string
  isRoot: boolean
}

const buildModuleMap = (rootFile: string): Map<string, string[]> | undefined => {
  const mappings = new Map<string, string[]>()
  const visited = new Set<string>()
  const queue: ModuleNode[] = [{ file: rootFile, logicalPath: '', isRoot: true }]
  let processed = 0

  while (queue.length > 0) {
    if (processed >= MAX_MODULE_FILES) return undefined
    const node = queue.shift()
    if (!node) break
    processed += 1

    const fileKey = canonicalPath(node.file)
    const visitKey = `${fileKey}\0${node.logicalPath}`
    if (visited.has(visitKey)) continue
    visited.add(visitKey)

    if (node.logicalPath) {
      const logicalPaths = mappings.get(fileKey) ?? []
      if (!logicalPaths.includes(node.logicalPath)) logicalPaths.push(node.logicalPath)
      mappings.set(fileKey, logicalPaths)
    }

    let source: string
    try {
      source = readFileSync(node.file, 'utf8')
    } catch {
      continue
    }

    const moduleScan = parseModuleDeclarations(source)
    if (moduleScan.indeterminate) return undefined

    for (const declaration of moduleScan.declarations) {
      const childFile = declaration.path
        ? resolve(dirname(node.file), declaration.path)
        : conventionalModuleFile(node.file, node.isRoot, declaration.name)
      if (!childFile || !existsSync(childFile)) continue
      queue.push({
        file: childFile,
        logicalPath: node.logicalPath
          ? `${node.logicalPath}::${declaration.name}`
          : declaration.name,
        isRoot: false,
      })
    }
  }

  return mappings
}

type RootModuleResolution =
  | { kind: 'no-match' }
  | { kind: 'unique'; module: string }
  | { kind: 'indeterminate' }

const resolveModuleInRoot = (
  rootFile: string,
  file: string,
  cache: RustResolverCache
): RootModuleResolution => {
  const rootKey = canonicalPath(rootFile)
  if (!cache.moduleMaps.has(rootKey)) {
    cache.moduleMaps.set(rootKey, buildModuleMap(rootFile))
  }
  const mappings = cache.moduleMaps.get(rootKey)
  if (!mappings) return { kind: 'indeterminate' }

  const logicalPaths = mappings.get(canonicalPath(file)) ?? []
  if (logicalPaths.length === 0) return { kind: 'no-match' }
  if (logicalPaths.length === 1) return { kind: 'unique', module: logicalPaths[0] }
  return { kind: 'indeterminate' }
}

const rustModuleForFileInCwd = (
  file: string,
  cwd: string,
  cache: RustResolverCache
): string | undefined => {
  const normalizedFile = normalizePath(file)
  if (!normalizedFile.endsWith('.rs')) return undefined

  const absoluteCwd = resolve(cwd)
  const absoluteFile = resolve(absoluteCwd, normalizedFile)
  const manifests = cargoManifests(absoluteCwd, cache)
  if (!manifests || manifests.length === 0) return undefined

  const canonicalFile = canonicalPath(absoluteFile)
  const logicalPaths = new Set<string>()
  for (const manifest of manifests) {
    const targets = cargoTargets(manifest, cache.cargoTargets)
    if (targets.targetRoots.has(canonicalFile)) return undefined

    for (const moduleRoot of targets.moduleRoots) {
      const resolution = resolveModuleInRoot(moduleRoot, absoluteFile, cache)
      if (resolution.kind === 'indeterminate') return undefined
      if (resolution.kind === 'unique') logicalPaths.add(resolution.module)
    }
  }

  return logicalPaths.size === 1 ? [...logicalPaths][0] : undefined
}

/**
 * Map one Rust source file to its logical module path.
 *
 * Returns undefined when the file is a target root, is not reachable through Rust
 * module declarations, or has an ambiguous mapping; callers must treat that as a
 * conservative full-test-run signal.
 */
export const rustModuleForFile = (
  file: string,
  cwd: string = process.cwd()
): string | undefined => rustModuleForFileInCwd(file, cwd, createRustResolverCache())

/**
 * Derive nextest filters from changed files, widening to a full run for crate-wide changes.
 * Integration-test filenames are deliberately not used as filters: they name test binaries,
 * while positional nextest filters match test names. Unresolvable module mappings also
 * widen rather than risking a false narrow run.
 */
export const resolveAffectedRustTestModules = (
  changedFiles: string[],
  cwd: string = process.cwd()
): RustModuleResolution => {
  const modules = new Set<string>()
  const rustFiles: string[] = []
  const cache = createRustResolverCache()
  const absoluteCwd = resolve(cwd)
  let requiresFullRun = false

  for (const changedFile of changedFiles) {
    const file = normalizePath(changedFile)
    const isRustFile = file.endsWith('.rs')
    const isCargoManifest = /(^|\/)Cargo\.(toml|lock)$/.test(file)
    if (!isRustFile && !isCargoManifest) continue

    rustFiles.push(file)
    if (isCargoManifest || /(^|\/)build\.rs$/.test(file)) {
      requiresFullRun = true
      continue
    }

    const module = rustModuleForFileInCwd(file, absoluteCwd, cache)
    if (module) modules.add(module)
    else requiresFullRun = true
  }

  return {
    modules: requiresFullRun ? [] : [...modules].sort(),
    requiresFullRun,
    rustFiles,
  }
}

const firstOutputLine = (stdout: string, stderr: string): string => {
  const output = stderr.trim() || stdout.trim()
  const firstLine = output
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  return firstLine ?? 'cargo nextest exited unsuccessfully'
}

const outputText = (value: unknown): string => (typeof value === 'string' ? value : '')

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const skippedResult = (
  reason: string,
  requiresFullRun: boolean,
  started: number
): RustRuntimeResult => ({
  passed: true,
  skipped: true,
  reason,
  affectedModules: [],
  requiresFullRun,
  command: 'cargo',
  args: [],
  exitCode: null,
  stdout: '',
  stderr: '',
  durationMs: Math.round(performance.now() - started),
})

/**
 * Run cargo nextest for affected Rust modules only.
 *
 * `--workspace` is intentionally included: positional filters scope which tests run, but
 * they do not select the workspace packages that own changed files. Crate-wide changes use
 * no positional filters because they can affect tests outside a single module.
 *
 * Security note: running tests is repository-controlled code execution. Callers reviewing
 * untrusted checkouts must establish the outer sandbox and credential boundary; this
 * helper intentionally does not pretend to provide that isolation itself.
 */
export const runRustRuntime = async (
  options: RustRuntimeOptions = {}
): Promise<RustRuntimeResult> => {
  const started = performance.now()
  const cwd = resolve(options.cwd ?? process.cwd())
  const timeoutMs = options.timeoutMs ?? 120_000

  let modules: string[] | undefined = options.affectedModules
  let requiresFullRun = options.requiresFullRun ?? false
  if (modules === undefined && options.changedFiles !== undefined) {
    const resolution = resolveAffectedRustTestModules(options.changedFiles, cwd)
    modules = resolution.modules
    requiresFullRun = requiresFullRun || resolution.requiresFullRun
    if (!requiresFullRun && resolution.rustFiles.length > 0 && modules.length === 0) {
      return skippedResult(
        'No affected Rust test modules could be derived',
        requiresFullRun,
        started
      )
    }
    if (!requiresFullRun && resolution.rustFiles.length === 0) {
      return skippedResult('No Rust files changed', requiresFullRun, started)
    }
  }

  if (modules !== undefined && modules.length === 0 && !requiresFullRun) {
    return skippedResult('No affected Rust modules provided', requiresFullRun, started)
  }

  const filters = requiresFullRun ? [] : (modules ?? [])
  const args = [
    'nextest',
    'run',
    '--no-fail-fast',
    '--workspace',
    ...(options.extraArgs ?? []),
    ...filters,
  ]

  try {
    const result = await (options.commandRunner ?? directCommandRunner)('cargo', args, {
      cwd,
      env: options.env,
      timeoutMs,
    })
    const stdout = outputText(result.stdout)
    const stderrOutput = outputText(result.stderr)
    const passed = !result.failed
    const stderr =
      stderrOutput ||
      (passed || stdout
        ? ''
        : result.shortMessage || result.message || 'cargo nextest failed')
    return {
      passed,
      skipped: false,
      affectedModules: filters,
      requiresFullRun,
      command: 'cargo',
      args,
      exitCode: result.exitCode ?? null,
      stdout,
      stderr,
      failureSummary: passed ? undefined : firstOutputLine(stdout, stderr),
      durationMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    const stderr = errorMessage(error)
    return {
      passed: false,
      skipped: false,
      affectedModules: filters,
      requiresFullRun,
      command: 'cargo',
      args,
      exitCode: null,
      stdout: '',
      stderr,
      failureSummary: firstOutputLine('', stderr),
      durationMs: Math.round(performance.now() - started),
    }
  }
}
