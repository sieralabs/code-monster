import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPipeline, type PipelineResult } from './pipeline.js'
import {
  materializeReviewWorkspace,
  RequestValidationError,
  ReviewRequestSchema,
  type ReviewRequest,
} from './api-workspace.js'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 3105
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024
export const DEFAULT_MAX_CONCURRENCY = 2
export const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000

export interface ApiFinding {
  path: string
  line: number
  severity: number
  message: string
  suggestion: string
}

export interface ReviewResponse {
  status: PipelineResult['status']
  findings: ApiFinding[]
  criticalCount: number
  suppressedCount: number
  gatekeeper?: { passed: boolean; failureSummary: string[] }
  specialistErrors?: string[]
  durationMs: number
}

export type RunReview = (request: ReviewRequest) => Promise<ReviewResponse>

export interface ApiServerOptions {
  apiKey: string
  runReview?: RunReview
  host?: string
  port?: number
  maxBodyBytes?: number
  maxConcurrency?: number
  uploadTimeoutMs?: number
  logger?: (line: string) => void
}

const logLine = (
  level: string,
  message: string,
  fields: Record<string, unknown>
): string =>
  JSON.stringify({ time: new Date().toISOString(), level, msg: message, ...fields })

const sha256 = (value: string): Buffer =>
  createHash('sha256').update(value, 'utf8').digest()

/** Timing-safe Bearer token check; the comparison leaks no key material. */
export const isValidBearer = (
  authorization: string | undefined,
  apiKey: string
): boolean => {
  if (!authorization) return false
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  if (!match) return false
  const expected = sha256(apiKey)
  const provided = sha256(match[1])
  return timingSafeEqual(expected, provided)
}

const toApiFinding = (finding: PipelineResult['reportable'][number]): ApiFinding => ({
  path: finding.file,
  line: finding.line,
  severity: finding.severity,
  message: finding.message,
  suggestion: finding.suggestion,
})

/** Map a pipeline result to the public API response. Severity is returned as-is. */
export const toReviewResponse = (
  result: PipelineResult,
  startedAt: number
): ReviewResponse => {
  const response: ReviewResponse = {
    status: result.status,
    findings: result.reportable.map(toApiFinding),
    criticalCount: result.critical.length,
    suppressedCount: result.judge?.suppressed.length ?? 0,
    durationMs: Date.now() - startedAt,
  }
  if (result.status === 'gatekeeper-blocked') {
    response.gatekeeper = {
      passed: false,
      failureSummary: result.gatekeeper.failureSummary,
    }
  }
  if (result.status === 'incomplete' && result.specialists) {
    const failed = [
      result.specialists.rust,
      result.specialists.typescript,
      result.specialists.uiVision,
    ]
      .filter((specialist) => Boolean(specialist.error))
      .map((specialist) => specialist.specialist)
    response.specialistErrors = failed
  }
  return response
}

/** Run the existing pipeline against a materialized throwaway workspace. */
export const runMonsterReview: RunReview = async (request) => {
  const startedAt = Date.now()
  const materialized = await materializeReviewWorkspace(request)
  try {
    const result = await runPipeline({
      workspace: materialized.workspace,
      fix: false,
      interactive: false,
    })
    return toReviewResponse(result, startedAt)
  } finally {
    await materialized.cleanup()
  }
}

const DRAIN_CAP_BYTES = 64 * 1024 * 1024

class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected')
    this.name = 'ClientDisconnectedError'
  }
}

const readBody = (
  request: IncomingMessage,
  maxBodyBytes: number,
  timeoutMs: number
): Promise<Buffer> =>
  new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let overflowing = false
    let drained = 0
    let settled = false
    const settle = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
      request.off('aborted', onAborted)
      request.off('close', onClose)
      callback()
    }
    const onData = (chunk: Buffer): void => {
      if (overflowing) {
        // Keep consuming so the client can read the error response, up to a
        // generous cap; beyond that the socket is dropped.
        drained += chunk.length
        if (drained > DRAIN_CAP_BYTES) request.destroy()
        return
      }
      size += chunk.length
      if (size > maxBodyBytes) {
        overflowing = true
        settle(() =>
          rejectBody(
            new RequestValidationError(`Request body exceeds ${maxBodyBytes} bytes`, 413)
          )
        )
        request.resume()
      } else {
        chunks.push(chunk)
      }
    }
    const onEnd = (): void => {
      if (!overflowing) settle(() => resolveBody(Buffer.concat(chunks)))
    }
    const onError = (error: Error): void => settle(() => rejectBody(error))
    const onAborted = (): void => settle(() => rejectBody(new ClientDisconnectedError()))
    const onClose = (): void => {
      if (!request.complete) settle(() => rejectBody(new ClientDisconnectedError()))
    }
    const timeout = setTimeout(() => {
      settle(() =>
        rejectBody(new RequestValidationError('Request body upload timed out', 408))
      )
      request.resume()
    }, timeoutMs)
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
    request.on('aborted', onAborted)
    request.on('close', onClose)
  })

const sendJson = (
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void => {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  response.end(body)
}

export const createApiServer = (options: ApiServerOptions): Server => {
  const {
    apiKey,
    runReview = runMonsterReview,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
    logger = (line: string) => {
      console.log(line)
    },
  } = options

  if (!apiKey) {
    throw new Error('MONSTER_API_KEY_SERVER must be set (a strong random API key)')
  }

  let inFlight = 0

  return createServer((request, response) => {
    const startedAt = Date.now()
    const done = (status: number): void => {
      logger(
        logLine('info', 'request', {
          method: request.method,
          path: request.url,
          status,
          durationMs: Date.now() - startedAt,
        })
      )
    }

    if (request.method === 'GET' && request.url === '/healthz') {
      sendJson(response, 200, { ok: true })
      done(200)
      return
    }

    if (request.url !== '/review') {
      sendJson(response, 404, { error: 'not found' })
      done(404)
      return
    }

    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST')
      sendJson(response, 405, { error: 'method not allowed' })
      done(405)
      return
    }

    if (!isValidBearer(request.headers.authorization, apiKey)) {
      response.setHeader('www-authenticate', 'Bearer')
      sendJson(response, 401, { error: 'unauthorized' })
      done(401)
      return
    }

    if (inFlight >= maxConcurrency) {
      sendJson(
        response,
        503,
        { error: 'server busy, retry later' },
        { 'retry-after': '30' }
      )
      done(503)
      return
    }

    const contentLength = Number(request.headers['content-length'] ?? 0)
    if (Number.isSafeInteger(contentLength) && contentLength > maxBodyBytes) {
      sendJson(
        response,
        413,
        { error: `Request body exceeds ${maxBodyBytes} bytes` },
        { connection: 'close' }
      )
      done(413)
      return
    }

    inFlight += 1
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      inFlight -= 1
    }
    let clientDisconnected = false
    const markDisconnected = (): void => {
      clientDisconnected = true
      release()
    }
    request.once('aborted', markDisconnected)
    request.once('close', () => {
      if (!request.complete) markDisconnected()
    })
    response.once('close', () => {
      if (!response.writableEnded) markDisconnected()
    })
    const send = (
      status: number,
      payload: unknown,
      headers?: Record<string, string>
    ): void => {
      if (!clientDisconnected && !response.destroyed && !response.writableEnded) {
        sendJson(response, status, payload, headers)
      }
      done(status)
    }
    ;(async () => {
      try {
        const body = await readBody(request, maxBodyBytes, uploadTimeoutMs)
        let parsed: unknown
        try {
          parsed = JSON.parse(body.toString('utf8'))
        } catch {
          throw new RequestValidationError('Request body is not valid JSON')
        }
        const parsedRequest = ReviewRequestSchema.safeParse(parsed)
        if (!parsedRequest.success) {
          throw new RequestValidationError(
            parsedRequest.error.issues
              .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
              .join('; ')
          )
        }
        const review = await runReview(parsedRequest.data)
        send(200, review)
      } catch (error) {
        if (error instanceof ClientDisconnectedError || clientDisconnected) {
          done(499)
          return
        }
        if (error instanceof RequestValidationError) {
          send(error.status, { error: error.message })
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        logger(logLine('error', 'review failed', { message }))
        send(500, { error: 'internal server error' })
      } finally {
        release()
      }
    })()
  })
}

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export const main = (): void => {
  const apiKey = process.env.MONSTER_API_KEY_SERVER
  if (!apiKey) {
    console.error('MONSTER_API_KEY_SERVER is not set; refusing to start')
    process.exitCode = 1
    return
  }
  const host = process.env.MONSTER_API_HOST ?? DEFAULT_HOST
  const port = parsePositiveInt(process.env.MONSTER_API_PORT) ?? DEFAULT_PORT
  const server = createApiServer({ apiKey })
  // Reviews are LLM-backed and can take minutes; the request timeout would
  // otherwise cut healthy reviews off at the Node default (5 minutes).
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.listen(port, host, () => {
    console.log(logLine('info', 'listening', { host, port }))
  })
}

const isDirectEntrypoint = (() => {
  if (process.argv[1] === undefined) return false
  try {
    return (
      realpathSync(resolve(process.argv[1])) ===
      realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
})()

if (isDirectEntrypoint) {
  main()
}
