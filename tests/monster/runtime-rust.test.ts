import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  resolveAffectedRustTestModules,
  runRustRuntime,
  rustModuleForFile,
} from '../../src/monster/runtime-rust'

describe('rustModuleForFile', () => {
  test('maps source files to Rust module filters', () => {
    expect(rustModuleForFile('src/foo.rs')).toBe('foo')
    expect(rustModuleForFile('src/foo/mod.rs')).toBe('foo')
    expect(rustModuleForFile('src/foo/bar.rs')).toBe('foo::bar')
    expect(rustModuleForFile('crates/core/src/foo/bar.rs')).toBe('foo::bar')
    expect(rustModuleForFile('tests/integration.rs')).toBe('integration')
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
    const fakeBin = join(cwd, 'fake-bin')
    const argsFile = join(cwd, 'args.txt')
    await mkdir(fakeBin)
    const cargo = join(fakeBin, 'cargo')
    await writeFile(cargo, '#!/bin/sh\nprintf "%s\n" "$@" > "$ARGS_FILE"\nexit 0\n')
    await chmod(cargo, 0o755)

    const result = await runRustRuntime({
      cwd,
      affectedModules: ['foo::bar'],
      env: { PATH: `${fakeBin}:${process.env.PATH}`, ARGS_FILE: argsFile },
    })

    expect(result.passed).toBe(true)
    expect(result.args.slice(0, 3)).toEqual(['nextest', 'run', '--no-fail-fast'])
    expect(result.args.at(-1)).toBe('foo::bar')
    await expect(readFile(argsFile, 'utf8')).resolves.toBe(
      'nextest\nrun\n--no-fail-fast\nfoo::bar\n'
    )
  })

  test('skips when the diff contains no Rust files', async () => {
    const result = await runRustRuntime({ changedFiles: ['web/index.ts'] })

    expect(result.passed).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('No Rust files changed')
  })

  test('returns compiler output instead of throwing when nextest fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'monster-rust-runtime-'))
    const fakeBin = join(cwd, 'fake-bin')
    await mkdir(fakeBin)
    const cargo = join(fakeBin, 'cargo')
    await writeFile(cargo, '#!/bin/sh\necho "test failure" >&2\nexit 101\n')
    await chmod(cargo, 0o755)

    const result = await runRustRuntime({
      cwd,
      affectedModules: ['foo'],
      env: { PATH: `${fakeBin}:${process.env.PATH}` },
    })

    expect(result.passed).toBe(false)
    expect(result.exitCode).toBe(101)
    expect(result.failureSummary).toContain('test failure')
  })
})
