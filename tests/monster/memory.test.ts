import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AI_LESSONS_FILE,
  appendLesson,
  appendLessons,
  memoryFilePath,
  parseLessons,
  readLessons,
} from '../../src/monster/memory'

describe('monster memory', () => {
  let workspace = ''

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'monster-memory-'))
  })

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true })
  })

  it('returns an empty list when the memory file does not exist', async () => {
    await expect(readLessons(workspace)).resolves.toEqual([])
  })

  it('parses markdown bullets with dates and tags', () => {
    const lessons = parseLessons(
      [
        '# AI Lessons',
        '',
        '- 2026-01-02: [database] Always inspect migrations',
        '* Plain lesson text',
        '- [ ] Not checked tasks are still lessons',
      ].join('\n')
    )

    expect(lessons).toEqual([
      {
        text: 'Always inspect migrations',
        date: '2026-01-02',
        tags: ['database'],
        line: 3,
      },
      { text: 'Plain lesson text', date: undefined, tags: [], line: 4 },
      { text: 'Not checked tasks are still lessons', date: undefined, tags: [], line: 5 },
    ])
  })

  it('creates and appends to .ai-lessons.md', async () => {
    const result = await appendLesson(workspace, {
      text: 'Verify schema drift',
      date: '2026-01-02',
      tags: ['database'],
    })

    expect(result.appended).toBe(true)
    expect(result.filePath).toBe(join(workspace, AI_LESSONS_FILE))
    await expect(readFile(result.filePath, 'utf8')).resolves.toContain(
      '- 2026-01-02: [database] Verify schema drift'
    )
    await expect(readLessons(workspace)).resolves.toEqual([
      expect.objectContaining({
        text: 'Verify schema drift',
        date: '2026-01-02',
        tags: ['database'],
      }),
    ])
  })

  it('does not append duplicate lessons', async () => {
    await appendLesson(workspace, 'Keep diffs small', 'memory.md')
    const duplicate = await appendLesson(workspace, '  keep   diffs small  ', 'memory.md')

    expect(duplicate.appended).toBe(false)
    const lessons = await readLessons(workspace, 'memory.md')
    expect(lessons).toHaveLength(1)
  })

  it('appends multiple lessons in order', async () => {
    await appendLessons(workspace, ['first', { text: 'second', date: '2026-01-03' }])
    const markdown = await readFile(memoryFilePath(workspace), 'utf8')

    expect(markdown.indexOf('first')).toBeLessThan(markdown.indexOf('second'))
    expect(await readLessons(workspace)).toHaveLength(2)
  })

  it('rejects empty lessons', async () => {
    await expect(appendLesson(workspace, '   ')).rejects.toThrow('empty lesson')
  })

  it('preserves existing file content when appending', async () => {
    const filePath = memoryFilePath(workspace)
    await writeFile(filePath, '# Existing\n\n- old lesson')

    await appendLesson(workspace, { text: 'new lesson', date: '2026-01-04' })

    const markdown = await readFile(filePath, 'utf8')
    expect(markdown).toContain('- old lesson')
    expect(markdown).toContain('- 2026-01-04: new lesson')
  })

  it('round-trips lesson text that starts with a bracket', async () => {
    await appendLesson(workspace, { text: '[lint] is literal text', date: '2026-01-05' })

    const lessons = await readLessons(workspace)
    expect(lessons).toHaveLength(1)
    expect(lessons[0]).toMatchObject({ text: '[lint] is literal text', tags: [] })

    const duplicate = await appendLesson(workspace, '[lint] is literal text')
    expect(duplicate.appended).toBe(false)
    expect(await readLessons(workspace)).toHaveLength(1)
  })

  it('serializes concurrent appends', async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        appendLesson(workspace, `concurrent lesson ${index}`)
      )
    )

    expect(await readLessons(workspace)).toHaveLength(12)
  })
})
