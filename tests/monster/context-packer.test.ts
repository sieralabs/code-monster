import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildContextDiffArgs,
  captureReviewState,
  collectSchemaContext,
  extractCandidateIdentifiers,
  extractSignaturesFromSource,
  findCrossFileSignatures,
  packContext,
  parseDiffFileContexts,
  type DiffFileContext,
} from '../../src/monster/context-packer'
import { appendLesson } from '../../src/monster/memory'

const execFileAsync = promisify(execFile)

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

const git = async (workspace: string, args: string[]): Promise<void> => {
  await execFileAsync('git', ['-C', workspace, ...args], { env: gitTestEnv() })
}

describe('context diff arguments', () => {
  it('uses git diff -U15 for staged local changes', () => {
    expect(buildContextDiffArgs({ workspace: '/repo' })).toEqual([
      '-C',
      '/repo',
      'diff',
      '--no-color',
      '--no-textconv',
      '--diff-filter=AMDRT',
      '-U15',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--cached',
    ])
  })

  it('uses a three-dot range for pull request refs', () => {
    expect(
      buildContextDiffArgs({ workspace: '/repo', baseSha: 'base123', headSha: 'head456' })
    ).toEqual([
      '-C',
      '/repo',
      'diff',
      '--no-color',
      '--no-textconv',
      '--diff-filter=AMDRT',
      '-U15',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      'base123...head456',
    ])
  })

  it('rejects unsafe refs', () => {
    expect(() =>
      buildContextDiffArgs({ workspace: '/repo', baseSha: 'x;rm -rf /', headSha: 'HEAD' })
    ).toThrow('Invalid baseSha')
  })
})

describe('parseDiffFileContexts', () => {
  it('splits files and extracts identifiers only from changed lines', () => {
    const files = parseDiffFileContexts(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-oldCall()',
        '+const value = helperFunction(userId)',
        'contextCall()',
        'diff --git a/src/b.ts b/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -1 +1 @@',
        '+renderWidget()',
      ].join('\n')
    )

    expect(files).toHaveLength(2)
    expect(files[0].filePath).toBe('src/a.ts')
    expect(files[0].identifiers).toContain('helperFunction')
    expect(files[0].identifiers).toContain('oldCall')
    expect(files[0].identifiers).not.toContain('contextCall')
    expect(files[1].identifiers).toContain('renderWidget')
  })

  it('uses the +++ header for paths containing spaces', () => {
    const files = parseDiffFileContexts(
      [
        'diff --git a/src/file name.ts b/src/file name.ts',
        '--- a/src/file name.ts',
        '+++ b/src/file name.ts',
        '@@ -1 +1 @@',
        '+callHelper()',
      ].join('\n')
    )

    expect(files[0].filePath).toBe('src/file name.ts')
  })

  it('does not treat hunk content as file headers and decodes quoted paths', () => {
    const files = parseDiffFileContexts(
      [
        'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
        '--- "a/src/caf\\303\\251.ts"',
        '+++ "b/src/caf\\303\\251.ts"',
        '@@ -1 +1 @@',
        '+++ helperFunction()',
      ].join('\n')
    )

    expect(files[0].filePath).toBe('src/café.ts')
    expect(files[0].identifiers).toContain('helperFunction')
  })
})

describe('extractCandidateIdentifiers', () => {
  it('filters keywords, globals, and short noise', () => {
    expect(
      extractCandidateIdentifiers('const user = await helperFunction(userId)')
    ).toEqual(['user', 'helperFunction', 'userId'])
  })
})

describe('extractSignaturesFromSource', () => {
  it('extracts signatures without implementation bodies', () => {
    const signatures = extractSignaturesFromSource(
      [
        'export function helperFunction(input: string): string {',
        '  return input + secretImplementationDetail',
        '}',
        'export const buildWidget = async (id: number): Promise<string> => String(id)',
        'export class WidgetService {',
        '  static async loadWidget(id: string): Promise<string> { return id }',
        '  private resetWidget(): void {}',
        '}',
      ].join('\n'),
      'src/widget.ts'
    )

    const helper = signatures.find((signature) => signature.name === 'helperFunction')
    expect(helper).toMatchObject({
      kind: 'function',
      filePath: 'src/widget.ts',
      line: 1,
      exported: true,
    })
    expect(helper?.signature).toBe('function helperFunction(input: string): string')
    expect(helper?.signature).not.toContain('secretImplementationDetail')

    expect(
      signatures.find((signature) => signature.name === 'buildWidget')?.signature
    ).toBe('const buildWidget = async (id: number): Promise<string> =>')
    expect(
      signatures.find((signature) => signature.name === 'WidgetService')?.signature
    ).toBe('class WidgetService')
    expect(
      signatures.find((signature) => signature.name === 'loadWidget')?.signature
    ).toBe('static async loadWidget(id: string): Promise<string>')
    expect(signatures.some((signature) => signature.name === 'resetWidget')).toBe(false)
  })

  it('does not extract local function variables as cross-file APIs', () => {
    const signatures = extractSignaturesFromSource(
      'export function outer() { const localHelper = () => 1; return localHelper() }',
      'src/local.ts'
    )

    expect(signatures.some((signature) => signature.name === 'localHelper')).toBe(false)
  })

  it('marks symbols exported through export clauses as exported', () => {
    const signatures = extractSignaturesFromSource(
      'function reexportedHelper(): void {}\nexport { reexportedHelper }',
      'src/reexported.ts'
    )

    expect(
      signatures.find((signature) => signature.name === 'reexportedHelper')
    ).toMatchObject({
      exported: true,
    })
  })

  it('omits initializer implementations and supports unparenthesized arrows', () => {
    const signatures = extractSignaturesFromSource(
      [
        'export function withCallback(cb = () => internalValue, retries = 2) {}',
        'export function retry(caféCount: number = 2) {}',
        'export const single = value => value',
      ].join('\n'),
      'src/callbacks.ts'
    )

    const callback = signatures.find((signature) => signature.name === 'withCallback')
    expect(callback?.signature).toContain('cb = …')
    expect(callback?.signature).toContain('retries = 2')
    expect(callback?.signature).not.toContain('internalValue')
    expect(signatures.find((signature) => signature.name === 'single')?.signature).toBe(
      'const single = value =>'
    )
    expect(signatures.find((signature) => signature.name === 'retry')?.signature).toBe(
      'function retry(caféCount: number = 2)'
    )
  })

  it('does not mark methods on local classes as exported', () => {
    const signatures = extractSignaturesFromSource(
      [
        'export function makeService() {',
        '  class LocalService { run(): void {} }',
        '  return new LocalService()',
        '}',
      ].join('\n'),
      'src/local-service.ts'
    )

    expect(signatures.some((signature) => signature.name === 'run')).toBe(false)
  })
})

describe('workspace scanning', () => {
  let workspace = ''

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'monster-context-'))
  })

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true })
  })

  const write = async (path: string, content: string): Promise<void> => {
    await mkdir(join(workspace, path, '..'), { recursive: true })
    await writeFile(join(workspace, path), content)
  }

  it('finds matching definitions in other files only', async () => {
    await write(
      'src/definitions.ts',
      'export function helperFunction(input: string): string { return input }\n'
    )
    await write(
      'src/changed.ts',
      'export function localReference() { return helperFunction("x") }\n'
    )
    const changed: DiffFileContext = {
      filePath: 'src/changed.ts',
      diff: '',
      identifiers: ['helperFunction'],
    }

    const result = await findCrossFileSignatures(workspace, [changed])

    expect(result.signatures).toHaveLength(1)
    expect(result.signatures[0]).toMatchObject({
      name: 'helperFunction',
      filePath: 'src/definitions.ts',
    })
    expect(result.signatures[0].signature).not.toContain('return input')
  })

  it('collects matching Prisma, Drizzle, and SQL schema blocks', async () => {
    await write(
      'prisma/schema.prisma',
      'model User {\n  id String @id\n  email String\n}\n\nmodel Post {\n  id String @id\n}\n'
    )
    await write(
      'src/schema.ts',
      "import { pgTable, text } from 'drizzle-orm/pg-core'\nexport const users = pgTable('users', {\n  id: text('id'),\n})\n"
    )
    await write(
      'migrations/001.sql',
      'CREATE TABLE IF NOT EXISTS accounts (\n  id text PRIMARY KEY\n);\n'
    )
    const changed: DiffFileContext = {
      filePath: 'src/changed.ts',
      diff: '',
      identifiers: ['User', 'users', 'accounts'],
    }

    const result = await collectSchemaContext(workspace, [changed])

    expect(result.schemas.map((schema) => schema.kind)).toEqual([
      'prisma',
      'drizzle',
      'sql',
    ])
    expect(result.schemas[0].excerpt).toContain('model User')
    expect(result.schemas[0].excerpt).not.toContain('model Post')
    expect(result.schemas[1].excerpt).toContain("pgTable('users'")
    expect(result.schemas[2].excerpt).toContain('CREATE TABLE')
  })

  it('supports uppercase SQL extensions and independently quoted schema names', async () => {
    await write(
      'migrations/001.SQL',
      'CREATE TABLE "public"."accounts" (\n  id text\n);\n'
    )
    const changed: DiffFileContext = {
      filePath: 'src/changed.ts',
      diff: '',
      identifiers: ['accounts'],
    }

    const result = await collectSchemaContext(workspace, [changed])
    expect(result.schemas[0]).toMatchObject({ kind: 'sql', name: 'accounts' })
  })

  it('packs wide diff, signatures, schema context, and lessons', async () => {
    await write(
      'src/definitions.ts',
      'export function helperFunction(input: string): string { return input }\n'
    )
    await write('src/consumer.ts', 'export const value = 1\n')
    await write('prisma/schema.prisma', 'model User {\n  id String @id\n}\n')
    await appendLesson(workspace, {
      text: 'Check callers before changing signatures',
      date: '2026-01-02',
    })
    await git(workspace, ['init'])
    await git(workspace, ['config', 'user.email', 'test@example.com'])
    await git(workspace, ['config', 'user.name', 'Test'])
    await git(workspace, ['add', '.'])
    await git(workspace, ['commit', '--no-gpg-sign', '-m', 'initial'])

    await write(
      'src/consumer.ts',
      'import { helperFunction } from "./definitions"\nexport const value = helperFunction("user")\n'
    )
    await git(workspace, ['add', 'src/consumer.ts'])
    await write(
      'src/definitions.ts',
      'export function helperFunction(input: string, unstagedOnly: boolean): string { return input }\n'
    )

    const packed = await packContext({ workspace })

    expect(packed.diff).toContain('diff --git a/src/consumer.ts b/src/consumer.ts')
    const helperSignature = packed.signatures.find(
      (signature) => signature.name === 'helperFunction'
    )
    expect(helperSignature).toBeDefined()
    expect(helperSignature?.signature).not.toContain('unstagedOnly')
    expect(packed.lessons[0]?.text).toBe('Check callers before changing signatures')
    expect(packed.prompt).toContain('## Lessons learned')
    expect(packed.prompt).toContain('## Cross-file signatures')
    expect(packed.prompt).toContain('## Schema context')
    expect(packed.prompt).toContain('## Diff with 15 lines of context')
    expect(packed.prompt).not.toContain('return input')
  })

  it('captures the repository index instead of an inherited alternate index', async () => {
    await write('src/consumer.ts', 'export const value = 1\n')
    await git(workspace, ['init'])
    await git(workspace, ['add', '.'])
    const { stdout: expectedTree } = await execFileAsync(
      'git',
      ['-C', workspace, 'write-tree'],
      { env: { ...process.env, GIT_INDEX_FILE: undefined } }
    )

    const previousIndex = process.env.GIT_INDEX_FILE
    process.env.GIT_INDEX_FILE = join(workspace, 'alternate-index')
    try {
      const capture = await captureReviewState({ workspace })
      expect(capture.scanTree).toBe(expectedTree.trim())
    } finally {
      if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = previousIndex
    }
  })
})
