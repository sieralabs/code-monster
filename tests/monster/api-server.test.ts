import type { AddressInfo } from 'node:net'
import { createConnection } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createApiServer,
  isValidBearer,
  toReviewResponse,
} from '../../src/monster/api-server'
import type { PipelineResult } from '../../src/monster/pipeline'
import type { GatekeeperResult } from '../../src/monster/gatekeeper'

const API_KEY = 'test-api-key-0123456789abcdef'

const post = async (
  baseUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> => {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: payload,
  })
  const text = await response.text()
  const parsed = text ? JSON.parse(text) : null
  return { status: response.status, body: parsed }
}

const gatekeeper = (passed: boolean): GatekeeperResult => ({
  passed,
  shouldInvokeLLM: passed,
  languages: [],
  checks: [],
  skippedChecks: [],
  blockingReasons: passed ? [] : ['tsc failed'],
  failureSummary: passed ? [] : ['tsc failed: error TS1'],
  durationMs: 1,
})

const pipelineResult = (overrides: Partial<PipelineResult> = {}): PipelineResult =>
  ({
    status: 'completed',
    workspace: '/tmp/x',
    gatekeeper: gatekeeper(true),
    findings: [],
    reportable: [
      {
        severity: 8,
        file: 'src/app.ts',
        line: 12,
        message: 'Division by zero',
        suggestion: 'Guard against zero before dividing',
      },
    ],
    critical: [],
    ...overrides,
  }) as PipelineResult

describe('isValidBearer', () => {
  it('accepts the exact key and rejects anything else', () => {
    expect(isValidBearer(`Bearer ${API_KEY}`, API_KEY)).toBe(true)
    expect(isValidBearer(`bearer ${API_KEY}`, API_KEY)).toBe(true)
    expect(isValidBearer('Bearer wrong-key', API_KEY)).toBe(false)
    expect(isValidBearer(API_KEY, API_KEY)).toBe(false)
    expect(isValidBearer(undefined, API_KEY)).toBe(false)
    expect(isValidBearer('Bearer ', API_KEY)).toBe(false)
  })
})

describe('toReviewResponse', () => {
  it('maps reportable findings and keeps severity as-is', () => {
    const response = toReviewResponse(pipelineResult(), 0)
    expect(response.findings).toEqual([
      {
        path: 'src/app.ts',
        line: 12,
        severity: 8,
        message: 'Division by zero',
        suggestion: 'Guard against zero before dividing',
      },
    ])
    expect(response.status).toBe('completed')
  })

  it('exposes gatekeeper failures when blocked', () => {
    const blocked = pipelineResult({
      status: 'gatekeeper-blocked',
      gatekeeper: gatekeeper(false),
      reportable: [],
    })
    const response = toReviewResponse(blocked, 0)
    expect(response.status).toBe('gatekeeper-blocked')
    expect(response.findings).toEqual([])
    expect(response.gatekeeper).toEqual({
      passed: false,
      failureSummary: ['tsc failed: error TS1'],
    })
  })

  it('lists failed specialists without leaking error details', () => {
    const incomplete = pipelineResult({
      status: 'incomplete',
      specialists: {
        rust: { specialist: 'rust', findings: [], error: 'boom' },
        typescript: { specialist: 'typescript', findings: [] },
        uiVision: { specialist: 'ui-vision', findings: [], error: 'boom' },
        findings: [],
      } as PipelineResult['specialists'],
    })
    const response = toReviewResponse(incomplete, 0)
    expect(response.status).toBe('incomplete')
    expect(response.specialistErrors).toEqual(['rust', 'ui-vision'])
  })
})

describe('createApiServer', () => {
  let baseUrl: string
  let reviews: unknown[]
  const cleanups: Array<() => Promise<void>> = []

  const startServer = async (
    options: Partial<Parameters<typeof createApiServer>[0]> = {}
  ): Promise<string> => {
    const instance = createApiServer({
      apiKey: API_KEY,
      logger: () => {},
      runReview: async (request) => {
        reviews.push(request)
        return toReviewResponse(pipelineResult(), 0)
      },
      ...options,
    })
    await new Promise<void>((resolveListen) => {
      instance.listen(0, '127.0.0.1', resolveListen)
    })
    const { port } = instance.address() as AddressInfo
    cleanups.push(() => new Promise<void>((resolveClose) => instance.close(resolveClose)))
    return `http://127.0.0.1:${port}`
  }

  beforeAll(async () => {
    reviews = []
    baseUrl = await startServer()
  })

  afterAll(async () => {
    await Promise.all(cleanups.map((close) => close()))
  })

  it('serves /healthz without auth', async () => {
    const response = await fetch(`${baseUrl}/healthz`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  it('rejects POST /review without a key with 401', async () => {
    const { status, body } = await post(baseUrl, '/review', {
      files: [{ path: 'a.ts', content: 'x' }],
    })
    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
  })

  it('rejects a wrong key with 401', async () => {
    const { status } = await post(
      baseUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }] },
      { authorization: `Bearer ${'wrong'}` }
    )
    expect(status).toBe(401)
  })

  it('rejects a malformed bearer header with 401', async () => {
    const { status } = await post(
      baseUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }] },
      { authorization: 'Basic not-a-bearer-token' }
    )
    expect(status).toBe(401)
  })

  it('returns findings for a valid request', async () => {
    const { status, body } = await post(
      baseUrl,
      '/review',
      { files: [{ path: 'src/a.ts', content: 'export const a = 1\n' }] },
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(status).toBe(200)
    expect(body.findings[0]).toMatchObject({
      path: 'src/app.ts',
      severity: 8,
      line: 12,
    })
    expect(reviews.at(-1)).toEqual({
      files: [{ path: 'src/a.ts', content: 'export const a = 1\n' }],
    })
  })

  it('returns 400 for invalid JSON', async () => {
    const { status, body } = await post(baseUrl, '/review', '{not json', {
      authorization: `Bearer ${API_KEY}`,
    })
    expect(status).toBe(400)
    expect(body.error).toContain('JSON')
  })

  it('returns 400 for requests without files or diff', async () => {
    const { status } = await post(
      baseUrl,
      '/review',
      {},
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(status).toBe(400)
  })

  it('returns 400 for unknown fields', async () => {
    const unknownField = await post(
      baseUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }], extra: true },
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(unknownField.status).toBe(400)
  })

  it('returns 404 for unknown paths and 405 for wrong methods', async () => {
    const unknown = await fetch(`${baseUrl}/nope`)
    expect(unknown.status).toBe(404)

    const wrongMethod = await fetch(`${baseUrl}/review`, { method: 'GET' })
    expect(wrongMethod.status).toBe(405)
  })

  it('returns 413 when the body exceeds the limit', async () => {
    const limitedUrl = await startServer({ maxBodyBytes: 64 })
    const { status } = await post(
      limitedUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x'.repeat(256) }] },
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(status).toBe(413)
  })

  it('releases the concurrency slot when an upload times out', async () => {
    const timeoutUrl = await startServer({
      maxConcurrency: 1,
      uploadTimeoutMs: 20,
    })
    const timeoutAddress = new URL(timeoutUrl)
    const socket = createConnection({
      host: timeoutAddress.hostname,
      port: Number(timeoutAddress.port),
    })
    await new Promise<void>((resolveConnect, rejectConnect) => {
      socket.once('connect', resolveConnect)
      socket.once('error', rejectConnect)
    })
    const response = new Promise<string>((resolveResponse, rejectResponse) => {
      socket.once('data', (data) => resolveResponse(data.toString()))
      socket.once('error', rejectResponse)
    })
    socket.write(
      `POST /review HTTP/1.1\r\nHost: ${timeoutAddress.host}\r\n` +
        `Authorization: Bearer ${API_KEY}\r\nContent-Type: application/json\r\n` +
        'Content-Length: 1\r\nConnection: close\r\n\r\n'
    )
    expect(await response).toMatch(/^HTTP\/1\.1 408/)
    socket.destroy()

    const next = await post(
      timeoutUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }] },
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(next.status).toBe(200)
  })

  it('returns 503 when concurrency is exhausted', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const busyUrl = await startServer({
      maxConcurrency: 1,
      runReview: async () => {
        await gate
        return toReviewResponse(pipelineResult(), 0)
      },
    })
    const first = post(
      busyUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }] },
      { authorization: `Bearer ${API_KEY}` }
    )
    await new Promise((setTimeoutResolve) => setTimeout(setTimeoutResolve, 50))
    const second = await post(
      busyUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }] },
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(second.status).toBe(503)
    release()
    expect((await first).status).toBe(200)
  })

  it('returns 500 without leaking details when the review crashes', async () => {
    const crashingUrl = await startServer({
      runReview: async () => {
        throw new Error('secret explosion http://tokenrouter.example?key=xyz')
      },
    })
    const { status, body } = await post(
      crashingUrl,
      '/review',
      { files: [{ path: 'a.ts', content: 'x' }] },
      { authorization: `Bearer ${API_KEY}` }
    )
    expect(status).toBe(500)
    expect(body).toEqual({ error: 'internal server error' })
    expect(JSON.stringify(body)).not.toContain('secret')
  })
})
