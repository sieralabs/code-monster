import { accessSync, constants, existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { sandboxSupported } from '../../src/monster/sandbox.js'
import { runRuntimeUIAudit } from '../../src/monster/runtime-ui'

const chromeOnPath = (): string | undefined => {
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    for (const directory of (process.env.PATH ?? '').split(':')) {
      const candidate = join(directory, name)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Keep searching.
      }
    }
  }
  return undefined
}

const writeServer = async (cwd: string, ignoreSigterm = false): Promise<void> => {
  await writeFile(
    join(cwd, 'server.js'),
    `const http = require('node:http')
${ignoreSigterm ? "process.on('SIGTERM', () => {})\n" : ''}http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>fixture</title><h1>fixture</h1>')
}).listen(Number(process.env.PORT), '127.0.0.1')
`
  )
}

const sandboxDescribe = sandboxSupported() ? describe : describe.skip

sandboxDescribe('runRuntimeUIAudit integration', () => {
  test.skipIf(!chromeOnPath())(
    'starts a dev server, captures both viewport screenshots, and stops cleanly',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'monster-ui-e2e-app-'))
      const outputDir = join(cwd, 'audit')
      await mkdir(cwd, { recursive: true })
      await writeFile(
        join(cwd, 'package.json'),
        JSON.stringify({ scripts: { dev: 'node server.js' } })
      )
      await writeServer(cwd)

      const bundle = await runRuntimeUIAudit({
        cwd,
        port: 31_099,
        routes: ['/'],
        outputDir,
        startupTimeoutMs: 10_000,
        navigationTimeoutMs: 10_000,
        settleMs: 50,
      })

      expect(bundle.passed).toBe(true)
      expect(bundle.devServer?.url).toBe('http://127.0.0.1:31099')
      expect(bundle.screenshots).toHaveLength(2)
      for (const screenshot of bundle.screenshots) {
        expect(existsSync(screenshot.path)).toBe(true)
      }
      expect(bundle.consoleErrors).toEqual([])
      expect(bundle.pageErrors).toEqual([])
      expect(bundle.networkErrors).toEqual([])
    },
    20_000
  )

  test.skipIf(!chromeOnPath())(
    'kills a surviving server worker when its launcher exits on SIGTERM',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'monster-ui-e2e-orphan-'))
      const outputDir = join(cwd, 'audit')
      await writeFile(
        join(cwd, 'launcher.js'),
        `const { spawn } = require('node:child_process')
const { join } = require('node:path')
spawn(process.execPath, [join(__dirname, 'server.js')], { stdio: 'inherit' })
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`
      )
      await writeServer(cwd, true)

      const bundle = await runRuntimeUIAudit({
        cwd,
        port: 31_098,
        routes: ['/'],
        outputDir,
        devServer: { command: process.execPath, args: [join(cwd, 'launcher.js')] },
        startupTimeoutMs: 10_000,
        navigationTimeoutMs: 10_000,
        settleMs: 50,
      })

      expect(bundle.passed).toBe(true)
      await expect(fetch(bundle.baseUrl)).rejects.toThrow()
    },
    20_000
  )
})
