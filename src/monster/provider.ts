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
export const DEFAULT_MONSTER_FAST_MODEL = 'deepseek-chat'

/** Context window (tokens) for the Monster provider's models. */
export const MONSTER_CONTEXT_WINDOW = 1_000_000
/** Default max output tokens for the Monster provider's models. */
export const MONSTER_MAX_TOKENS = 65_536

type Env = Record<string, string | undefined>

/** First value that is neither undefined nor empty (env vars are often set to ""). */
const firstSet = (...vals: (string | undefined)[]): string | undefined =>
  vals.find((v) => v !== undefined && v !== '')

export const monsterApiKey = (env: Env): string | undefined =>
  firstSet(env.MONSTER_API_KEY)

export const monsterBaseUrl = (env: Env): string =>
  firstSet(env.MONSTER_BASE_URL) ?? DEFAULT_MONSTER_BASE_URL

export const monsterFastModel = (env: Env): string =>
  firstSet(env.MONSTER_MODEL_FAST) ?? DEFAULT_MONSTER_FAST_MODEL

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
    contextWindow: MONSTER_CONTEXT_WINDOW,
    maxTokens: MONSTER_MAX_TOKENS,
  })
  return `${MONSTER_PROVIDER_ID}/${monsterFastModel(env)}`
}
