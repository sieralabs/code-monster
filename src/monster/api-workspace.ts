import { execa } from 'execa'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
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
 * git state: absolute paths, `..` segments, control characters, and `.git`
 * internals.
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
  if (segments[0] === '.git') {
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
  const env = { ...process.env }
  delete env.GIT_INDEX_FILE
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  delete env.GIT_PREFIX
  return env
}

const git = (workspace: string, args: string[]) =>
  execa('git', ['-C', workspace, ...args], { env: gitEnv() })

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

/**
 * The gatekeeper runs `tsc --noEmit` against the workspace, which requires a
 * tsconfig.json (without one, tsc prints usage help and fails). Repos reviewed
 * by the CLI bring their own; API workspaces get this minimal default so the
 * gatekeeper can actually type-check the submitted TypeScript. A tsconfig
 * submitted by the client always wins.
 */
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

const ensureDefaultTsconfig = async (
  workspace: string,
  request: ReviewRequest
): Promise<void> => {
  if (existsSync(join(workspace, 'tsconfig.json'))) return
  const hasTypeScript = request.files
    ? request.files.some((file) => TYPESCRIPT_EXTENSIONS.test(file.path))
    : true
  if (!hasTypeScript) return
  await writeFile(join(workspace, 'tsconfig.json'), `${DEFAULT_TSCONFIG}\n`, 'utf8')
}

/**
 * Materialize an API review request into a throwaway git workspace whose
 * staged changes are exactly the submitted files (or the applied diff), which
 * is the input shape the existing review pipeline expects.
 */
export const materializeReviewWorkspace = async (
  request: ReviewRequest
): Promise<MaterializedWorkspace> => {
  const parent = await mkdtemp(join(tmpdir(), 'monster-api-'))
  let workspace: string | undefined
  try {
    workspace = await initWorkspace(parent)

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
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, file.content, 'utf8')
      }
    } else if (request.diff) {
      if (byteLength(request.diff) > MAX_DIFF_BYTES) {
        throw new RequestValidationError(`Diff exceeds ${MAX_DIFF_BYTES} bytes`)
      }
      const apply = await execa(
        'git',
        ['-C', workspace, 'apply', '--whitespace=nowarn', '-'],
        { env: gitEnv(), input: request.diff, reject: false }
      )
      if (apply.failed) {
        const detail = (apply.stderr || apply.stdout).trim().split('\n')[0]
        throw new RequestValidationError(
          `Diff could not be applied to an empty tree: ${detail ?? 'unknown error'}`
        )
      }
    } else {
      throw new RequestValidationError('Request must contain "files" or "diff"')
    }

    await ensureDefaultTsconfig(workspace, request)

    await git(workspace, ['add', '-A'])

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
