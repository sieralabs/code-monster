import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { runGatekeeper } from '../../src/monster/gatekeeper'

const fixture = () => mkdtempSync(join(tmpdir(), 'monster-gatekeeper-'))

const makeTool = async (
  cwd: string,
  name: string,
  exitCode: number,
  output = '',
  stream: 'stdout' | 'stderr' = 'stderr'
): Promise<void> => {
  const bin = join(cwd, 'node_modules', '.bin')
  await mkdir(bin, { recursive: true })
  const isWindows = process.platform === 'win32'
  const path = join(bin, isWindows ? `${name}.cmd` : name)
  const stderrRedirect = stream === 'stderr' ? (isWindows ? ' 1>&2' : ' >&2') : ''
  const contents = isWindows
    ? `@echo off\n${output ? `echo ${output}${stderrRedirect}\n` : ''}exit /b ${exitCode}\n`
    : `#!/bin/sh\nprintf '%s' '${output}'${stderrRedirect}\nexit ${exitCode}\n`
  await writeFile(path, contents)
  await chmod(path, 0o755)
}

const typeScriptFixture = async (
  tscExit: number,
  biomeExit: number,
  tscStream: 'stdout' | 'stderr' = 'stderr'
): Promise<string> => {
  const cwd = fixture()
  await writeFile(join(cwd, 'tsconfig.json'), '{}')
  await makeTool(cwd, 'tsc', tscExit, tscExit ? 'error TS1005' : '', tscStream)
  await makeTool(cwd, 'biome', biomeExit, biomeExit ? 'lint error' : '')
  return cwd
}

describe('runGatekeeper', () => {
  test('passes TypeScript projects only when tsc and biome both pass', async () => {
    const cwd = await typeScriptFixture(0, 0)

    const result = await runGatekeeper({ cwd })

    expect(result.passed).toBe(true)
    expect(result.shouldInvokeLLM).toBe(true)
    expect(result.languages).toEqual(['typescript'])
    expect(result.checks.map((check) => check.tool).sort()).toEqual(['biome', 'tsc'])
    expect(result.checks.every((check) => check.exitCode === 0)).toBe(true)
  })

  test('blocks the LLM gate and summarizes compiler failures', async () => {
    const cwd = await typeScriptFixture(1, 0, 'stdout')

    const result = await runGatekeeper({ cwd })

    expect(result.passed).toBe(false)
    expect(result.shouldInvokeLLM).toBe(false)
    expect(result.failureSummary.join('\n')).toContain('tsc failed')
    expect(result.failureSummary.join('\n')).toContain('error TS1005')
  })

  test.skipIf(process.platform === 'win32')(
    'fails a timed-out check even when the child exits zero after termination',
    async () => {
      const cwd = fixture()
      await writeFile(join(cwd, 'tsconfig.json'), '{}')
      const bin = join(cwd, 'node_modules', '.bin')
      await mkdir(bin, { recursive: true })
      const tsc = join(bin, 'tsc')
      await writeFile(
        tsc,
        '#!/bin/sh\nexec node -e "process.on(\'SIGTERM\',()=>process.exit(0));setInterval(()=>{},1000)"\n'
      )
      await chmod(tsc, 0o755)
      await makeTool(cwd, 'biome', 0)

      const result = await runGatekeeper({ cwd, timeoutMs: 100 })

      expect(result.passed).toBe(false)
      expect(result.shouldInvokeLLM).toBe(false)
      expect(result.checks.find((check) => check.tool === 'tsc')?.status).toBe('failed')
    },
    5_000
  )

  test('runs cargo clippy with warnings denied for Rust projects', async () => {
    const cwd = fixture()
    await writeFile(join(cwd, 'Cargo.toml'), '[package]\nname = "fixture"\n')
    const fakeBin = join(cwd, 'fake-bin')
    await mkdir(fakeBin)
    const isWindows = process.platform === 'win32'
    const cargo = join(fakeBin, isWindows ? 'cargo.cmd' : 'cargo')
    await writeFile(cargo, isWindows ? '@echo off\nexit /b 0\n' : '#!/bin/sh\nexit 0\n')
    await chmod(cargo, 0o755)

    const result = await runGatekeeper({
      cwd,
      env: { PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
    })

    const clippy = result.checks.find((check) => check.tool === 'cargo-clippy')
    expect(result.passed).toBe(true)
    expect(clippy?.args).toEqual(['clippy', '--locked', '--', '-D', 'warnings'])
  })

  test('fails closed when bounded TypeScript detection is incomplete', async () => {
    const cwd = fixture()
    for (let index = 0; index < 5_001; index += 1) {
      await writeFile(join(cwd, `file-${index}.txt`), 'x')
    }
    await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'src', 'index.ts'), 'export {}\n')

    const result = await runGatekeeper({ cwd })

    expect(result.passed).toBe(false)
    expect(result.shouldInvokeLLM).toBe(false)
    expect(result.blockingReasons[0]).toContain('TypeScript detection reached')
    expect(result.checks).toEqual([])

    const explicit = await runGatekeeper({ cwd, typescript: false })
    expect(explicit.passed).toBe(true)
  }, 20_000)

  test('skips language gates that do not apply', async () => {
    const result = await runGatekeeper({ cwd: fixture() })

    expect(result.passed).toBe(true)
    expect(result.shouldInvokeLLM).toBe(true)
    expect(result.checks).toEqual([])
    expect(result.skippedChecks).toHaveLength(3)
  })
})
