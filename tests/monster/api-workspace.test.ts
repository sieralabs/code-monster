import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  materializeReviewWorkspace,
  RequestValidationError,
  validateFilePath,
} from '../../src/monster/api-workspace'

const workspaces: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(workspaces.map((cleanup) => cleanup().catch(() => {})))
})

const materialize = async (request: Parameters<typeof materializeReviewWorkspace>[0]) => {
  const materialized = await materializeReviewWorkspace(request)
  workspaces.push(materialized.cleanup)
  return materialized
}

const gitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.GIT_INDEX_FILE
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  return env
}

const stagedFiles = (workspace: string): string[] =>
  execFileSync('git', ['-C', workspace, 'diff', '--cached', '--name-only'], {
    encoding: 'utf8',
    env: gitEnv(),
  })
    .trim()
    .split('\n')
    .filter(Boolean)

describe('validateFilePath', () => {
  it('accepts relative paths', () => {
    expect(validateFilePath('src/app.ts')).toBe('src/app.ts')
    expect(validateFilePath('deep/nested/file.rs')).toBe('deep/nested/file.rs')
  })

  it('rejects traversal and escapes', () => {
    expect(() => validateFilePath('../outside.txt')).toThrow(RequestValidationError)
    expect(() => validateFilePath('a/../../outside.txt')).toThrow(RequestValidationError)
    expect(() => validateFilePath('a/./outside.txt')).toThrow(RequestValidationError)
    expect(() => validateFilePath('/etc/passwd')).toThrow(RequestValidationError)
    expect(() => validateFilePath('C:/evil.txt')).toThrow(RequestValidationError)
    expect(() => validateFilePath('.git/config')).toThrow(RequestValidationError)
    expect(() => validateFilePath('src/.GIT/config')).toThrow(RequestValidationError)
    expect(() => validateFilePath('src/.git/hooks/pre-commit')).toThrow(
      RequestValidationError
    )
    expect(() => validateFilePath('')).toThrow(RequestValidationError)
    expect(() => validateFilePath('bad\npath.txt')).toThrow(RequestValidationError)
    expect(() => validateFilePath('a//b.txt')).toThrow(RequestValidationError)
  })
})

describe('materializeReviewWorkspace', () => {
  it('writes files and stages them against an empty baseline', async () => {
    const materialized = await materialize({
      files: [
        { path: 'src/main.ts', content: 'export const answer = 42\n' },
        { path: 'docs/readme.md', content: '# hi\n' },
      ],
    })
    const written = readFileSync(join(materialized.workspace, 'src/main.ts'), 'utf8')
    expect(written).toBe('export const answer = 42\n')
    expect(stagedFiles(materialized.workspace).sort()).toEqual([
      'docs/readme.md',
      'src/main.ts',
      'tsconfig.json',
    ])
  })

  it('stages a self-applicable unified diff', async () => {
    const diff = [
      'diff --git a/lib/util.ts b/lib/util.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/lib/util.ts',
      '@@ -0,0 +1,2 @@',
      '+export const id = (x: number): number => x',
      '+',
      '',
    ].join('\n')
    const materialized = await materialize({ diff })
    expect(existsSync(join(materialized.workspace, 'lib/util.ts'))).toBe(true)
    expect(stagedFiles(materialized.workspace)).toEqual(['lib/util.ts', 'tsconfig.json'])
  })

  it('rejects a diff that does not apply to an empty tree', async () => {
    const diff = [
      'diff --git a/existing.ts b/existing.ts',
      '--- a/existing.ts',
      '+++ b/existing.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '',
    ].join('\n')
    await expect(materialize({ diff })).rejects.toThrow(RequestValidationError)
  })

  it('rejects requests with neither or both inputs', async () => {
    await expect(materialize({})).rejects.toThrow(RequestValidationError)
    await expect(
      materialize({ files: [{ path: 'a.ts', content: '' }], diff: 'diff --git' })
    ).rejects.toThrow(RequestValidationError)
  })

  it('rejects total content above the size cap', async () => {
    await expect(
      materialize({
        files: [{ path: 'big.ts', content: 'a'.repeat(3 * 1024 * 1024) }],
      })
    ).rejects.toThrow(RequestValidationError)
  })

  it('synthesizes a default tsconfig for TypeScript files', async () => {
    const materialized = await materialize({
      files: [{ path: 'src/a.ts', content: 'export const a = 1\n' }],
    })
    const tsconfig = JSON.parse(
      readFileSync(join(materialized.workspace, 'tsconfig.json'), 'utf8')
    )
    expect(tsconfig.compilerOptions.noEmit).toBe(true)
    expect(stagedFiles(materialized.workspace)).toContain('tsconfig.json')
  })

  it('keeps a client-provided tsconfig and skips it for non-TypeScript requests', async () => {
    const withOwn = await materialize({
      files: [
        { path: 'a.ts', content: 'export const a = 1\n' },
        { path: 'tsconfig.json', content: '{"compilerOptions":{"noEmit":true}}' },
      ],
    })
    expect(readFileSync(join(withOwn.workspace, 'tsconfig.json'), 'utf8')).toBe(
      '{"compilerOptions":{"noEmit":true}}'
    )

    const noTs = await materialize({
      files: [{ path: 'main.py', content: 'print(1)\n' }],
    })
    expect(existsSync(join(noTs.workspace, 'tsconfig.json'))).toBe(false)
  })

  it('force-stages explicitly submitted files even when ignored', async () => {
    const materialized = await materialize({
      files: [
        { path: '.gitignore', content: 'ignored.txt\n' },
        { path: 'ignored.txt', content: 'submitted\n' },
      ],
    })
    expect(stagedFiles(materialized.workspace).sort()).toEqual([
      '.gitignore',
      'ignored.txt',
    ])
  })

  it('does not synthesize tsconfig for a Python-only unified diff', async () => {
    const diff = [
      '--- /dev/null',
      '+++ script.py',
      '@@ -0,0 +1 @@',
      '+print(1)',
      '',
    ].join('\n')
    const materialized = await materialize({ diff })
    expect(existsSync(join(materialized.workspace, 'script.py'))).toBe(true)
    expect(existsSync(join(materialized.workspace, 'tsconfig.json'))).toBe(false)
    expect(stagedFiles(materialized.workspace)).toEqual(['script.py'])
  })

  it('applies plain unified diffs without stripping the first path component', async () => {
    const diff = [
      '--- /dev/null',
      '+++ src/standalone.js',
      '@@ -0,0 +1 @@',
      '+console.log(1)',
      '',
    ].join('\n')
    const materialized = await materialize({ diff })
    expect(existsSync(join(materialized.workspace, 'src/standalone.js'))).toBe(true)
    expect(existsSync(join(materialized.workspace, 'standalone.js'))).toBe(false)
    expect(stagedFiles(materialized.workspace)).toEqual(['src/standalone.js'])
  })

  it('does not use attacker-controlled git configuration', async () => {
    const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = join(tmpdir(), 'does-not-exist-gitconfig')
    try {
      const materialized = await materialize({
        files: [{ path: 'safe.txt', content: 'safe\n' }],
      })
      expect(stagedFiles(materialized.workspace)).toEqual(['safe.txt'])
    } finally {
      if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig
    }
  })

  it('rejects diffs that create symlinks', async () => {
    const diff = [
      'diff --git a/link b/link',
      'new file mode 120000',
      '--- /dev/null',
      '+++ b/link',
      '@@ -0,0 +1 @@',
      '+outside',
      '',
    ].join('\n')
    await expect(materialize({ diff })).rejects.toThrow(RequestValidationError)
  })

  it('does not write through a submitted symlink path', async () => {
    await expect(
      materialize({
        files: [
          { path: 'link', content: 'not a directory\n' },
          { path: 'link/child.ts', content: 'export const child = 1\n' },
        ],
      })
    ).rejects.toThrow(RequestValidationError)
  })

  it('cleans up on validation failure', async () => {
    const apiTempDirs = (): string[] =>
      readdirSync(tmpdir()).filter((entry) => entry.startsWith('monster-api-'))
    const before = new Set(apiTempDirs())
    await expect(
      materialize({ files: [{ path: '../escape.ts', content: 'x' }] })
    ).rejects.toThrow(RequestValidationError)
    expect(apiTempDirs().filter((entry) => !before.has(entry))).toEqual([])
  })
})
