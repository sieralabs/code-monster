import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { runGatekeeper } from '../../src/monster/gatekeeper'

const fixture = () => mkdtempSync(join(tmpdir(), 'monster-gatekeeper-'))

const makeTool = async (
  cwd: string,
  name: string,
  exitCode: number,
  output = ''
): Promise<void> => {
  const bin = join(cwd, 'node_modules', '.bin')
  await mkdir(bin, { recursive: true })
  const path = join(bin, name)
  await writeFile(path, `#!/bin/sh\nprintf '%s' '${output}' >&2\nexit ${exitCode}\n`)
  await chmod(path, 0o755)
}

const typeScriptFixture = async (tscExit: number, biomeExit: number): Promise<string> => {
  const cwd = fixture()
  await writeFile(join(cwd, 'tsconfig.json'), '{}')
  await makeTool(cwd, 'tsc', tscExit, tscExit ? 'error TS1005' : '')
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
    const cwd = await typeScriptFixture(1, 0)

    const result = await runGatekeeper({ cwd })

    expect(result.passed).toBe(false)
    expect(result.shouldInvokeLLM).toBe(false)
    expect(result.failureSummary.join('\n')).toContain('tsc failed')
    expect(result.failureSummary.join('\n')).toContain('error TS1005')
  })

  test('runs cargo clippy with warnings denied for Rust projects', async () => {
    const cwd = fixture()
    await writeFile(join(cwd, 'Cargo.toml'), '[package]\nname = "fixture"\n')
    const fakeBin = join(cwd, 'fake-bin')
    await mkdir(fakeBin)
    const cargo = join(fakeBin, 'cargo')
    await writeFile(cargo, '#!/bin/sh\nexit 0\n')
    await chmod(cargo, 0o755)

    const result = await runGatekeeper({
      cwd,
      env: { PATH: `${fakeBin}:${process.env.PATH}` },
    })

    const clippy = result.checks.find((check) => check.tool === 'cargo-clippy')
    expect(result.passed).toBe(true)
    expect(clippy?.args).toEqual(['clippy', '--', '-D', 'warnings'])
  })

  test('skips language gates that do not apply', async () => {
    const result = await runGatekeeper({ cwd: fixture() })

    expect(result.passed).toBe(true)
    expect(result.shouldInvokeLLM).toBe(true)
    expect(result.checks).toEqual([])
    expect(result.skippedChecks).toHaveLength(3)
  })
})
