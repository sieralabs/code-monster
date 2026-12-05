import { mkdtempSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  inspectUI,
  normalizeRoute,
  resolveDevServerPlan,
  screenshotFileName,
} from '../../src/monster/runtime-ui'

vi.mock('playwright', () => ({
  chromium: {
    launch: vi.fn(),
  },
}))

type Handler = (value: unknown) => void

const makePage = (finalUrl = 'http://127.0.0.1:3099/', gotoFails = false) => {
  const handlers = new Map<string, Handler[]>()
  const page: any = {
    on: vi.fn((event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
      return page
    }),
    goto: vi.fn(async () => {
      const emit = (event: string, value: unknown) => {
        for (const handler of handlers.get(event) ?? []) handler(value)
      }
      emit('console', {
        type: () => 'error',
        text: () => 'console exploded',
        location: () => ({
          url: 'http://app.test/app.js',
          lineNumber: 4,
          columnNumber: 2,
        }),
      })
      emit('pageerror', new Error('uncaught exploded'))
      emit('requestfailed', {
        url: () => 'http://app.test/api',
        method: () => 'GET',
        resourceType: () => 'fetch',
        failure: () => ({ errorText: 'net::ERR_FAILED' }),
      })
      emit('response', {
        status: () => 500,
        url: () => 'http://app.test/',
        request: () => ({ method: () => 'GET', resourceType: () => 'document' }),
      })
      if (gotoFails) throw new Error('navigation timeout')
    }),
    waitForTimeout: vi.fn(async () => {}),
    url: vi.fn(() => finalUrl),
    screenshot: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  return page
}

const installBrowserMock = (finalUrl?: string, gotoFails = false) => {
  const pages: any[] = []
  const context = {
    newPage: vi.fn(async () => {
      const page = makePage(finalUrl, gotoFails)
      pages.push(page)
      return page
    }),
    close: vi.fn(async () => {}),
  }
  const browser = {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => {}),
  }
  vi.mocked(chromium.launch).mockResolvedValue(browser as any)
  return { browser, context, pages }
}

describe('runtime-ui helpers', () => {
  test('normalizes routes and creates collision-resistant screenshot names', () => {
    expect(normalizeRoute('dashboard')).toBe('/dashboard')
    expect(normalizeRoute('/')).toBe('/')
    expect(normalizeRoute('//evil.test')).toBe('/evil.test')
    expect(normalizeRoute('/\\evil.test')).toBe('/evil.test')
    expect(normalizeRoute('/\t/evil.test')).toBe('/evil.test')
    expect(screenshotFileName('/', 'desktop')).toMatch(/^index-desktop-[a-f0-9]{8}\.png$/)
    expect(screenshotFileName('/dashboard?tab=settings', 'mobile')).toMatch(
      /^dashboard-tab-settings-mobile-[a-f0-9]{8}\.png$/
    )
    expect(screenshotFileName('/a-b', 'desktop')).not.toBe(
      screenshotFileName('/a/b', 'desktop')
    )
  })

  test('resolves npm dev servers with an explicit forwarded port', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'monster-ui-plan-'))
    await writeFile(
      join(cwd, 'package.json'),
      JSON.stringify({ scripts: { dev: 'vite' }, packageManager: 'npm@10.0.0' })
    )

    await expect(resolveDevServerPlan(cwd, 4321)).resolves.toEqual({
      command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args: ['run', 'dev', '--', '--port', '4321'],
      port: 4321,
      url: 'http://localhost:4321',
    })
  })
})

describe('inspectUI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('captures desktop/mobile screenshots plus console, page, and network errors', async () => {
    installBrowserMock()
    const outputDir = mkdtempSync(join(tmpdir(), 'monster-ui-audit-'))

    const bundle = await inspectUI('http://127.0.0.1:3099', {
      routes: ['/'],
      outputDir,
      settleMs: 0,
    })

    expect(bundle.passed).toBe(false)
    expect(bundle.screenshots).toHaveLength(2)
    expect(
      bundle.screenshots.map((shot) => [shot.viewport, shot.width, shot.height])
    ).toEqual([
      ['desktop', 1440, 900],
      ['mobile', 390, 844],
    ])
    expect(bundle.consoleErrors).toHaveLength(2)
    expect(bundle.consoleErrors[0]).toMatchObject({
      route: '/',
      viewport: 'desktop',
      text: 'console exploded',
      location: 'http://app.test/app.js:4:2',
    })
    expect(bundle.pageErrors).toHaveLength(2)
    expect(bundle.networkErrors).toHaveLength(4)
    expect(
      bundle.networkErrors.filter((error) => error.type === 'request-failed')
    ).toHaveLength(2)
    expect(
      bundle.networkErrors.filter((error) => error.type === 'http-error')
    ).toHaveLength(2)
  })

  test('fails closed without screenshots when navigation redirects to another origin', async () => {
    installBrowserMock('http://evil.test/')
    const outputDir = mkdtempSync(join(tmpdir(), 'monster-ui-audit-'))

    const bundle = await inspectUI('http://127.0.0.1:3099', {
      routes: ['/'],
      outputDir,
      settleMs: 0,
    })

    expect(bundle.passed).toBe(false)
    expect(bundle.screenshots).toEqual([])
    const redirectErrors = bundle.pageErrors.filter((error) =>
      error.message.includes('unexpected origin')
    )
    expect(redirectErrors).toHaveLength(2)
  })

  test('skips foreign-origin screenshots after navigation failures', async () => {
    installBrowserMock('http://evil.test/', true)
    const outputDir = mkdtempSync(join(tmpdir(), 'monster-ui-audit-'))

    const bundle = await inspectUI('http://127.0.0.1:3099', {
      routes: ['/'],
      outputDir,
      settleMs: 0,
    })

    expect(bundle.passed).toBe(false)
    expect(bundle.screenshots).toEqual([])
    expect(
      bundle.pageErrors.filter((error) => error.message.includes('Navigation failed'))
    ).toHaveLength(2)
    expect(
      bundle.pageErrors.filter((error) => error.message.includes('unexpected origin'))
    ).toHaveLength(2)
  })

  test('creates a unique default output directory for each audit', async () => {
    installBrowserMock()
    const cwd = mkdtempSync(join(tmpdir(), 'monster-ui-default-output-'))

    const first = await inspectUI('http://127.0.0.1:3099', {
      cwd,
      routes: ['/'],
      settleMs: 0,
    })
    const second = await inspectUI('http://127.0.0.1:3099', {
      cwd,
      routes: ['/'],
      settleMs: 0,
    })

    expect(first.outputDir).not.toBe(second.outputDir)
    expect(first.outputDir).not.toContain(cwd)
    expect(second.outputDir).not.toContain(cwd)
  })
})
