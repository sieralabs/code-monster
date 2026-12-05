import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MONSTER_CONTEXT_WINDOW,
  DEFAULT_MONSTER_FAST_MODEL,
  DEFAULT_MONSTER_MAX_TOKENS,
  monsterApiKey,
  monsterBaseUrl,
  monsterContextWindow,
  monsterFastModel,
  monsterMaxTokens,
  monsterModelSpecifier,
} from '../../src/monster/provider'

const TOKEN_ROUTER_URL = 'https://api.tokenrouter.com/v1'
/** Dummy key value for tests — not a real credential. */
const TEST_VALUE = 'dummy-test-value'

describe('monster provider', () => {
  it('returns undefined and registers nothing without a Monster key', () => {
    expect(monsterModelSpecifier({})).toBeUndefined()
    expect(monsterModelSpecifier({ MONSTER_API_KEY: '' })).toBeUndefined()
    expect(
      monsterModelSpecifier({ MONSTER_API_KEY: TEST_VALUE, MONSTER_BASE_URL: '' })
    ).toBeUndefined()
  })

  it('returns undefined when the key is set but the base URL is missing', () => {
    // A key without an explicit URL must not silently default to DeepSeek:
    // the key might belong to another provider, and sending it (and the model
    // input) to DeepSeek would be a credential misdirection.
    expect(monsterModelSpecifier({ MONSTER_API_KEY: TEST_VALUE })).toBeUndefined()
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: '',
      })
    ).toBeUndefined()
    expect(monsterBaseUrl({})).toBeUndefined()
    expect(monsterBaseUrl({ MONSTER_BASE_URL: TOKEN_ROUTER_URL })).toBe(TOKEN_ROUTER_URL)
  })

  it('registers the provider and returns the monster/<model> specifier', () => {
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: TOKEN_ROUTER_URL,
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
  })

  it('defaults the fast model to DeepSeek (current canonical name)', () => {
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: TOKEN_ROUTER_URL,
      })
    ).toBe(`monster/${DEFAULT_MONSTER_FAST_MODEL}`)
    // deepseek-chat was retired 24 Jul 2026; the default is the current name.
    expect(DEFAULT_MONSTER_FAST_MODEL).toBe('deepseek-flash')
    expect(monsterFastModel({})).toBe(DEFAULT_MONSTER_FAST_MODEL)
    expect(monsterApiKey({})).toBeUndefined()
    expect(monsterApiKey({ MONSTER_API_KEY: TEST_VALUE })).toBe(TEST_VALUE)
  })

  it('keeps the full model id after the first slash (TokenRouter-style ids)', () => {
    // flue splits a specifier on the FIRST slash, so the nested provider/model
    // id must survive intact as the model id.
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: TOKEN_ROUTER_URL,
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
  })

  it('re-registering with new values is safe and returns the new specifier', () => {
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: TOKEN_ROUTER_URL,
      })
    ).toBe('monster/deepseek-flash')
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: TOKEN_ROUTER_URL,
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
  })

  it('uses conservative output and context budgets by default', () => {
    // The output budget is sent as the request's max output tokens, so the
    // default must fit models that cap output at 32,768 (e.g. GPT-4.1 mini).
    expect(DEFAULT_MONSTER_MAX_TOKENS).toBe(32_768)
    expect(DEFAULT_MONSTER_CONTEXT_WINDOW).toBeGreaterThan(0)
    expect(DEFAULT_MONSTER_MAX_TOKENS).toBeLessThanOrEqual(DEFAULT_MONSTER_CONTEXT_WINDOW)
    expect(monsterMaxTokens({})).toBe(DEFAULT_MONSTER_MAX_TOKENS)
    expect(monsterContextWindow({})).toBe(DEFAULT_MONSTER_CONTEXT_WINDOW)
  })

  it('lets operators configure the budgets, ignoring invalid values', () => {
    expect(monsterMaxTokens({ MONSTER_MAX_TOKENS: '65536' })).toBe(65_536)
    expect(monsterContextWindow({ MONSTER_CONTEXT_WINDOW: '200000' })).toBe(200_000)
    expect(monsterMaxTokens({ MONSTER_MAX_TOKENS: 'not-a-number' })).toBe(
      DEFAULT_MONSTER_MAX_TOKENS
    )
    expect(monsterMaxTokens({ MONSTER_MAX_TOKENS: '0' })).toBe(DEFAULT_MONSTER_MAX_TOKENS)
    expect(monsterMaxTokens({ MONSTER_MAX_TOKENS: '-5' })).toBe(
      DEFAULT_MONSTER_MAX_TOKENS
    )
    // Truncated or suffixed values are rejected, not silently accepted as a
    // different number (parseInt would read 65536 from "65536.5" and 100
    // from "100abc").
    expect(monsterMaxTokens({ MONSTER_MAX_TOKENS: '65536.5' })).toBe(
      DEFAULT_MONSTER_MAX_TOKENS
    )
    expect(monsterMaxTokens({ MONSTER_MAX_TOKENS: '100abc' })).toBe(
      DEFAULT_MONSTER_MAX_TOKENS
    )
  })
})
