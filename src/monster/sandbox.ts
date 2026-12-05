import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { execa } from 'execa'

export interface CommandExecutionRequest {
  cwd: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  preferLocal?: boolean
}

export interface CommandExecutionResult {
  failed: boolean
  exitCode?: number | null
  stdout?: unknown
  stderr?: unknown
  shortMessage?: string
  message?: string
}

export type CommandRunner = (
  command: string,
  args: string[],
  request: CommandExecutionRequest
) => Promise<CommandExecutionResult>

const outputText = (value: unknown): string => (typeof value === 'string' ? value : '')

const SENSITIVE_ENV_PATTERN =
  /(key|token|secret|password|passwd|credential|authorization|auth|cookie|session)/i

export const safeChildEnvironment = (env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const allowed: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG ?? 'C.UTF-8',
    CI: process.env.CI,
  }
  for (const key of ['USER', 'LOGNAME', 'SHELL', 'CARGO_HOME', 'RUSTUP_HOME']) {
    if (process.env[key]) allowed[key] = process.env[key]
  }
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key)) allowed[key] = value
  }
  return allowed
}

export const directCommandRunner: CommandRunner = (command, args, request) =>
  execa(command, args, {
    cwd: request.cwd,
    env: safeChildEnvironment(request.env),
    timeout: request.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    preferLocal: request.preferLocal ?? false,
    extendEnv: false,
    reject: false,
  })

const sandboxEnvironment = (env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const allowed: NodeJS.ProcessEnv = {
    HOME: '/tmp',
    TMPDIR: '/tmp',
    PATH: '/tmp/node_modules/.bin:/mnt/bin:/media/bin:/run/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    CI: process.env.CI,
    npm_config_cache: '/tmp/.npm',
    CARGO_TERM_COLOR: 'never',
    RUSTUP_HOME: '/srv',
    CARGO_HOME: '/media',
    LD_LIBRARY_PATH: '/media/lib',
  }

  const protectedKeys = new Set([
    'PATH',
    'HOME',
    'TMPDIR',
    'RUSTUP_HOME',
    'CARGO_HOME',
    'LD_LIBRARY_PATH',
  ])
  for (const [key, value] of Object.entries(env ?? {})) {
    if (
      value !== undefined &&
      !protectedKeys.has(key) &&
      !SENSITIVE_ENV_PATTERN.test(key)
    ) {
      allowed[key] = value
    }
  }
  return allowed
}

let sandboxSupportProbe: boolean | undefined

export const sandboxSupported = (): boolean => {
  if (
    process.platform !== 'linux' ||
    !existsSync('/usr/bin/unshare') ||
    !existsSync('/usr/sbin/capsh')
  ) {
    return false
  }
  sandboxSupportProbe ??=
    spawnSync('/usr/bin/unshare', ['-Urm', '/usr/bin/true'], {
      stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin' },
    }).status === 0
  return sandboxSupportProbe
}

const validSandboxPath = (path: string): boolean =>
  !path.includes('\n') && !path.includes('\r')

const DEPENDENCY_LOCKFILES = new Set([
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
])

const overlayLockfileChanges = (directory: string): string[] => {
  const changes: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (DEPENDENCY_LOCKFILES.has(entry.name)) changes.push(path)
    }
  }
  if (existsSync(directory)) walk(directory)
  return changes
}

const overlayChangedPaths = (directory: string): string[] => {
  const changes: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else changes.push(path)
    }
  }
  if (existsSync(directory)) walk(directory)
  return changes
}

const trackedFiles = (workspace: string): Set<string> => {
  try {
    const stdout = execFileSync(
      'git',
      ['-C', workspace, '-c', 'core.quotePath=false', 'ls-files', '-z'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      }
    )
    return new Set(stdout.split('\0').filter(Boolean))
  } catch {
    return new Set()
  }
}

const trackedDirectoryPrefixes = (tracked: ReadonlySet<string>): Set<string> => {
  const prefixes = new Set<string>()
  for (const file of tracked) {
    const parts = file.split('/')
    for (let index = 1; index < parts.length; index++) {
      prefixes.add(parts.slice(0, index).join('/'))
    }
  }
  return prefixes
}

interface SandboxLaunchOptions {
  workspace: string
  dependencyWorkspace?: string
  command: string
  args: readonly string[]
  env?: NodeJS.ProcessEnv
  network?: boolean
}

type ExecaProcess = ReturnType<typeof execa>

/**
 * Spawn a process in a Linux user/mount namespace. The reviewed tree is a
 * copy-on-write overlay, dependency and toolchain directories are read-only binds,
 * credential-bearing host locations are hidden, and network access is removed unless
 * the caller explicitly needs loopback connectivity for a dev server.
 */
export const spawnSandboxedProcess = (
  options: SandboxLaunchOptions,
  execaOptions: Record<string, unknown> = {}
): ExecaProcess => {
  const source = options.workspace
  const dependencySource = join(options.dependencyWorkspace ?? source, 'node_modules')
  const nodeRoot = dirname(dirname(process.execPath))
  const home = process.env.HOME ?? ''
  const cargoHome = process.env.CARGO_HOME ?? join(home, '.cargo')
  const rustupHome = process.env.RUSTUP_HOME ?? join(home, '.rustup')
  const rustupToolchainBin = existsSync(join(rustupHome, 'toolchains'))
    ? readdirSync(join(rustupHome, 'toolchains'))
        .map((toolchain) => join(rustupHome, 'toolchains', toolchain, 'bin'))
        .find((directory) => existsSync(join(directory, 'cargo')))
    : undefined
  const paths = [source, dependencySource, nodeRoot, cargoHome, rustupHome]
  if (!paths.every(validSandboxPath)) {
    throw new Error('Sandbox paths cannot contain line breaks')
  }

  const overlayBase = mkdtempSync(join('/var/tmp', 'monster-overlay-'))
  const overlayUpper = join(overlayBase, 'upper')
  const overlayWork = join(overlayBase, 'work')
  const dependencyMirror = join(overlayBase, 'deps')
  const dependencyUpper = join(overlayBase, 'deps-upper')
  const dependencyWork = join(overlayBase, 'deps-work')
  mkdirSync(join(overlayUpper, 'node_modules'), { recursive: true, mode: 0o700 })
  mkdirSync(overlayWork, { recursive: true, mode: 0o700 })
  mkdirSync(dependencyMirror, { recursive: true, mode: 0o700 })
  mkdirSync(dependencyUpper, { recursive: true, mode: 0o700 })
  mkdirSync(dependencyWork, { recursive: true, mode: 0o700 })
  const sandboxRoot = join(overlayBase, 'root')
  mkdirSync(sandboxRoot, { recursive: true, mode: 0o700 })
  const trackedBeforeRun = trackedFiles(source)
  const trackedPrefixes = trackedDirectoryPrefixes(trackedBeforeRun)

  const script = `
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
mount --make-rprivate /
ROOT="$MONSTER_SANDBOX_ROOT"
mkdir -p "$ROOT/tmp" "$ROOT/mnt" "$ROOT/media" "$ROOT/srv" "$ROOT/run" "$ROOT/usr" "$ROOT/etc" "$ROOT/dev" "$ROOT/proc" "$ROOT/var/tmp" "$ROOT/opt"
ln -s usr/bin "$ROOT/bin"
ln -s usr/lib "$ROOT/lib"
ln -s usr/lib64 "$ROOT/lib64"
mount --bind /usr "$ROOT/usr"
mount -o remount,bind,ro "$ROOT/usr"
for file in /etc/resolv.conf /etc/nsswitch.conf /etc/hosts /etc/passwd /etc/group; do
  [ -f "$file" ] && cp "$file" "$ROOT/etc/" 2>/dev/null || true
done
if [ -d "$MONSTER_SANDBOX_DEPS" ]; then
  mount --bind "$MONSTER_SANDBOX_DEPS" "$MONSTER_SANDBOX_DEPMIRROR"
  mount -o remount,bind,ro "$MONSTER_SANDBOX_DEPMIRROR"
fi
mount --bind "$MONSTER_SANDBOX_SOURCE" "$ROOT/tmp"
mount -o remount,bind,ro "$ROOT/tmp"
mount -t overlay overlay -o lowerdir="$ROOT/tmp",upperdir="$MONSTER_SANDBOX_UPPER",workdir="$MONSTER_SANDBOX_WORK" "$ROOT/tmp"
mkdir -p "$ROOT/tmp/node_modules"
mount --bind "$MONSTER_SANDBOX_NODE" "$ROOT/mnt"
mount -o remount,bind,ro "$ROOT/mnt"
if [ "$MONSTER_SANDBOX_HAS_DEPS" = "1" ]; then
  mount -t overlay overlay -o lowerdir="$MONSTER_SANDBOX_DEPMIRROR",upperdir="$MONSTER_SANDBOX_DEPUPPER",workdir="$MONSTER_SANDBOX_DEPWORK" "$ROOT/tmp/node_modules"
fi
mount -t tmpfs tmpfs "$ROOT/media"
mkdir -p "$ROOT/media/bin" "$ROOT/media/lib" "$ROOT/media/libexec" "$ROOT/media/registry"
if [ -d "$MONSTER_SANDBOX_CARGO/bin" ]; then
  mount --bind "$MONSTER_SANDBOX_CARGO/bin" "$ROOT/media/bin"
  mount -o remount,bind,ro "$ROOT/media/bin"
elif [ -n "$MONSTER_SANDBOX_RUSTBIN" ] && [ -d "$MONSTER_SANDBOX_RUSTBIN" ]; then
  mount --bind "$MONSTER_SANDBOX_RUSTBIN" "$ROOT/media/bin"
  mount -o remount,bind,ro "$ROOT/media/bin"
  for component in lib libexec; do
    if [ -d "$MONSTER_SANDBOX_RUSTBIN/../$component" ]; then
      mount --bind "$MONSTER_SANDBOX_RUSTBIN/../$component" "$ROOT/media/$component"
      mount -o remount,bind,ro "$ROOT/media/$component"
    fi
  done
fi
if [ -d "$MONSTER_SANDBOX_CARGO/registry" ]; then
  mount --bind "$MONSTER_SANDBOX_CARGO/registry" "$ROOT/media/registry"
  mount -o remount,bind,ro "$ROOT/media/registry"
fi
if [ -d "$MONSTER_SANDBOX_RUSTUP" ]; then
  mount --bind "$MONSTER_SANDBOX_RUSTUP" "$ROOT/srv"
  mount -o remount,bind,ro "$ROOT/srv"
else
  mount -t tmpfs tmpfs "$ROOT/srv"
fi
mount -t tmpfs tmpfs "$ROOT/run"
if [ -d "$MONSTER_SANDBOX_BUN" ]; then
  mkdir -p "$ROOT/run/bin"
  if [ -d "$MONSTER_SANDBOX_BUN/bin" ]; then
    mount --bind "$MONSTER_SANDBOX_BUN/bin" "$ROOT/run/bin"
    mount -o remount,bind,ro "$ROOT/run/bin"
  fi
fi
for device in null zero random urandom full; do
  touch "$ROOT/dev/$device"
  mount --bind "/dev/$device" "$ROOT/dev/$device"
done
mount -t proc proc "$ROOT/proc"
mount -t tmpfs tmpfs "$ROOT/var/tmp"
mount -t tmpfs tmpfs "$ROOT/opt"
unset MONSTER_SANDBOX_ROOT MONSTER_SANDBOX_SOURCE MONSTER_SANDBOX_DEPS MONSTER_SANDBOX_DEPMIRROR MONSTER_SANDBOX_NODE MONSTER_SANDBOX_CARGO MONSTER_SANDBOX_RUSTUP MONSTER_SANDBOX_RUSTBIN MONSTER_SANDBOX_UPPER MONSTER_SANDBOX_WORK MONSTER_SANDBOX_HAS_DEPS MONSTER_SANDBOX_BUN MONSTER_SANDBOX_DEPUPPER MONSTER_SANDBOX_DEPWORK
exec chroot "$ROOT" /usr/sbin/capsh --drop=cap_sys_admin,cap_sys_chroot -- -c 'cd /tmp; PATH=/tmp/node_modules/.bin:/mnt/bin:/media/bin:/run/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH; exec "$@"' monster-sandbox "$@"
`

  const bunHome = join(home, '.bun')
  const sandboxCommand = options.command.startsWith(`${source}/`)
    ? `/tmp/${relative(source, options.command).replaceAll('\\', '/')}`
    : options.command.startsWith(`${nodeRoot}/`)
      ? `/mnt/${options.command.slice(nodeRoot.length + 1)}`
      : options.command.startsWith(`${cargoHome}/`)
        ? `/media/${options.command.slice(cargoHome.length + 1)}`
        : options.command.startsWith(`${bunHome}/`)
          ? `/run/${options.command.slice(bunHome.length + 1)}`
          : options.command

  const sandboxArgs = options.args.map((argument) =>
    argument.startsWith(`${source}/`)
      ? `/tmp/${relative(source, argument).replaceAll('\\', '/')}`
      : argument
  )

  const child = execa(
    '/usr/bin/unshare',
    [
      options.network === true ? '-Urmfp' : '-Urmfpn',
      '--kill-child',
      '/bin/sh',
      '-c',
      script,
      'monster-sandbox',
      sandboxCommand,
      ...sandboxArgs,
    ],
    {
      reject: false,
      extendEnv: false,
      maxBuffer: 32 * 1024 * 1024,
      ...execaOptions,
      env: {
        ...sandboxEnvironment(options.env),
        MONSTER_SANDBOX_ROOT: sandboxRoot,
        MONSTER_SANDBOX_SOURCE: source,
        MONSTER_SANDBOX_DEPS: dependencySource,
        MONSTER_SANDBOX_DEPMIRROR: dependencyMirror,
        MONSTER_SANDBOX_NODE: nodeRoot,
        MONSTER_SANDBOX_CARGO: cargoHome,
        MONSTER_SANDBOX_RUSTUP: rustupHome,
        MONSTER_SANDBOX_RUSTBIN: rustupToolchainBin ?? '',
        MONSTER_SANDBOX_UPPER: overlayUpper,
        MONSTER_SANDBOX_WORK: overlayWork,
        MONSTER_SANDBOX_HAS_DEPS: existsSync(dependencySource) ? '1' : '0',
        MONSTER_SANDBOX_BUN: bunHome,
        MONSTER_SANDBOX_DEPUPPER: dependencyUpper,
        MONSTER_SANDBOX_DEPWORK: dependencyWork,
      },
    }
  )
  const sandboxLockfileChanges: string[] = []
  const sandboxTrackedChanges: string[] = []
  const sandboxInspection: { error?: string } = {}
  ;(child as unknown as { sandboxLockfileChanges: string[] }).sandboxLockfileChanges =
    sandboxLockfileChanges
  ;(child as unknown as { sandboxTrackedChanges: string[] }).sandboxTrackedChanges =
    sandboxTrackedChanges
  ;(child as unknown as { sandboxInspection: { error?: string } }).sandboxInspection =
    sandboxInspection
  child
    .finally(async () => {
      try {
        sandboxLockfileChanges.push(
          ...overlayLockfileChanges(overlayUpper)
            .map((path) => relative(overlayUpper, path).replaceAll('\\', '/'))
            .filter((path) => trackedBeforeRun.has(path))
        )
        sandboxTrackedChanges.push(
          ...overlayChangedPaths(overlayUpper)
            .map((path) => relative(overlayUpper, path).replaceAll('\\', '/'))
            .filter((path) => trackedBeforeRun.has(path) || trackedPrefixes.has(path))
        )
      } catch (error) {
        sandboxInspection.error = error instanceof Error ? error.message : String(error)
      } finally {
        await execa('rm', ['-rf', overlayBase], { reject: false })
      }
    })
    .catch(() => {})
  return child
}

/**
 * Run verification commands in the sandbox; verification fails closed when Linux user namespaces are unavailable.
 */
export const createVerificationCommandRunner = (options: {
  workspace: string
  dependencyWorkspace?: string
}): CommandRunner => {
  if (!sandboxSupported()) {
    return async () => ({
      failed: true,
      exitCode: null,
      stdout: '',
      stderr: 'Sandboxed fixer verification requires Linux user namespaces',
    })
  }

  return async (command, args, request) => {
    const child = spawnSandboxedProcess(
      {
        workspace: options.workspace,
        dependencyWorkspace: options.dependencyWorkspace,
        command,
        args,
        env: request.env,
      },
      { timeout: request.timeoutMs }
    )
    const result = await child
    const lockfileChanges = (child as unknown as { sandboxLockfileChanges?: string[] })
      .sandboxLockfileChanges
    const trackedChanges = (child as unknown as { sandboxTrackedChanges?: string[] })
      .sandboxTrackedChanges
    const inspectionError = (
      child as unknown as { sandboxInspection?: { error?: string } }
    ).sandboxInspection?.error
    if (inspectionError !== undefined) {
      return {
        ...result,
        failed: true,
        exitCode: result.exitCode ?? 1,
        stderr: `${outputText(result.stderr)}
verification could not inspect overlay changes: ${inspectionError}`.trim(),
      }
    }
    if (trackedChanges?.length) {
      return {
        ...result,
        failed: true,
        exitCode: result.exitCode ?? 1,
        stderr: `${outputText(result.stderr)}
verification modified tracked files: ${trackedChanges.join(', ')}`.trim(),
      }
    }
    if (!lockfileChanges?.length) return result
    return {
      ...result,
      failed: true,
      exitCode: result.exitCode ?? 1,
      stderr: `${outputText(result.stderr)}
verification modified dependency lockfiles: ${lockfileChanges.length}`.trim(),
    }
  }
}
