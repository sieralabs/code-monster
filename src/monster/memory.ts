import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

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

const isNotFoundError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT'

export const memoryFilePath = (workspace: string, fileName = AI_LESSONS_FILE): string =>
  isAbsolute(fileName) ? fileName : join(workspace, fileName)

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
    return parseLessons(await readFile(memoryFilePath(workspace, fileName), 'utf8'))
  } catch (error) {
    if (isNotFoundError(error)) return []
    throw error
  }
}

export const formatLesson = (lesson: LessonInput, now = new Date()): string => {
  const text = lesson.text.trim().replace(/\s+/g, ' ')
  const date = lesson.date ?? now.toISOString().slice(0, 10)
  const tags = (lesson.tags ?? []).map((tag) => tag.trim()).filter(Boolean)
  const tagPrefix = tags.length > 0 ? `[${tags.join(', ')}] ` : ''
  return `- ${date}: ${tagPrefix}${text}`
}

/**
 * Appends a lesson to `.ai-lessons.md`, creating the file when needed. Exact
 * duplicate lessons (ignoring whitespace and case) are not appended twice.
 */
export const appendLesson = async (
  workspace: string,
  lesson: string | LessonInput,
  fileName = AI_LESSONS_FILE
): Promise<AppendLessonResult> => {
  const input = typeof lesson === 'string' ? { text: lesson } : lesson
  const text = input.text.trim().replace(/\s+/g, ' ')
  if (!text) {
    throw new Error('Cannot append an empty lesson')
  }

  const filePath = memoryFilePath(workspace, fileName)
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
    (entry) => normalizeLessonText(entry.text) === normalized
  )
  const now = new Date()
  const appendedLesson: LessonEntry = {
    text,
    date: input.date ?? now.toISOString().slice(0, 10),
    tags: (input.tags ?? []).map((tag) => tag.trim()).filter(Boolean),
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

  next += `${formatLesson({ ...input, text }, now)}\n`
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, next, 'utf8')

  return { appended: true, filePath, lesson: appendedLesson }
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
