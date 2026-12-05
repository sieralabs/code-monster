import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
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
    reject: false,
  })

const sandboxEnvironment = (env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const allowed: NodeJS.ProcessEnv = {
    HOME: '/tmp',
    TMPDIR: '/tmp',
    PATH: '/tmp/node_modules/.bin:/tmp/.monster-runtime/node/bin:/tmp/.monster-runtime/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    CI: process.env.CI,
    npm_config_cache: '/tmp/.npm',
    CARGO_TERM_COLOR: 'never',
    RUSTUP_HOME: '/tmp/.monster-runtime/rustup',
    CARGO_HOME: '/tmp/.monster-runtime/cargo',
  }

  const protectedKeys = new Set(['PATH', 'HOME', 'TMPDIR', 'RUSTUP_HOME', 'CARGO_HOME'])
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

export const sandboxSupported = (): boolean =>
  process.platform === 'linux' && existsSync('/usr/bin/unshare')

const validSandboxPath = (path: string): boolean =>
  !path.includes('\n') && !path.includes('\r')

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
  const paths = [source, dependencySource, nodeRoot, cargoHome, rustupHome]
  if (!paths.every(validSandboxPath)) {
    throw new Error('Sandbox paths cannot contain line breaks')
  }

  const overlayBase = mkdtempSync(join('/var/tmp', 'monster-overlay-'))
  const overlayUpper = join(overlayBase, 'upper')
  const overlayWork = join(overlayBase, 'work')
  const dependencyMirror = join(overlayBase, 'deps')
  mkdirSync(overlayUpper, { recursive: true, mode: 0o700 })
  mkdirSync(overlayWork, { recursive: true, mode: 0o700 })
  mkdirSync(dependencyMirror, { recursive: true, mode: 0o700 })

  const script = `
set -eu
mount --make-rprivate /
if [ -d "$MONSTER_SANDBOX_DEPS" ]; then
  mount --bind "$MONSTER_SANDBOX_DEPS" "$MONSTER_SANDBOX_DEPMIRROR"
  mount -o remount,bind,ro "$MONSTER_SANDBOX_DEPMIRROR"
fi
mount --bind "$MONSTER_SANDBOX_SOURCE" /tmp
mount -o remount,bind,ro /tmp
mount -t overlay overlay -o lowerdir=/tmp,upperdir="$MONSTER_SANDBOX_UPPER",workdir="$MONSTER_SANDBOX_WORK" /tmp
mkdir -p /tmp/.monster-runtime/node /tmp/.monster-runtime/cargo /tmp/.monster-runtime/rustup /tmp/node_modules
mount --bind "$MONSTER_SANDBOX_NODE" /tmp/.monster-runtime/node
mount -o remount,bind,ro /tmp/.monster-runtime/node
if [ "$MONSTER_SANDBOX_HAS_DEPS" = "1" ]; then
  mount --bind "$MONSTER_SANDBOX_DEPMIRROR" /tmp/node_modules
  mount -o remount,bind,ro /tmp/node_modules
fi
if [ -d "$MONSTER_SANDBOX_CARGO" ]; then
  mount --bind "$MONSTER_SANDBOX_CARGO" /tmp/.monster-runtime/cargo
  mount -o remount,bind,ro /tmp/.monster-runtime/cargo
fi
if [ -d "$MONSTER_SANDBOX_RUSTUP" ]; then
  mount --bind "$MONSTER_SANDBOX_RUSTUP" /tmp/.monster-runtime/rustup
  mount -o remount,bind,ro /tmp/.monster-runtime/rustup
fi
mount -t tmpfs tmpfs /home
mount -t tmpfs tmpfs /var/tmp
mount -t tmpfs tmpfs /opt
mount -t tmpfs tmpfs /run
mount -t tmpfs tmpfs /mnt
mount -t tmpfs tmpfs /media
mount -t tmpfs tmpfs /srv
unset MONSTER_SANDBOX_SOURCE MONSTER_SANDBOX_DEPS MONSTER_SANDBOX_DEPMIRROR MONSTER_SANDBOX_NODE MONSTER_SANDBOX_CARGO MONSTER_SANDBOX_RUSTUP MONSTER_SANDBOX_UPPER MONSTER_SANDBOX_WORK MONSTER_SANDBOX_HAS_DEPS
cd /tmp
exec "$@"
`

  const sandboxCommand = options.command.startsWith(`${nodeRoot}/`)
    ? `/tmp/.monster-runtime/node/${options.command.slice(nodeRoot.length + 1)}`
    : options.command.startsWith(`${cargoHome}/`)
      ? `/tmp/.monster-runtime/cargo/${options.command.slice(cargoHome.length + 1)}`
      : options.command

  const sandboxArgs = options.args.map((argument) =>
    argument.startsWith(`${source}/`)
      ? `/tmp/${relative(source, argument).replaceAll('\\', '/')}`
      : argument
  )

  const child = execa(
    '/usr/bin/unshare',
    [
      options.network === true ? '-Urm' : '-Urmn',
      'sh',
      '-c',
      script,
      'monster-sandbox',
      sandboxCommand,
      ...sandboxArgs,
    ],
    {
      reject: false,
      maxBuffer: 32 * 1024 * 1024,
      ...execaOptions,
      env: {
        ...sandboxEnvironment(options.env),
        MONSTER_SANDBOX_SOURCE: source,
        MONSTER_SANDBOX_DEPS: dependencySource,
        MONSTER_SANDBOX_DEPMIRROR: dependencyMirror,
        MONSTER_SANDBOX_NODE: nodeRoot,
        MONSTER_SANDBOX_CARGO: cargoHome,
        MONSTER_SANDBOX_RUSTUP: rustupHome,
        MONSTER_SANDBOX_UPPER: overlayUpper,
        MONSTER_SANDBOX_WORK: overlayWork,
        MONSTER_SANDBOX_HAS_DEPS: existsSync(dependencySource) ? '1' : '0',
      },
    }
  )
  child
    .finally(async () => {
      await execa('rm', ['-rf', overlayBase], { reject: false })
    })
    .catch(() => {})
  return child
}

/**
 * Run verification commands in the sandbox. Set MONSTER_ALLOW_UNSAFE_FIXER=1 only
 * for platforms that cannot create Linux user namespaces.
 */
export const createVerificationCommandRunner = (options: {
  workspace: string
  dependencyWorkspace?: string
}): CommandRunner => {
  if (!sandboxSupported()) {
    if (process.env.MONSTER_ALLOW_UNSAFE_FIXER === '1') return directCommandRunner
    return async () => ({
      failed: true,
      exitCode: null,
      stdout: '',
      stderr:
        'Sandboxed fixer verification requires Linux user namespaces; set MONSTER_ALLOW_UNSAFE_FIXER=1 to bypass isolation',
    })
  }

  return async (command, args, request) =>
    spawnSandboxedProcess(
      {
        workspace: options.workspace,
        dependencyWorkspace: options.dependencyWorkspace,
        command,
        args,
        env: request.env,
      },
      { timeout: request.timeoutMs }
    )
}
