import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  resolveAffectedRustTestModules,
  runRustRuntime,
  rustModuleForFile,
} from '../../src/monster/runtime-rust'

const writeFakeCargo = async (
  cwd: string,
  behavior: 'args' | 'failure'
): Promise<{ argsFile: string; env: NodeJS.ProcessEnv }> => {
  const fakeBin = join(cwd, 'fake-bin')
  const argsFile = join(cwd, 'args.txt')
  await mkdir(fakeBin)
  const isWindows = process.platform === 'win32'
  const cargo = join(fakeBin, isWindows ? 'cargo.cmd' : 'cargo')
  const contents = isWindows
    ? behavior === 'args'
      ? '@echo off\r\n(for %%a in (%*) do echo %%~a) > "%ARGS_FILE%"\r\nexit /b 0\r\n'
      : '@echo off\r\necho test failure 1>&2\r\nexit /b 101\r\n'
    : behavior === 'args'
      ? '#!/bin/sh\nprintf "%s\n" "$@" > "$ARGS_FILE"\nexit 0\n'
      : '#!/bin/sh\necho "test failure" >&2\nexit 101\n'
  await writeFile(cargo, contents)
  await chmod(cargo, 0o755)
  return {
    argsFile,
    env: { PATH: `${fakeBin}${delimiter}${process.env.PATH}`, ARGS_FILE: argsFile },
  }
}

const readArgsFile = async (path: string): Promise<string[]> =>
  (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean)

describe('rustModuleForFile', () => {
  test('maps source files to Rust module filters', () => {
    expect(rustModuleForFile('src/foo.rs')).toBe('foo')
    expect(rustModuleForFile('src/foo/mod.rs')).toBe('foo')
    expect(rustModuleForFile('src/foo/bar.rs')).toBe('foo::bar')
    expect(rustModuleForFile('crates/core/src/foo/bar.rs')).toBe('foo::bar')
    expect(rustModuleForFile('tests/integration.rs')).toBeUndefined()
    expect(rustModuleForFile('src/lib.rs')).toBeUndefined()
  })
})

describe('resolveAffectedRustTestModules', () => {
  test('deduplicates affected modules and ignores non-Rust files', () => {
    const result = resolveAffectedRustTestModules([
      'src/foo.rs',
      'src/foo/bar.rs',
      'src/foo.rs',
      'web/index.ts',
    ])

    expect(result).toEqual({
      modules: ['foo', 'foo::bar'],
      requiresFullRun: false,
      rustFiles: ['src/foo.rs', 'src/foo/bar.rs', 'src/foo.rs'],
    })
  })

  test('widens crate-wide changes to a full nextest run', () => {
    for (const file of [
      'Cargo.toml',
      'crates/core/Cargo.lock',
      'build.rs',
      'src/main.rs',
    ]) {
      const result = resolveAffectedRustTestModules([file, 'src/foo.rs'])
      expect(result.requiresFullRun).toBe(true)
      expect(result.modules).toEqual([])
    }
  })

  test('ignores changes outside Rust', () => {
    expect(resolveAffectedRustTestModules(['web/index.ts'])).toEqual({
      modules: [],
      requiresFullRun: false,
      rustFiles: [],
    })
  })
})

describe('runRustRuntime', () => {
  test('treats an explicitly empty module list as no tests rather than a full run', async () => {
    const result = await runRustRuntime({ affectedModules: [] })

    expect(result.passed).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('No affected Rust modules provided')
    expect(result.args).toEqual([])
  })

  test('runs cargo nextest with no-fail-fast and affected module filters', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'monster-rust-runtime-'))
    const { argsFile, env } = await writeFakeCargo(cwd, 'args')

    const result = await runRustRuntime({
      cwd,
      affectedModules: ['foo::bar'],
      env,
    })

    expect(result.passed).toBe(true)
    expect(result.args.slice(0, 4)).toEqual([
      'nextest',
      'run',
      '--no-fail-fast',
      '--workspace',
    ])
    expect(result.args.at(-1)).toBe('foo::bar')
    await expect(readArgsFile(argsFile)).resolves.toEqual([
      'nextest',
      'run',
      '--no-fail-fast',
      '--workspace',
      'foo::bar',
    ])
  })

  test('preserves an explicit full-run request when changed files are also provided', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'monster-rust-runtime-'))
    const { argsFile, env } = await writeFakeCargo(cwd, 'args')

    const result = await runRustRuntime({
      cwd,
      changedFiles: ['src/foo.rs'],
      requiresFullRun: true,
      env,
    })

    expect(result.requiresFullRun).toBe(true)
    expect(result.affectedModules).toEqual([])
    await expect(readArgsFile(argsFile)).resolves.toEqual([
      'nextest',
      'run',
      '--no-fail-fast',
      '--workspace',
    ])
  })

  test('skips when the diff contains no Rust files', async () => {
    const result = await runRustRuntime({ changedFiles: ['web/index.ts'] })

    expect(result.passed).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('No Rust files changed')
  })

  test('returns compiler output instead of throwing when nextest fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'monster-rust-runtime-'))
    const { env } = await writeFakeCargo(cwd, 'failure')

    const result = await runRustRuntime({
      cwd,
      affectedModules: ['foo'],
      env,
    })

    expect(result.passed).toBe(false)
    expect(result.exitCode).toBe(101)
    expect(result.failureSummary).toContain('test failure')
  })
})
