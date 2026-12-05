import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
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

const SENSITIVE_ENV_PATTERN =
  /(key|token|secret|password|passwd|credential|authorization|auth|cookie|session)/i

const sandboxEnvironment = (env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const allowed: NodeJS.ProcessEnv = {
    HOME: '/tmp',
    TMPDIR: '/tmp',
    PATH: '/run/node_modules/.bin:/run/.monster-runtime/node/bin:/run/.monster-runtime/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    CI: process.env.CI,
    npm_config_cache: '/tmp/.npm',
    CARGO_TERM_COLOR: 'never',
    RUSTUP_HOME: '/run/.monster-runtime/rustup',
    CARGO_HOME: '/run/.monster-runtime/cargo',
  }

  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key)) allowed[key] = value
  }
  return allowed
}

const shellQuotePathForTest = (path: string): boolean =>
  !path.includes('\n') && !path.includes('\r')

/**
 * Run verification commands in a Linux user/mount/network namespace. The reviewed
 * tree is writable, while dependency and toolchain directories are read-only binds;
 * home and host temp directories are hidden and outbound network access is removed.
 */
export const createVerificationCommandRunner = (options: {
  workspace: string
  dependencyWorkspace?: string
}): CommandRunner => {
  if (process.platform !== 'linux' || !existsSync('/usr/bin/unshare')) {
    if (process.env.MONSTER_ALLOW_UNSAFE_FIXER === '1') return directCommandRunner
    return async () => ({
      failed: true,
      exitCode: null,
      stdout: '',
      stderr:
        'Sandboxed fixer verification requires Linux user namespaces; set MONSTER_ALLOW_UNSAFE_FIXER=1 to bypass isolation',
    })
  }

  const source = options.workspace
  const dependencySource = join(options.dependencyWorkspace ?? source, 'node_modules')
  const nodeRoot = dirname(dirname(process.execPath))
  const home = process.env.HOME ?? ''
  const cargoHome = process.env.CARGO_HOME ?? join(home, '.cargo')
  const rustupHome = process.env.RUSTUP_HOME ?? join(home, '.rustup')
  const paths = [source, dependencySource, nodeRoot, cargoHome, rustupHome]
  if (!paths.every(shellQuotePathForTest)) {
    return async () => ({
      failed: true,
      exitCode: null,
      stdout: '',
      stderr: 'Sandbox paths cannot contain line breaks',
    })
  }

  return async (command, args, request) => {
    const script = `
set -eu
mount --make-rprivate /
mount --bind "$MONSTER_SANDBOX_SOURCE" /run
mkdir -p /run/.monster-runtime/node /run/.monster-runtime/cargo /run/.monster-runtime/rustup /run/node_modules
mount --bind "$MONSTER_SANDBOX_NODE" /run/.monster-runtime/node
mount -o remount,bind,ro /run/.monster-runtime/node
if [ -d "$MONSTER_SANDBOX_DEPS" ]; then
  mount --bind "$MONSTER_SANDBOX_DEPS" /run/node_modules
  mount -o remount,bind,ro /run/node_modules
fi
if [ -d "$MONSTER_SANDBOX_CARGO" ]; then
  mount --bind "$MONSTER_SANDBOX_CARGO" /run/.monster-runtime/cargo
  mount -o remount,bind,ro /run/.monster-runtime/cargo
fi
if [ -d "$MONSTER_SANDBOX_RUSTUP" ]; then
  mount --bind "$MONSTER_SANDBOX_RUSTUP" /run/.monster-runtime/rustup
  mount -o remount,bind,ro /run/.monster-runtime/rustup
fi
mount -t tmpfs tmpfs /tmp
mount -t tmpfs tmpfs /home
unset MONSTER_SANDBOX_SOURCE MONSTER_SANDBOX_DEPS MONSTER_SANDBOX_NODE MONSTER_SANDBOX_CARGO MONSTER_SANDBOX_RUSTUP
cd /run
exec "$@"
`

    return execa(
      '/usr/bin/unshare',
      ['-Urmn', 'sh', '-c', script, 'monster-sandbox', command, ...args],
      {
        timeout: request.timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        reject: false,
        env: {
          ...sandboxEnvironment(request.env),
          MONSTER_SANDBOX_SOURCE: source,
          MONSTER_SANDBOX_DEPS: dependencySource,
          MONSTER_SANDBOX_NODE: nodeRoot,
          MONSTER_SANDBOX_CARGO: cargoHome,
          MONSTER_SANDBOX_RUSTUP: rustupHome,
        },
      }
    )
  }
}
