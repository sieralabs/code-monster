import { execa } from 'execa'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'

export const MAX_FILES = 200
export const MAX_FILE_PATH_LENGTH = 512
export const MAX_TOTAL_CONTENT_BYTES = 2 * 1024 * 1024
export const MAX_DIFF_BYTES = 2 * 1024 * 1024

export const ReviewFileSchema = z.object({
  path: z.string().min(1).max(MAX_FILE_PATH_LENGTH),
  content: z.string(),
})

export const ReviewRequestSchema = z
  .strictObject({
    files: z.array(ReviewFileSchema).min(1).max(MAX_FILES).optional(),
    diff: z.string().min(1).optional(),
  })
  .refine((data) => (data.files ? 1 : 0) + (data.diff ? 1 : 0) === 1, {
    message: 'Provide either "files" or "diff", exactly one of the two',
  })

export type ReviewFile = z.infer<typeof ReviewFileSchema>
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>

export interface MaterializedWorkspace {
  workspace: string
  cleanup: () => Promise<void>
}

export class RequestValidationError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'RequestValidationError'
    this.status = status
  }
}

/**
 * Reject paths that could escape the throwaway review workspace or corrupt its
 * git state: absolute paths, `..`/`.` segments, control characters, and `.git`
 * internals at any depth.
 */
export const validateFilePath = (rawPath: string): string => {
  if (rawPath.length === 0) throw new RequestValidationError('File path is empty')
  if (rawPath.length > MAX_FILE_PATH_LENGTH) {
    throw new RequestValidationError(`File path is too long: ${rawPath.slice(0, 40)}…`)
  }
  for (const char of rawPath) {
    const code = char.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) {
      throw new RequestValidationError(
        `File path contains control characters: ${JSON.stringify(rawPath)}`
      )
    }
  }
  if (isAbsolute(rawPath) || /^[a-zA-Z]:/.test(rawPath)) {
    throw new RequestValidationError(`File path must be relative: ${rawPath}`)
  }
  const segments = rawPath.split('/')
  if (segments.some((segment) => segment === '..')) {
    throw new RequestValidationError(`File path must not contain '..': ${rawPath}`)
  }
  if (segments.some((segment) => segment === '.')) {
    throw new RequestValidationError(`File path must not contain '.': ${rawPath}`)
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    throw new RequestValidationError(`File path must not be inside .git: ${rawPath}`)
  }
  if (segments.includes('')) {
    throw new RequestValidationError(
      `File path must not contain empty segments: ${rawPath}`
    )
  }
  return segments.join('/')
}

export const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8')

const gitEnv = (): NodeJS.ProcessEnv => {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

const git = (workspace: string, args: string[]) =>
  execa('git', ['-c', 'core.fsmonitor=false', '-C', workspace, ...args], {
    env: gitEnv(),
  })

const initWorkspace = async (parent: string): Promise<string> => {
  const workspace = join(parent, 'repo')
  await mkdir(workspace, { recursive: true })
  await git(workspace, ['init', '-b', 'main']).catch(async () => {
    await git(workspace, ['init'])
  })
  await git(workspace, ['config', 'user.name', 'review'])
  await git(workspace, ['config', 'user.email', 'review@localhost'])
  return workspace
}

const totalBytes = (files: readonly ReviewFile[]): number =>
  files.reduce((sum, file) => sum + byteLength(file.content), 0)

const TYPESCRIPT_EXTENSIONS = /\.(?:m|c)?tsx?$/i

export const DEFAULT_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      noEmit: true,
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'bundler',
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
    },
  },
  null,
  2
)

const assertSafeTarget = async (workspace: string, target: string): Promise<void> => {
  const relativePath = relative(workspace, target)
  const parts = relativePath.split(sep).filter(Boolean)
  let current = workspace
  for (const part of parts) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) {
        throw new RequestValidationError(`File path traverses a symlink: ${relativePath}`)
      }
      if (current !== target && !stat.isDirectory()) {
        throw new RequestValidationError(
          `File path traverses a non-directory: ${relativePath}`
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (current !== target) await mkdir(current)
    }
  }
}

const walkWorkspaceFiles = async (workspace: string): Promise<string[]> => {
  const paths: string[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (directory === workspace && entry.name === '.git') continue
      const absolutePath = join(directory, entry.name)
      const stat = await lstat(absolutePath)
      if (stat.isSymbolicLink()) {
        throw new RequestValidationError(
          `Diff must not create symlinks: ${relative(workspace, absolutePath)}`
        )
      }
      if (stat.isDirectory()) await visit(absolutePath)
      else paths.push(relative(workspace, absolutePath).split(sep).join('/'))
    }
  }
  await visit(workspace)
  return paths
}

const parseDiffHeaderPath = (raw: string, gitPatch: boolean): string | undefined => {
  const path = raw.split('\t', 1)[0].trim()
  if (path === '/dev/null') return undefined
  if (!gitPatch) return validateFilePath(path)
  if (!path.startsWith('a/') && !path.startsWith('b/')) {
    throw new RequestValidationError(`Git diff path must use an a/ or b/ prefix: ${path}`)
  }
  return validateFilePath(path.slice(2))
}

const diffPaths = (diff: string): { paths: string[]; gitPatch: boolean } => {
  const paths: string[] = []
  const gitHeaders: Array<[string, string]> = []
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git (a\/.*?) (b\/.*)$/.exec(line)
      if (!match) throw new RequestValidationError(`Malformed git diff header: ${line}`)
      gitHeaders.push([match[1], match[2]])
      continue
    }
    if (!line.startsWith('+++ ') && !line.startsWith('--- ')) continue
    const path = parseDiffHeaderPath(line.slice(4), gitHeaders.length > 0)
    if (path) paths.push(path)
  }
  for (const [from, to] of gitHeaders) {
    const fromPath = parseDiffHeaderPath(from, true)
    const toPath = parseDiffHeaderPath(to, true)
    if (fromPath) paths.push(fromPath)
    if (toPath) paths.push(toPath)
  }
  return { paths, gitPatch: gitHeaders.length > 0 }
}

const rejectDiffSymlinkEntries = (diff: string): void => {
  if (/(?:new file mode|new mode) 120000\b/.test(diff)) {
    throw new RequestValidationError('Diff must not create symlinks')
  }
}

const ensureDefaultTsconfig = async (
  workspace: string,
  request: ReviewRequest,
  changedPaths?: readonly string[]
): Promise<void> => {
  if (existsSync(join(workspace, 'tsconfig.json'))) return
  const paths = request.files
    ? request.files.map((file) => file.path)
    : (changedPaths ?? [])
  if (!paths.some((path) => TYPESCRIPT_EXTENSIONS.test(path))) return
  const target = join(workspace, 'tsconfig.json')
  await assertSafeTarget(workspace, target)
  await writeFile(target, `${DEFAULT_TSCONFIG}\n`, 'utf8')
}

export const materializeReviewWorkspace = async (
  request: ReviewRequest
): Promise<MaterializedWorkspace> => {
  const parent = await mkdtemp(join(tmpdir(), 'monster-api-'))
  let workspace: string | undefined
  try {
    workspace = await initWorkspace(parent)
    let changedPaths: string[] | undefined

    if (request.files) {
      if (request.diff) {
        throw new RequestValidationError('Provide either "files" or "diff", not both')
      }
      const bytes = totalBytes(request.files)
      if (bytes > MAX_TOTAL_CONTENT_BYTES) {
        throw new RequestValidationError(
          `Total file content exceeds ${MAX_TOTAL_CONTENT_BYTES} bytes`
        )
      }
      for (const file of request.files) {
        const safePath = validateFilePath(file.path)
        const target = resolve(workspace, safePath)
        if (target !== workspace && !target.startsWith(`${workspace}${sep}`)) {
          throw new RequestValidationError(
            `File path escapes the workspace: ${file.path}`
          )
        }
        await assertSafeTarget(workspace, target)
        await writeFile(target, file.content, 'utf8')
      }
    } else if (request.diff) {
      if (byteLength(request.diff) > MAX_DIFF_BYTES) {
        throw new RequestValidationError(`Diff exceeds ${MAX_DIFF_BYTES} bytes`)
      }
      rejectDiffSymlinkEntries(request.diff)
      const parsedDiff = diffPaths(request.diff)
      const apply = await execa(
        'git',
        [
          '-c',
          'core.fsmonitor=false',
          '-C',
          workspace,
          'apply',
          ...(parsedDiff.gitPatch ? ['-p1'] : ['-p0']),
          '--whitespace=nowarn',
          '-',
        ],
        { env: gitEnv(), input: request.diff, reject: false }
      )
      if (apply.failed) {
        const detail = (apply.stderr || apply.stdout).trim().split('\n')[0]
        throw new RequestValidationError(
          `Diff could not be applied to an empty tree: ${detail ?? 'unknown error'}`
        )
      }
      changedPaths = await walkWorkspaceFiles(workspace)
    } else {
      throw new RequestValidationError('Request must contain "files" or "diff"')
    }

    await ensureDefaultTsconfig(workspace, request, changedPaths)
    await git(workspace, ['add', '--all', '--force'])

    return {
      workspace,
      cleanup: async () => {
        await rm(parent, { recursive: true, force: true }).catch(() => {})
      },
    }
  } catch (error) {
    await rm(parent, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
