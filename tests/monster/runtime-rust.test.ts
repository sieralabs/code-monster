import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  resolveAffectedRustTestModules,
  runRustRuntime,
  rustModuleForFile,
} from '../../src/monster/runtime-rust'

const temporaryDirectories: string[] = []

const temporaryDirectory = (prefix: string): string => {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop()
    if (directory) rmSync(directory, { recursive: true, force: true })
  }
})

const writeRustFixture = (files: Record<string, string>): string => {
  const cwd = temporaryDirectory('monster-rust-fixture-')
  for (const [file, contents] of Object.entries(files)) {
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  return cwd
}

const libraryFixture = (): string =>
  writeRustFixture({
    'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
    'src/lib.rs': 'mod foo;\nmod nested;\n',
    'src/foo.rs': 'pub mod bar;\n',
    'src/foo/bar.rs': '',
    'src/nested/mod.rs': '',
    'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
    'crates/core/src/lib.rs': 'mod foo;\n',
    'crates/core/src/foo.rs': 'pub mod bar;\n',
    'crates/core/src/foo/bar.rs': '',
  })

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
  test('maps declared source files to Rust module filters', () => {
    const cwd = libraryFixture()

    expect(rustModuleForFile('src/foo.rs', cwd)).toBe('foo')
    expect(rustModuleForFile('src/nested/mod.rs', cwd)).toBe('nested')
    expect(rustModuleForFile('src/foo/bar.rs', cwd)).toBe('foo::bar')
    expect(rustModuleForFile('crates/core/src/foo/bar.rs', cwd)).toBe('foo::bar')
    expect(rustModuleForFile('tests/integration.rs', cwd)).toBeUndefined()
    expect(rustModuleForFile('src/lib.rs', cwd)).toBeUndefined()
  })

  test('widens custom Cargo target roots instead of narrowing them', () => {
    const cwd = writeRustFixture({
      'Cargo.toml':
        '[package]\nname = "fixture"\nversion = "0.1.0"\n\n[lib]\npath = "src/engine.rs"\n',
      'src/engine.rs': 'mod control;\n',
      'src/control.rs': '',
    })

    expect(rustModuleForFile('src/engine.rs', cwd)).toBeUndefined()
    expect(rustModuleForFile('src/control.rs', cwd)).toBe('control')
  })

  test('uses logical module names from path attributes', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs': '#[path = "fast.rs"]\nmod parser;\n',
      'src/fast.rs': '',
    })

    expect(rustModuleForFile('src/fast.rs', cwd)).toBe('parser')
  })

  test('does not treat nested inline-module declarations as top-level mappings', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs': 'mod wrapper {\n#[path = "fast.rs"]\nmod parser;\n}\n',
      'src/fast.rs': '',
    })

    expect(rustModuleForFile('src/fast.rs', cwd)).toBeUndefined()
  })

  test('widens different logical names across library and binary targets', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs': '#[path = "shared.rs"]\nmod lib_side;\n',
      'src/main.rs': '#[path = "shared.rs"]\nmod bin_side;\n',
      'src/shared.rs': '',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBeUndefined()
  })

  test('widens different logical names across workspace members', () => {
    const cwd = writeRustFixture({
      'core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
      'core/src/lib.rs': 'mod shared;\n',
      'core/src/shared.rs': '',
      'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
      'app/src/lib.rs': '#[path = "../../core/src/shared.rs"]\nmod adapter;\n',
    })

    expect(rustModuleForFile('core/src/shared.rs', cwd)).toBeUndefined()
  })

  test('widens different logical names in integration test targets', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs': 'mod shared;\n',
      'src/shared.rs': '',
      'tests/integration.rs': '#[path = "../src/shared.rs"]\nmod integration_shared;\n',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBeUndefined()
  })

  test('widens when any target root has an ambiguous mapping', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs':
        '#[path = "shared.rs"]\nmod first;\n#[path = "shared.rs"]\nmod second;\n',
      'src/main.rs': '#[path = "shared.rs"]\nmod binary_side;\n',
      'src/shared.rs': '',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBeUndefined()
  })

  test('resolves test-only conditional path overrides', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs': '#[cfg_attr(test, path = "shared.rs")]\nmod platform;\n',
      'src/shared.rs': '',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBe('platform')
  })

  test('widens conditional path overrides instead of guessing test configuration', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs':
        '#[cfg_attr(test, path = "shared.rs")]\nmod platform;\n#[path = "shared.rs"]\nmod direct;\n',
      'src/shared.rs': '',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBeUndefined()
  })

  test('does not treat attribute-like doc string contents as cfg attributes', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs':
        '#[doc = "#[cfg(not(test))]"]\n#[path = "shared.rs"]\nmod documented;\nmod shared;\n',
      'src/shared.rs': '',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBeUndefined()
  })

  test('recognizes quoted Cargo target tables before narrowing', () => {
    const cwd = writeRustFixture({
      'Cargo.toml':
        '[package]\nname = "fixture"\nversion = "0.1.0"\n\n[["bin"]]\n"path" = "src/entry.rs"\n',
      'src/lib.rs': '#[path = "shared.rs"]\nmod lib_side;\n',
      'src/entry.rs': '#[path = "shared.rs"]\nmod bin_side;\n',
      'src/shared.rs': '',
    })

    expect(rustModuleForFile('src/shared.rs', cwd)).toBeUndefined()
  })

  test('widens files that are not reachable through module declarations', () => {
    const cwd = writeRustFixture({
      'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      'src/lib.rs': '',
      'src/orphan.rs': '',
    })

    expect(rustModuleForFile('src/orphan.rs', cwd)).toBeUndefined()
  })
})

describe('resolveAffectedRustTestModules', () => {
  test('deduplicates affected modules and ignores non-Rust files', () => {
    const cwd = libraryFixture()
    const result = resolveAffectedRustTestModules(
      ['src/foo.rs', 'src/foo/bar.rs', 'src/foo.rs', 'web/index.ts'],
      cwd
    )

    expect(result).toEqual({
      modules: ['foo', 'foo::bar'],
      requiresFullRun: false,
      rustFiles: ['src/foo.rs', 'src/foo/bar.rs', 'src/foo.rs'],
    })
  })

  test('widens crate-wide and unresolvable changes to a full nextest run', () => {
    const cwd = libraryFixture()
    for (const file of [
      'Cargo.toml',
      'crates/core/Cargo.lock',
      'build.rs',
      'src/main.rs',
      'tests/integration.rs',
    ]) {
      const result = resolveAffectedRustTestModules([file, 'src/foo.rs'], cwd)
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
    const cwd = temporaryDirectory('monster-rust-runtime-')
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
    const cwd = libraryFixture()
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

  test.skipIf(process.platform === 'win32')(
    'fails a timed-out nextest run even when termination exits zero',
    async () => {
      const cwd = temporaryDirectory('monster-rust-runtime-')
      const fakeBin = join(cwd, 'fake-bin')
      await mkdir(fakeBin)
      const cargo = join(fakeBin, 'cargo')
      await writeFile(
        cargo,
        '#!/bin/sh\nexec node -e "process.on(\'SIGTERM\',()=>process.exit(0));setInterval(()=>{},1000)"\n'
      )
      await chmod(cargo, 0o755)

      const result = await runRustRuntime({
        cwd,
        affectedModules: ['foo'],
        timeoutMs: 100,
        env: { PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
      })

      expect(result.passed).toBe(false)
    },
    5_000
  )

  test('returns compiler output instead of throwing when nextest fails', async () => {
    const cwd = temporaryDirectory('monster-rust-runtime-')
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
