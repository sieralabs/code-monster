import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export const AI_LESSONS_FILE = '.ai-lessons.md'

export interface LessonEntry {
  text: string
  date?: string
  tags: string[]
  line?: number
}

export interface LessonInput {
  text: string
  date?: string
  tags?: string[]
}

export interface AppendLessonResult {
  appended: boolean
  filePath: string
  lesson: LessonEntry
}

const MEMORY_HEADER = '# AI Lessons\n'
const appendQueues = new Map<string, Promise<void>>()

const isNotFoundError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT'

export const memoryFilePath = (workspace: string, fileName = AI_LESSONS_FILE): string =>
  resolve(isAbsolute(fileName) ? fileName : join(workspace, fileName))

const normalizeLessonText = (text: string): string =>
  text.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Parses lessons from `.ai-lessons.md`. Lessons are markdown bullets; an optional
 * leading `YYYY-MM-DD:` date and `[tag]` prefixes are preserved as structured data.
 */
export const parseLessons = (markdown: string): LessonEntry[] => {
  const lessons: LessonEntry[] = []

  for (const [index, line] of markdown.split('\n').entries()) {
    const bullet = line.match(/^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)\s*$/)
    if (!bullet) continue

    let rest = bullet[1].trim()
    if (!rest || rest.startsWith('<!--')) continue

    let date: string | undefined
    const dateMatch = rest.match(/^(\d{4}-\d{2}-\d{2}):\s*(.+)$/)
    if (dateMatch) {
      date = dateMatch[1]
      rest = dateMatch[2].trim()
    }

    const tags: string[] = []
    for (;;) {
      const tagMatch = rest.match(/^\[([^\]]+)\]\s*(.*)$/)
      if (!tagMatch) break
      tags.push(
        ...tagMatch[1]
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean)
      )
      rest = tagMatch[2].trim()
    }

    if (/^\\+(?=\[)/.test(rest)) rest = rest.slice(1)
    if (!rest) continue
    lessons.push({ text: rest, date, tags, line: index + 1 })
  }

  return lessons
}

/**
 * Reads `.ai-lessons.md` from a workspace. A missing memory file is treated as
 * empty so reviews can always boot; other file-system errors are surfaced.
 */
export const readLessons = async (
  workspace: string,
  fileName = AI_LESSONS_FILE
): Promise<LessonEntry[]> => {
  try {
    const path = memoryFilePath(workspace, fileName)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      if (!(await handle.stat()).isFile()) return []
      return parseLessons(await handle.readFile('utf8'))
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (isNotFoundError(error) || (error as NodeJS.ErrnoException).code === 'ELOOP')
      return []
    throw error
  }
}

export const formatLesson = (lesson: LessonInput, now = new Date()): string => {
  const text = lesson.text.trim().replace(/\s+/g, ' ')
  const encodedText = /^\\*\[/.test(text) ? `\\${text}` : text
  const date = lesson.date ?? now.toISOString().slice(0, 10)
  const tags = (lesson.tags ?? []).map((tag) => tag.trim()).filter(Boolean)
  const tagPrefix = tags.length > 0 ? `[${tags.join(', ')}] ` : ''
  return `- ${date}: ${tagPrefix}${encodedText}`
}

const writeFileAtomic = async (filePath: string, contents: string): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true })
  const temporaryPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
  )

  try {
    let mode = 0o600
    try {
      mode = (await stat(filePath)).mode & 0o777
    } catch (error) {
      if (!isNotFoundError(error)) throw error
    }
    await writeFile(temporaryPath, contents, { encoding: 'utf8', mode: 0o600 })
    await chmod(temporaryPath, mode)
    await rename(temporaryPath, filePath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

const appendLessonNow = async (
  workspace: string,
  lesson: string | LessonInput,
  fileName: string
): Promise<AppendLessonResult> => {
  const input = typeof lesson === 'string' ? { text: lesson } : lesson
  const text = input.text.trim().replace(/\s+/g, ' ')
  if (!text) {
    throw new Error('Cannot append an empty lesson')
  }
  if (input.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new Error('Lesson date must use YYYY-MM-DD')
  }
  const tags = (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean)
  if (tags.some((tag) => tag.includes(',') || tag.includes('[') || tag.includes(']'))) {
    throw new Error('Lesson tags cannot contain commas or brackets')
  }

  const filePath = memoryFilePath(workspace, fileName)
  try {
    if ((await lstat(filePath)).isSymbolicLink()) {
      throw new Error('Cannot append lessons through a symlink')
    }
  } catch (error) {
    if (!isNotFoundError(error)) throw error
  }

  let markdown = ''
  try {
    markdown = await readFile(filePath, 'utf8')
  } catch (error) {
    if (!isNotFoundError(error)) throw error
    markdown = ''
  }

  const normalized = normalizeLessonText(text)
  const existing = parseLessons(markdown)
  const duplicate = existing.find(
    (entry) =>
      normalizeLessonText(entry.text) === normalized &&
      entry.tags.join('\0') === tags.join('\0')
  )
  const now = new Date()
  const appendedLesson: LessonEntry = {
    text,
    date: input.date ?? now.toISOString().slice(0, 10),
    tags,
  }

  if (duplicate) {
    return { appended: false, filePath, lesson: duplicate }
  }

  let next = markdown
  if (!next.trim()) {
    next = `${MEMORY_HEADER}\n`
  } else if (!next.endsWith('\n')) {
    next += '\n'
  }

  next += `${formatLesson({ ...input, text, tags }, now)}\n`
  await writeFileAtomic(filePath, next)

  return { appended: true, filePath, lesson: appendedLesson }
}

const enqueueAppend = <T>(filePath: string, operation: () => Promise<T>): Promise<T> => {
  const previous = appendQueues.get(filePath) ?? Promise.resolve()
  const result = previous.catch(() => {}).then(operation)
  const tail = result.then(
    () => undefined,
    () => undefined
  )
  appendQueues.set(filePath, tail)
  void tail.then(() => {
    if (appendQueues.get(filePath) === tail) appendQueues.delete(filePath)
  })
  return result
}

/**
 * Appends a lesson to `.ai-lessons.md`, creating the file when needed. Exact
 * duplicate lessons (ignoring whitespace and case) are not appended twice. Writes
 * are atomic and serialized per file within this process.
 */
export const appendLesson = async (
  workspace: string,
  lesson: string | LessonInput,
  fileName = AI_LESSONS_FILE
): Promise<AppendLessonResult> => {
  const filePath = memoryFilePath(workspace, fileName)
  return enqueueAppend(filePath, () => appendLessonNow(workspace, lesson, fileName))
}

export const appendLessons = async (
  workspace: string,
  lessons: Array<string | LessonInput>,
  fileName = AI_LESSONS_FILE
): Promise<AppendLessonResult[]> => {
  for (const lesson of lessons) {
    const text = typeof lesson === 'string' ? lesson : lesson.text
    if (!text.trim()) throw new Error('Cannot append an empty lesson')
  }

  const results: AppendLessonResult[] = []
  for (const lesson of lessons) {
    results.push(await appendLesson(workspace, lesson, fileName))
  }
  return results
}
