import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MONSTER_BASE_URL,
  DEFAULT_MONSTER_FAST_MODEL,
  MONSTER_CONTEXT_WINDOW,
  MONSTER_MAX_TOKENS,
  monsterApiKey,
  monsterBaseUrl,
  monsterFastModel,
  monsterModelSpecifier,
} from '../../src/monster/provider'

describe('monster provider', () => {
  it('returns undefined and registers nothing without a Monster key', () => {
    expect(monsterModelSpecifier({})).toBeUndefined()
    expect(monsterModelSpecifier({ MONSTER_API_KEY: '' })).toBeUndefined()
  })

  it('registers the provider and returns the monster/<model> specifier', () => {
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: 'k',
        MONSTER_BASE_URL: 'https://api.tokenrouter.com/v1',
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
  })

  it('defaults the base URL and fast model to DeepSeek', () => {
    expect(monsterModelSpecifier({ MONSTER_API_KEY: 'k' })).toBe(
      `monster/${DEFAULT_MONSTER_FAST_MODEL}`
    )
    expect(monsterBaseUrl({})).toBe(DEFAULT_MONSTER_BASE_URL)
    expect(monsterFastModel({})).toBe(DEFAULT_MONSTER_FAST_MODEL)
    expect(monsterApiKey({})).toBeUndefined()
    expect(monsterApiKey({ MONSTER_API_KEY: 'k' })).toBe('k')
  })

  it('keeps the full model id after the first slash (TokenRouter-style ids)', () => {
    // flue splits a specifier on the FIRST slash, so the nested provider/model
    // id must survive intact as the model id.
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: 'k',
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
  })

  it('re-registering with new values is safe and returns the new specifier', () => {
    expect(monsterModelSpecifier({ MONSTER_API_KEY: 'k1' })).toBe('monster/deepseek-chat')
    expect(
      monsterModelSpecifier({
        MONSTER_API_KEY: 'k2',
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
  })

  it('exposes sane context and output budgets', () => {
    expect(MONSTER_CONTEXT_WINDOW).toBeGreaterThan(0)
    expect(MONSTER_MAX_TOKENS).toBeGreaterThan(0)
    expect(MONSTER_MAX_TOKENS).toBeLessThanOrEqual(MONSTER_CONTEXT_WINDOW)
  })
})
