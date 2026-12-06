import { createHash } from 'node:crypto'
import net from 'node:net'
import { accessSync, constants, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { execa, type ResultPromise } from 'execa'
import { chromium } from 'playwright'
import { MONSTER_CONFIG } from './config.js'
import {
  safeChildEnvironment,
  sandboxSupported,
  spawnSandboxedProcess,
} from './sandbox.js'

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
  /** Remove the runtime-created output directory; a caller-supplied directory is left untouched. */
  cleanup: () => Promise<void>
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
  /** Loopback URL exposed by the host proxy for browser navigation. */
  browserUrl: string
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
  const withoutIgnoredCharacters = trimmed.replace(/[\t\n\r]/g, '')
  return `/${withoutIgnoredCharacters.replace(/^[\\/]+/, '')}`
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
      const response = await fetch(url, {
        signal: AbortSignal.timeout(1_000),
        redirect: 'manual',
      })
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
      args: ['run', 'dev', '--port', String(port)],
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

const waitForSettlement = async (
  child: ResultPromise,
  timeoutMs: number
): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      child.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const processGroupExists = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const waitForProcessGroupExit = async (
  pid: number,
  timeoutMs: number
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processGroupExists(pid)) return true
    await sleep(100)
  }
  return !processGroupExists(pid)
}

const terminateProcessTree = async (child: ResultPromise): Promise<void> => {
  const pid = child.pid
  child.kill('SIGTERM')

  if (process.platform === 'win32' || pid === undefined) {
    if (!(await waitForSettlement(child, 3_000))) {
      child.kill('SIGKILL')
      await waitForSettlement(child, 1_000)
    }
    return
  }

  // Execa starts the launcher in its own process group when killDescendants is enabled.
  // A launcher exit is not proof that server workers in that group exited, so group
  // liveness is the shutdown condition on POSIX systems.
  if (await waitForProcessGroupExit(pid, 3_000)) {
    await waitForSettlement(child, 500)
    return
  }
  child.kill('SIGKILL')
  await waitForProcessGroupExit(pid, 1_000)
  await waitForSettlement(child, 500)
}

export const createLoopbackTcpProxy = async (
  socketPath: string
): Promise<{ port: number; close: () => Promise<void> }> => {
  const proxy = net.createServer((client) => {
    const upstream = net.createConnection(socketPath)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.pipe(upstream)
    upstream.pipe(client)
  })
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      proxy.once('error', rejectPromise)
      proxy.listen(0, '127.0.0.1', () => resolvePromise())
    })
  } catch (error) {
    proxy.close()
    throw error
  }
  const address = proxy.address()
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolvePromise) => proxy.close(() => resolvePromise()))
    throw new Error('Loopback TCP proxy did not expose a bound port')
  }
  let closed = false
  return {
    port: address.port,
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolvePromise) => proxy.close(() => resolvePromise()))
    },
  }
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
  if (!sandboxSupported()) {
    throw new Error('Sandboxed UI audit requires Linux user namespaces')
  }
  const serverEnv = {
    ...safeChildEnvironment(options.env),
    HOST: 'localhost',
    PORT: String(port),
  }
  const child = sandboxSupported()
    ? spawnSandboxedProcess(
        {
          workspace: cwd,
          dependencyWorkspace: cwd,
          command: plan.command,
          args: plan.args,
          env: serverEnv,
          networkProxy: { targetPort: port },
        },
        {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          buffer: false,
          killDescendants: true,
          reject: false,
        }
      )
    : execa(plan.command, plan.args, {
        cwd,
        env: serverEnv,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        buffer: false,
        preferLocal: true,
        extendEnv: false,
        killDescendants: true,
        reject: false,
      })

  const proxySocket = (child as unknown as { sandboxNetworkProxySocket?: string })
    .sandboxNetworkProxySocket
  let closeLoopbackProxy: (() => Promise<void>) | undefined
  let browserUrl = plan.url
  if (proxySocket) {
    try {
      const proxy = await createLoopbackTcpProxy(proxySocket)
      closeLoopbackProxy = proxy.close
      browserUrl = `http://127.0.0.1:${proxy.port}`
    } catch (error) {
      await terminateProcessTree(child)
      throw error
    }
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    logs.stdout = appendTail(logs.stdout, chunk.toString('utf8'))
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    logs.stderr = appendTail(logs.stderr, chunk.toString('utf8'))
  })

  let exited = false
  let exitCode: number | null = null
  let spawnErrorMessage: string | undefined
  void child.then(
    (result) => {
      exited = true
      exitCode = result.exitCode ?? null
      if (result.exitCode === undefined) {
        spawnErrorMessage = result.shortMessage || result.message
      }
    },
    (error: unknown) => {
      exited = true
      spawnErrorMessage = error instanceof Error ? error.message : String(error)
    }
  )

  const stop = async () => {
    try {
      await terminateProcessTree(child)
    } finally {
      if (closeLoopbackProxy) await closeLoopbackProxy()
    }
  }
  const ready = await waitForServer(
    browserUrl,
    options.startupTimeoutMs ?? 30_000,
    () => exited
  )
  if (!ready || exited) {
    await stop()
    const detail =
      spawnErrorMessage ||
      logs.stderr.trim() ||
      logs.stdout.trim() ||
      'no dev-server output captured'
    const state = exited
      ? `exited with code ${exitCode ?? 'unknown'}`
      : 'did not become ready'
    throw new Error(`Dev server ${state} at ${plan.url}: ${detail}`)
  }

  return { plan, browserUrl, pid: child.pid, logs, stop }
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

/**
 * Allow only HTTP(S) requests to the exact origin selected for this audit.
 *
 * This intentionally fails closed instead of resolving hostnames or trying to
 * maintain an exhaustive IP-range list: every foreign origin, including
 * loopback, private, link-local, metadata, and reserved destinations, is
 * blocked before Chromium can connect to it. The selected audit origin is
 * explicitly allowed because it is the host-proxy entry point for the app.
 */
export const isAllowedAuditRequest = (
  requestUrl: string,
  selectedOrigin: string
): boolean => {
  try {
    const request = new URL(requestUrl)
    const origin = new URL(selectedOrigin)
    if (!['http:', 'https:'].includes(request.protocol)) return false
    if (!['http:', 'https:'].includes(origin.protocol)) return false
    return request.origin === origin.origin
  } catch {
    return false
  }
}

const createDefaultOutputDir = (): Promise<string> =>
  mkdtemp(join(tmpdir(), 'monster-ui-audit-'))

/** Inspect a running UI with Playwright and return a machine-readable audit bundle. */
export const inspectUI = async (
  baseUrl: string,
  options: InspectUIOptions = {}
): Promise<UIAuditBundle> => {
  const started = performance.now()
  const ownsOutputDir = !options.outputDir
  const outputDir = options.outputDir
    ? resolve(options.outputDir)
    : await createDefaultOutputDir()
  let cleanedUp = false
  const cleanup = async () => {
    if (!ownsOutputDir || cleanedUp) return
    cleanedUp = true
    await rm(outputDir, { recursive: true, force: true })
  }
  const routes = [
    ...new Set((options.routes ?? MONSTER_CONFIG.uiCheckRoutes).map(normalizeRoute)),
  ]
  const navigationTimeoutMs = options.navigationTimeoutMs ?? 15_000
  const settleMs = options.settleMs ?? 500
  const selectedOrigin = new URL(baseUrl).origin

  const screenshots: UIAuditScreenshot[] = []
  const consoleErrors: UIConsoleError[] = []
  const pageErrors: UIPageError[] = []
  const networkErrors: UINetworkError[] = []

  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined

  try {
    await mkdir(outputDir, { recursive: true })
    const executablePath = options.chromiumExecutablePath ?? systemChromiumExecutable()
    browser = await chromium.launch({
      headless: options.headless ?? true,
      ...(executablePath ? { executablePath } : {}),
    })
    for (const viewport of UI_AUDIT_VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
      })

      try {
        for (const route of routes) {
          const page = await context.newPage()
          const blockedRequests = new Set<unknown>()
          await page.route('**/*', async (interceptedRoute) => {
            const request = interceptedRoute.request()
            if (isAllowedAuditRequest(request.url(), selectedOrigin)) {
              await interceptedRoute.continue()
              return
            }
            blockedRequests.add(request)
            const url = request.url()
            const message = `Blocked network request to non-audit origin: ${url}`
            networkErrors.push({
              route,
              viewport: viewport.name,
              type: 'request-failed',
              url,
              method: request.method(),
              resourceType: request.resourceType(),
              failure: 'blocked by audit network policy',
            })
            pageErrors.push({
              route,
              viewport: viewport.name,
              message,
            })
            await interceptedRoute.abort('blockedbyclient')
          })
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
            if (blockedRequests.has(request)) return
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

          const finalUrl = page.url()
          let foreignOrigin = true
          try {
            foreignOrigin = new URL(finalUrl).origin !== selectedOrigin
          } catch {
            foreignOrigin = true
          }
          if (foreignOrigin) {
            pageErrors.push({
              route,
              viewport: viewport.name,
              message: `Navigation ended at unexpected origin: ${finalUrl}`,
            })
            await page.close()
            continue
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
  } catch (error) {
    await cleanup()
    throw error
  } finally {
    if (browser) await browser.close()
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
    cleanup,
  }
}

/**
 * Start the app dev server when needed, inspect it, and always clean the server up.
 *
 * Security note: the dev script is repository-controlled code execution. Callers reviewing
 * untrusted checkouts must establish the outer sandbox and credential boundary; this
 * helper intentionally does not pretend to provide that isolation itself.
 */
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
    const bundle = await inspectUI(server.browserUrl, options)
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
