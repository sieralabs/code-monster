import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execa } from 'execa'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { main } from '../../src/monster/cli'

describe('monster cli', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('exits successfully for help output', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(main(['--help'])).resolves.toBe(0)
    await expect(main(['review', '--help'])).resolves.toBe(0)
  })

  it('installs a pre-push hook that skips deletions and uses merge-base for new branches', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const workspace = await mkdtemp(join(tmpdir(), 'monster-cli-test-'))
    try {
      await execa('git', ['init'], { cwd: workspace })

      await expect(main(['init', '--workspace', workspace])).resolves.toBe(0)

      const hook = await readFile(join(workspace, '.git/hooks/pre-push'), 'utf8')
      expect(hook).toContain('case "$local_sha" in')
      expect(hook).toContain('base=$(git merge-base "$local_sha" "$1/HEAD"')
      expect(hook).toContain('monster review --base "$base" --head "$local_sha"')
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('installs into a repository-local configured hooks directory', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const workspace = await mkdtemp(join(tmpdir(), 'monster-cli-test-'))
    try {
      await execa('git', ['init'], { cwd: workspace })
      await execa('git', ['config', 'core.hooksPath', '.githooks'], { cwd: workspace })

      await expect(main(['init', '--workspace', workspace])).resolves.toBe(0)

      const hook = await readFile(join(workspace, '.githooks/pre-push'), 'utf8')
      expect(hook).toContain('code-monster pre-push start')
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('refuses a hooks directory outside the repository without force', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const workspace = await mkdtemp(join(tmpdir(), 'monster-cli-test-'))
    const sharedHooks = await mkdtemp(join(tmpdir(), 'monster-shared-hooks-'))
    try {
      await execa('git', ['init'], { cwd: workspace })
      await execa('git', ['config', 'core.hooksPath', sharedHooks], { cwd: workspace })

      await expect(main(['init', '--workspace', workspace])).resolves.toBe(2)
    } finally {
      await rm(workspace, { recursive: true, force: true })
      await rm(sharedHooks, { recursive: true, force: true })
    }
  })
})
