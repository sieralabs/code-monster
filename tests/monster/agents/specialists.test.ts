import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateObject } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  formatPackedContext,
  runSpecialists,
  runTypeScriptSpecialist,
  runUIVisionSpecialist,
  type UIAuditBundle,
} from '../../../src/monster/agents/specialists'
import type { Finding } from '../../../src/monster/agents/schema'

vi.mock('ai', () => ({
  generateObject: vi.fn(),
}))

const mockGenerateObject = vi.mocked(generateObject)

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  severity: 8,
  file: 'src/index.ts',
  line: 12,
  message: 'Unhandled promise rejection can crash the process',
  suggestion: 'Await the promise or attach an error handler',
  ...overrides,
})

const objectResult = (findings: Finding[]) => ({
  object: { findings },
})

describe('formatPackedContext', () => {
  it('passes string context through unchanged', () => {
    expect(formatPackedContext('packed diff')).toBe('packed diff')
  })

  it('serializes structured context into named sections', () => {
    const formatted = formatPackedContext({
      diff: '+const value = 1',
      lessons: ['lesson one'],
    })

    expect(formatted).toContain('## diff')
    expect(formatted).toContain('+const value = 1')
    expect(formatted).toContain('## lessons')
    expect(formatted).toContain('lesson one')
  })

  it('prefers the deterministic prompt produced by the Lane 2 context packer', () => {
    const formatted = formatPackedContext({
      diff: '+const value = 1',
      changedFiles: ['src/index.ts'],
      signatures: [],
      schemas: [],
      lessons: [],
      prompt: '# Packed context\n\n## Diff with 15 lines of context',
      truncated: false,
    })

    expect(formatted).toBe('# Packed context\n\n## Diff with 15 lines of context')
  })

  it('sanitizes audit bundles embedded in structured context', () => {
    const uiAudit: UIAuditBundle = {
      passed: false,
      baseUrl: 'http://localhost:3099',
      routes: ['/'],
      outputDir: '/tmp/audit',
      screenshots: [],
      consoleErrors: [
        {
          route: '/',
          viewport: 'desktop',
          text: '{"token":"embedded-json-secret\\"escaped-suffix"}',
        },
      ],
      pageErrors: [
        {
          route: '/',
          viewport: 'desktop',
          message: ['password="multiline-secret\\', 'still-secret"'].join('\n'),
        },
        {
          route: '/',
          viewport: 'desktop',
          message: 'password="unterminated-secret-hunter2',
        },
      ],
      networkErrors: [
        {
          route: '/',
          viewport: 'desktop',
          type: 'http-error',
          url: 'https://example.test/api?token=embedded-url-secret&ok=1',
          method: 'GET',
          resourceType: 'fetch',
          status: 500,
        },
      ],
      devServer: {
        command: 'npm',
        args: ['run', 'dev'],
        port: 3099,
        url: 'http://localhost:3099',
        stdoutTail: 'embedded raw stdout secret',
        stderrTail: 'embedded raw stderr secret',
      },
      durationMs: 25,
    }

    const formatted = formatPackedContext({
      diff: '+const value = 1',
      uiAudit,
      runtime: { uiAudit },
    })

    expect(formatted).not.toContain('embedded-json-secret')
    expect(formatted).not.toContain('escaped-suffix')
    expect(formatted).not.toContain('embedded-url-secret')
    expect(formatted).not.toContain('multiline-secret')
    expect(formatted).not.toContain('still-secret')
    expect(formatted).not.toContain('unterminated-secret-hunter2')
    expect(formatted).not.toContain('embedded raw stdout secret')
    expect(formatted).not.toContain('embedded raw stderr secret')
    expect(formatted).toContain('[redacted]')
    expect(formatted).toContain('[omitted]')
  })
})

describe('specialist agents', () => {
  beforeEach(() => {
    mockGenerateObject.mockReset()
  })

  it('returns structured findings from a specialist', async () => {
    const expected = finding()
    mockGenerateObject.mockResolvedValue(objectResult([expected]) as never)

    const result = await runTypeScriptSpecialist('packed context')

    expect(result).toEqual({ specialist: 'typescript', findings: [expected] })
    expect(mockGenerateObject).toHaveBeenCalledOnce()
    expect(mockGenerateObject.mock.calls[0][0].prompt).toContain('TypeScript Specialist')
    expect(mockGenerateObject.mock.calls[0][0].prompt).toContain('packed context')
  })

  it('runs Rust, TypeScript, and UI Vision specialists in parallel', async () => {
    const started: string[] = []
    let finish!: (value: ReturnType<typeof objectResult>) => void
    const pending = new Promise<ReturnType<typeof objectResult>>((resolve) => {
      finish = resolve
    })

    mockGenerateObject.mockImplementation((options) => {
      started.push(options.prompt ?? '')
      if (started.length === 3) finish(objectResult([]))
      return pending as never
    })

    const run = runSpecialists('packed context')
    expect(started).toHaveLength(3)
    const result = await run

    expect(started[0]).toContain('Rust Specialist')
    expect(started[1]).toContain('TypeScript Specialist')
    expect(started[2]).toContain('UI Vision Specialist')
    expect(result.rust.specialist).toBe('rust')
    expect(result.typescript.specialist).toBe('typescript')
    expect(result.uiVision.specialist).toBe('ui-vision')
  })

  it('aggregates findings from all three specialists', async () => {
    mockGenerateObject
      .mockResolvedValueOnce(
        objectResult([finding({ file: 'src/lib.rs', message: 'Rust bug' })]) as never
      )
      .mockResolvedValueOnce(
        objectResult([finding({ file: 'src/app.ts', message: 'TS bug' })]) as never
      )
      .mockResolvedValueOnce(
        objectResult([finding({ file: 'src/page.tsx', message: 'UI bug' })]) as never
      )

    const result = await runSpecialists('packed context')

    expect(result.findings.map((entry) => entry.file)).toEqual([
      'src/lib.rs',
      'src/app.ts',
      'src/page.tsx',
    ])
  })

  it('isolates a specialist failure instead of rejecting the whole run', async () => {
    mockGenerateObject
      .mockRejectedValueOnce(new Error('model unavailable') as never)
      .mockResolvedValueOnce(objectResult([finding()]) as never)
      .mockResolvedValueOnce(objectResult([]) as never)

    const result = await runSpecialists('packed context')

    expect(result.rust.findings).toEqual([])
    expect(result.rust.error).toBe('model unavailable')
    expect(result.typescript.findings).toHaveLength(1)
  })

  it('sends UIAuditBundle screenshots as vision input with audit evidence', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'monster-ui-'))
    const screenshotPath = join(directory, 'desktop.png')
    writeFileSync(screenshotPath, Buffer.from('png-image'))
    const uiAudit: UIAuditBundle = {
      passed: false,
      baseUrl: 'http://localhost:3099',
      routes: ['/'],
      outputDir: directory,
      screenshots: [
        {
          route: '/',
          viewport: 'desktop',
          width: 1440,
          height: 900,
          path: screenshotPath,
          fullPage: true,
        },
      ],
      consoleErrors: [
        {
          route: '/',
          viewport: 'desktop',
          text: 'ReferenceError: broken is not defined',
        },
      ],
      pageErrors: [],
      networkErrors: [],
      durationMs: 25,
    }
    mockGenerateObject.mockResolvedValue(objectResult([]) as never)

    await runUIVisionSpecialist({ prompt: 'packed context' }, { uiAudit })

    const request = mockGenerateObject.mock.calls[0][0]
    expect(request.prompt).toBeUndefined()
    const content = request.messages?.[0].content
    expect(content[0].type).toBe('text')
    expect(content[0].text).toContain('UI audit evidence')
    expect(content[0].text).toContain('ReferenceError: broken is not defined')
    expect(content[1].type).toBe('image')
    expect(content[1].mediaType).toBe('image/png')
  })

  it('preserves an explicit media type for path-based vision input', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'monster-ui-media-'))
    const screenshotPath = join(directory, 'screenshot.png')
    writeFileSync(screenshotPath, Buffer.from('jpeg-bytes'))
    mockGenerateObject.mockResolvedValue(objectResult([]) as never)

    await runUIVisionSpecialist('packed context', {
      uiImages: [{ path: screenshotPath, mediaType: 'image/jpeg' }],
    })

    const content = mockGenerateObject.mock.calls[0][0].messages?.[0].content
    expect(content[1].type).toBe('image')
    expect(content[1].mediaType).toBe('image/jpeg')
  })

  it('keeps distinct images that share a long prefix and length', async () => {
    const first = `${'A'.repeat(64)}X`
    const second = `${'A'.repeat(64)}Y`
    mockGenerateObject.mockResolvedValue(objectResult([]) as never)

    await runUIVisionSpecialist('packed context', {
      uiImages: [{ data: first }, { data: second }],
    })

    const content = mockGenerateObject.mock.calls[0][0].messages?.[0].content
    expect(content.filter((part) => part.type === 'image')).toHaveLength(2)
  })

  it('uses data before an unreadable path when both are provided', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'monster-ui-precedence-'))
    const screenshotPath = join(directory, 'desktop.png')
    writeFileSync(screenshotPath, Buffer.from('png-image'))
    chmodSync(screenshotPath, 0)
    mockGenerateObject.mockResolvedValue(objectResult([]) as never)

    const result = await runUIVisionSpecialist('packed context', {
      uiImages: [{ path: screenshotPath, data: 'image-data' }],
    })

    expect(result.error).toBeUndefined()
    expect(mockGenerateObject).toHaveBeenCalledOnce()
    const content = mockGenerateObject.mock.calls[0][0].messages?.[0].content
    expect(content.filter((part) => part.type === 'image')).toHaveLength(1)
  })

  it('omits server output tails and redacts sensitive audit evidence', async () => {
    const uiAudit: UIAuditBundle = {
      passed: false,
      baseUrl: 'http://localhost:3099',
      routes: ['/'],
      outputDir: '/tmp/audit',
      screenshots: [],
      consoleErrors: [
        {
          route: '/',
          viewport: 'desktop',
          text: 'Authorization: Bearer test-secret-token {"token":"json-secret-token"}',
        },
      ],
      pageErrors: [],
      networkErrors: [
        {
          route: '/',
          viewport: 'desktop',
          type: 'http-error',
          url: 'https://example.test/api?token=url-secret-token&ok=1',
          method: 'GET',
          resourceType: 'fetch',
          status: 500,
        },
      ],
      devServer: {
        command: 'npm',
        args: ['run', 'dev'],
        port: 3099,
        url: 'http://localhost:3099',
        stdoutTail: 'raw stdout secret',
        stderrTail: 'raw stderr secret',
      },
      durationMs: 25,
    }
    mockGenerateObject.mockResolvedValue(objectResult([]) as never)

    await runUIVisionSpecialist('packed context', { uiAudit })

    const prompt = mockGenerateObject.mock.calls[0][0].prompt
    expect(prompt).not.toContain('test-secret-token')
    expect(prompt).not.toContain('json-secret-token')
    expect(prompt).not.toContain('url-secret-token')
    expect(prompt).not.toContain('raw stdout secret')
    expect(prompt).not.toContain('raw stderr secret')
    expect(prompt).toContain('token=[redacted]')
    expect(prompt).toContain('[omitted]')
  })

  it('isolates image preparation failures in the UI specialist result', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'monster-ui-unreadable-'))
    const screenshotPath = join(directory, 'desktop.png')
    writeFileSync(screenshotPath, Buffer.from('png-image'))
    chmodSync(screenshotPath, 0)

    const result = await runUIVisionSpecialist('packed context', {
      uiImages: [{ path: screenshotPath }],
    })

    expect(result.specialist).toBe('ui-vision')
    expect(result.findings).toEqual([])
    expect(result.error).toBeTruthy()
    expect(mockGenerateObject).not.toHaveBeenCalled()
  })
})
