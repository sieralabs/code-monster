import { registerProvider } from '@flue/runtime'

/**
 * Monster BYOK provider for the flue/pi-ai model catalog.
 *
 * Code Monster's own model config (`./config.ts`, the Vercel AI SDK client)
 * already drives the `monster review` CLI pipeline. The Shippie-derived review
 * path (GitHub Action, `flue run review`, the reviewer agent) resolves models
 * by string specifier through flue/pi-ai instead, so it cannot see that client.
 * This module bridges the two: when `MONSTER_API_KEY` is set it registers an
 * OpenAI-compatible provider under the id `monster`, so a specifier like
 * `monster/deepseek/deepseek-v4.1-flash-1017-free` resolves to the user's own
 * endpoint instead of a catalog provider.
 *
 * Registration replaces any previous `monster` registration, so calling this
 * again after the env changes picks the new values up. It performs no network
 * I/O; the endpoint is only contacted when a model call runs.
 */

export const MONSTER_PROVIDER_ID = 'monster'

export const DEFAULT_MONSTER_BASE_URL = 'https://api.deepseek.com/v1'
/**
 * Default fast model. `deepseek-chat` was retired by DeepSeek on 24 Jul 2026
 * (and `deepseek-v4-flash` itself was retired 10 Sep 2026, redirecting to
 * `deepseek-flash`), so the default is the current canonical name.
 */
export const DEFAULT_MONSTER_FAST_MODEL = 'deepseek-flash'

/** Default context window (tokens) for the Monster provider's models. */
export const DEFAULT_MONSTER_CONTEXT_WINDOW = 1_000_000
/**
 * Default max output tokens for the Monster provider's models. Kept at 32,768
 * (not higher) because the harness sends this as the request's output budget,
 * and several models cap output at 32,768 (e.g. GPT-4.1 mini) — a larger
 * default would make their requests reject. Raise it per-endpoint with
 * `MONSTER_MAX_TOKENS` when the model supports more.
 */
export const DEFAULT_MONSTER_MAX_TOKENS = 32_768

type Env = Record<string, string | undefined>

/** First value that is neither undefined nor empty (env vars are often set to ""). */
const firstSet = (...vals: (string | undefined)[]): string | undefined =>
  vals.find((v) => v !== undefined && v !== '')

/** Parse a positive integer env var; returns undefined when unset or invalid. */
const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw === '') return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

export const monsterApiKey = (env: Env): string | undefined =>
  firstSet(env.MONSTER_API_KEY)

export const monsterBaseUrl = (env: Env): string =>
  firstSet(env.MONSTER_BASE_URL) ?? DEFAULT_MONSTER_BASE_URL

export const monsterFastModel = (env: Env): string =>
  firstSet(env.MONSTER_MODEL_FAST) ?? DEFAULT_MONSTER_FAST_MODEL

export const monsterContextWindow = (env: Env): number =>
  parsePositiveInt(env.MONSTER_CONTEXT_WINDOW) ?? DEFAULT_MONSTER_CONTEXT_WINDOW

export const monsterMaxTokens = (env: Env): number =>
  parsePositiveInt(env.MONSTER_MAX_TOKENS) ?? DEFAULT_MONSTER_MAX_TOKENS

/**
 * Register the Monster provider (when `MONSTER_API_KEY` is set) and return the
 * review model specifier (`monster/<fast-model>`), or `undefined` when no
 * Monster key is configured. The specifier keeps the full model id after the
 * first slash, so TokenRouter-style ids (`deepseek/<model>`) survive intact.
 */
export const monsterModelSpecifier = (env: Env = process.env): string | undefined => {
  const apiKey = monsterApiKey(env)
  if (!apiKey) return undefined
  registerProvider(MONSTER_PROVIDER_ID, {
    api: 'openai-completions',
    baseUrl: monsterBaseUrl(env),
    apiKey,
    contextWindow: monsterContextWindow(env),
    maxTokens: monsterMaxTokens(env),
  })
  return `${MONSTER_PROVIDER_ID}/${monsterFastModel(env)}`
}
