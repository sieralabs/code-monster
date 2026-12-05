import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium } from 'playwright'
import { MONSTER_CONFIG } from './config'

export interface UIAuditViewport {
  name: 'desktop' | 'mobile'
  width: number
  height: number
  isMobile: boolean
  hasTouch: boolean
}

export const UI_AUDIT_VIEWPORTS: readonly UIAuditViewport[] = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false },
  { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true },
]

export interface UIAuditScreenshot {
  route: string
  viewport: UIAuditViewport['name']
  width: number
  height: number
  path: string
  fullPage: boolean
}

export interface UIConsoleError {
  route: string
  viewport: UIAuditViewport['name']
  text: string
  location?: string
}

export interface UIPageError {
  route: string
  viewport: UIAuditViewport['name']
  message: string
  stack?: string
}

export interface UINetworkError {
  route: string
  viewport: UIAuditViewport['name']
  type: 'request-failed' | 'http-error'
  url: string
  method: string
  resourceType: string
  failure?: string
  status?: number
}

export interface UIAuditDevServer {
  command: string
  args: string[]
  port: number
  url: string
  stdoutTail: string
  stderrTail: string
}

export interface UIAuditBundle {
  /** True when no console errors, uncaught page errors, or network errors were observed. */
  passed: boolean
  baseUrl: string
  routes: string[]
  outputDir: string
  screenshots: UIAuditScreenshot[]
  consoleErrors: UIConsoleError[]
  pageErrors: UIPageError[]
  networkErrors: UINetworkError[]
  devServer?: UIAuditDevServer
  durationMs: number
}

export interface InspectUIOptions {
  cwd?: string
  routes?: string[]
  outputDir?: string
  navigationTimeoutMs?: number
  settleMs?: number
  headless?: boolean
  chromiumExecutablePath?: string
}

export interface DevServerPlan {
  command: string
  args: string[]
  port: number
  url: string
}

export interface StartDevServerOptions {
  cwd: string
  port?: number
  command?: string
  args?: string[]
  startupTimeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface DevServerHandle {
  plan: DevServerPlan
  pid?: number
  logs: { stdout: string; stderr: string }
  stop: () => Promise<void>
}

export interface RuntimeUIOptions extends InspectUIOptions {
  baseUrl?: string
  port?: number
  devServer?: {
    command: string
    args?: string[]
  }
  startupTimeoutMs?: number
  env?: NodeJS.ProcessEnv
}

interface PackageJson {
  scripts?: Record<string, string>
  packageManager?: string
}

const executableOnPath = (name: string): string | undefined => {
  for (const directory of (process.env.PATH ?? '').split(
    process.platform === 'win32' ? ';' : ':'
  )) {
    if (!directory) continue
    const candidate = join(directory, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Keep searching PATH.
    }
  }
  return undefined
}

const systemChromiumExecutable = (): string | undefined => {
  if (process.env.CHROME_BIN) {
    try {
      accessSync(process.env.CHROME_BIN, constants.X_OK)
      return process.env.CHROME_BIN
    } catch {
      // Fall through to PATH lookup.
    }
  }
  const names =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe']
      : process.platform === 'darwin'
        ? ['Google Chrome', 'Chromium']
        : ['google-chrome', 'chromium', 'chromium-browser']
  for (const name of names) {
    const path = executableOnPath(name)
    if (path) return path
  }
  return undefined
}

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

const appendTail = (current: string, chunk: string, maxLength = 12_000): string =>
  `${current}${chunk}`.slice(-maxLength)

const executableName = (name: string): string =>
  process.platform === 'win32' && ['npm', 'pnpm', 'yarn', 'bun'].includes(name)
    ? `${name}.cmd`
    : name

export const normalizeRoute = (route: string): string => {
  const trimmed = route.trim()
  if (!trimmed) return '/'
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

export const screenshotFileName = (
  route: string,
  viewport: UIAuditViewport['name']
): string => {
  const slug = normalizeRoute(route)
    .replace(/^\//, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
  const digest = createHash('sha256')
    .update(normalizeRoute(route))
    .digest('hex')
    .slice(0, 8)
  return `${slug || 'index'}-${viewport}-${digest}.png`
}

/** Poll until an HTTP server accepts requests; any HTTP response counts as ready. */
export const waitForServer = async (
  url: string,
  timeoutMs: number,
  shouldAbort?: () => boolean
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (shouldAbort?.()) return false
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) })
      await response.body?.cancel()
      return true
    } catch {
      await sleep(250)
    }
  }
  return false
}

/** Resolve the target repository's dev script without assuming one package manager. */
export const resolveDevServerPlan = async (
  cwd: string,
  port = MONSTER_CONFIG.devServerPort
): Promise<DevServerPlan> => {
  const packageJsonPath = join(cwd, 'package.json')
  if (!existsSync(packageJsonPath)) {
    throw new Error(`Cannot start dev server: ${packageJsonPath} does not exist`)
  }

  const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as PackageJson
  if (!packageJson.scripts?.dev) {
    throw new Error('Cannot start dev server: package.json has no "dev" script')
  }

  const packageManager =
    packageJson.packageManager?.split('@')[0] ??
    (existsSync(join(cwd, 'pnpm-lock.yaml'))
      ? 'pnpm'
      : existsSync(join(cwd, 'yarn.lock'))
        ? 'yarn'
        : existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))
          ? 'bun'
          : 'npm')
  if (packageManager === 'yarn') {
    return {
      command: executableName('yarn'),
      args: ['dev', '--port', String(port)],
      port,
      url: `http://127.0.0.1:${port}`,
    }
  }
  if (packageManager === 'pnpm') {
    return {
      command: executableName('pnpm'),
      args: ['run', 'dev', '--', '--port', String(port)],
      port,
      url: `http://127.0.0.1:${port}`,
    }
  }
  if (packageManager === 'bun') {
    return {
      command: executableName('bun'),
      args: ['run', 'dev', '--port', String(port)],
      port,
      url: `http://127.0.0.1:${port}`,
    }
  }
  return {
    command: executableName('npm'),
    args: ['run', 'dev', '--', '--port', String(port)],
    port,
    url: `http://127.0.0.1:${port}`,
  }
}

const waitForExit = (child: ChildProcess, timeoutMs: number) =>
  new Promise<boolean>((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit(true)
      return
    }
    const timer = setTimeout(() => resolveExit(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveExit(true)
    })
  })

const terminateProcessTree = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return

  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  } else {
    child.kill('SIGTERM')
  }

  if (await waitForExit(child, 3_000)) return

  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  } else {
    child.kill('SIGKILL')
  }
  await waitForExit(child, 1_000)
}

/** Start the target app's dev server and wait until it answers HTTP requests. */
export const startDevServer = async (
  options: StartDevServerOptions
): Promise<DevServerHandle> => {
  const cwd = resolve(options.cwd)
  const port = options.port ?? MONSTER_CONFIG.devServerPort
  const plan = options.command
    ? {
        command: options.command,
        args: options.args ?? [],
        port,
        url: `http://127.0.0.1:${port}`,
      }
    : await resolveDevServerPlan(cwd, port)

  if (await waitForServer(plan.url, 500)) {
    throw new Error(`Cannot start dev server: ${plan.url} is already in use`)
  }

  const logs = { stdout: '', stderr: '' }
  const child = spawn(plan.command, plan.args, {
    cwd,
    env: {
      ...process.env,
      ...options.env,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  child.stdout.on('data', (chunk: Buffer) => {
    logs.stdout = appendTail(logs.stdout, chunk.toString('utf8'))
  })
  child.stderr.on('data', (chunk: Buffer) => {
    logs.stderr = appendTail(logs.stderr, chunk.toString('utf8'))
  })

  let exited = false
  let exitCode: number | null = null
  let spawnError: Error | undefined
  child.once('exit', (code) => {
    exited = true
    exitCode = code
  })
  child.once('error', (error) => {
    exited = true
    spawnError = error
  })

  const stop = async () => terminateProcessTree(child)
  const ready = await waitForServer(
    plan.url,
    options.startupTimeoutMs ?? 30_000,
    () => exited
  )
  if (!ready || exited) {
    await stop()
    const detail =
      spawnError?.message ||
      logs.stderr.trim() ||
      logs.stdout.trim() ||
      'no dev-server output captured'
    const state = exited
      ? `exited with code ${exitCode ?? 'unknown'}`
      : 'did not become ready'
    throw new Error(`Dev server ${state} at ${plan.url}: ${detail}`)
  }

  return { plan, pid: child.pid, logs, stop }
}

const formatConsoleLocation = (location: {
  url?: string
  lineNumber?: number
  columnNumber?: number
}): string | undefined => {
  if (!location.url) return undefined
  const line = location.lineNumber === undefined ? '' : `:${location.lineNumber}`
  const column = location.columnNumber === undefined ? '' : `:${location.columnNumber}`
  return `${location.url}${line}${column}`
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** Inspect a running UI with Playwright and return a machine-readable audit bundle. */
export const inspectUI = async (
  baseUrl: string,
  options: InspectUIOptions = {}
): Promise<UIAuditBundle> => {
  const started = performance.now()
  const cwd = resolve(options.cwd ?? process.cwd())
  const outputDir = resolve(options.outputDir ?? join(cwd, '.monster', 'ui-audit'))
  const routes = [
    ...new Set((options.routes ?? MONSTER_CONFIG.uiCheckRoutes).map(normalizeRoute)),
  ]
  const navigationTimeoutMs = options.navigationTimeoutMs ?? 15_000
  const settleMs = options.settleMs ?? 500

  const screenshots: UIAuditScreenshot[] = []
  const consoleErrors: UIConsoleError[] = []
  const pageErrors: UIPageError[] = []
  const networkErrors: UINetworkError[] = []

  await mkdir(outputDir, { recursive: true })
  const executablePath = options.chromiumExecutablePath ?? systemChromiumExecutable()
  const browser = await chromium.launch({
    headless: options.headless ?? true,
    ...(executablePath ? { executablePath } : {}),
  })

  try {
    for (const viewport of UI_AUDIT_VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
      })

      try {
        for (const route of routes) {
          const page = await context.newPage()
          page.on('console', (message) => {
            if (message.type() !== 'error') return
            consoleErrors.push({
              route,
              viewport: viewport.name,
              text: message.text(),
              location: formatConsoleLocation(message.location()),
            })
          })
          page.on('pageerror', (error) => {
            pageErrors.push({
              route,
              viewport: viewport.name,
              message: error.message,
              stack: error.stack,
            })
          })
          page.on('requestfailed', (request) => {
            networkErrors.push({
              route,
              viewport: viewport.name,
              type: 'request-failed',
              url: request.url(),
              method: request.method(),
              resourceType: request.resourceType(),
              failure: request.failure()?.errorText,
            })
          })
          page.on('response', (response) => {
            if (response.status() < 400) return
            const request = response.request()
            networkErrors.push({
              route,
              viewport: viewport.name,
              type: 'http-error',
              url: response.url(),
              method: request.method(),
              resourceType: request.resourceType(),
              status: response.status(),
            })
          })

          try {
            await page.goto(new URL(route, baseUrl).toString(), {
              waitUntil: 'load',
              timeout: navigationTimeoutMs,
            })
            await page.waitForTimeout(settleMs)
          } catch (error) {
            pageErrors.push({
              route,
              viewport: viewport.name,
              message: `Navigation failed: ${errorMessage(error)}`,
            })
          }

          const path = join(outputDir, screenshotFileName(route, viewport.name))
          try {
            await page.screenshot({ path, fullPage: true })
            screenshots.push({
              route,
              viewport: viewport.name,
              width: viewport.width,
              height: viewport.height,
              path,
              fullPage: true,
            })
          } catch (error) {
            pageErrors.push({
              route,
              viewport: viewport.name,
              message: `Screenshot failed: ${errorMessage(error)}`,
            })
          } finally {
            await page.close()
          }
        }
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }

  return {
    passed:
      consoleErrors.length === 0 && pageErrors.length === 0 && networkErrors.length === 0,
    baseUrl,
    routes,
    outputDir,
    screenshots,
    consoleErrors,
    pageErrors,
    networkErrors,
    durationMs: Math.round(performance.now() - started),
  }
}

/** Start the app dev server when needed, inspect it, and always clean the server up. */
export const runRuntimeUIAudit = async (
  options: RuntimeUIOptions = {}
): Promise<UIAuditBundle> => {
  const cwd = resolve(options.cwd ?? process.cwd())
  if (options.baseUrl) {
    return inspectUI(options.baseUrl, options)
  }

  const server = await startDevServer({
    cwd,
    port: options.port,
    command: options.devServer?.command,
    args: options.devServer?.args,
    startupTimeoutMs: options.startupTimeoutMs,
    env: options.env,
  })

  try {
    const bundle = await inspectUI(server.plan.url, options)
    bundle.devServer = {
      command: server.plan.command,
      args: server.plan.args,
      port: server.plan.port,
      url: server.plan.url,
      stdoutTail: server.logs.stdout,
      stderrTail: server.logs.stderr,
    }
    return bundle
  } finally {
    await server.stop()
  }
}
