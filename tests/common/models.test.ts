import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL,
  DEFAULT_QA_LEAD_MODEL,
  resolveModel,
  resolveQaDriverModel,
  resolveQaLeadModel,
} from '../../src/common/models'

describe('resolveModel (review + mention)', () => {
  it('defaults, reads SHIPPIE_MODEL, and honours the override', () => {
    expect(resolveModel({})).toBe(DEFAULT_MODEL)
    expect(resolveModel({ SHIPPIE_MODEL: 'x/y' })).toBe('x/y')
    expect(resolveModel({ SHIPPIE_MODEL: 'x/y' }, 'over/ride')).toBe('over/ride')
    expect(resolveModel({ SHIPPIE_MODEL: '' })).toBe(DEFAULT_MODEL) // empty env is treated as unset
  })

  it('uses the Monster BYOK provider when MONSTER_API_KEY is set', () => {
    expect(resolveModel({ MONSTER_API_KEY: 'k' })).toBe('monster/deepseek-flash')
    expect(
      resolveModel({
        MONSTER_API_KEY: 'k',
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
    // A custom base URL does not change the specifier (it is the registration).
    expect(
      resolveModel({
        MONSTER_API_KEY: 'k',
        MONSTER_BASE_URL: 'https://api.tokenrouter.com/v1',
      })
    ).toBe('monster/deepseek-flash')
  })

  it('precedence: override > MONSTER_API_KEY > SHIPPIE_MODEL > default', () => {
    // Monster wins over SHIPPIE_MODEL.
    expect(resolveModel({ MONSTER_API_KEY: 'k', SHIPPIE_MODEL: 'x/y' })).toBe(
      'monster/deepseek-flash'
    )
    // An explicit override still wins over Monster.
    expect(
      resolveModel({ MONSTER_API_KEY: 'k', SHIPPIE_MODEL: 'x/y' }, 'over/ride')
    ).toBe('over/ride')
    // An empty Monster key is treated as unset.
    expect(resolveModel({ MONSTER_API_KEY: '' })).toBe(DEFAULT_MODEL)
    expect(resolveModel({ MONSTER_API_KEY: '', SHIPPIE_MODEL: 'x/y' })).toBe('x/y')
  })
})

describe('resolveQaLeadModel (qa lead + healer)', () => {
  it('precedence: override > SHIPPIE_QA_MODEL > SHIPPIE_MODEL > default', () => {
    expect(resolveQaLeadModel({})).toBe(DEFAULT_QA_LEAD_MODEL)
    expect(resolveQaLeadModel({ SHIPPIE_MODEL: 'base/m' })).toBe('base/m')
    expect(
      resolveQaLeadModel({ SHIPPIE_MODEL: 'base/m', SHIPPIE_QA_MODEL: 'qa/m' })
    ).toBe('qa/m')
    expect(resolveQaLeadModel({ SHIPPIE_QA_MODEL: 'qa/m' }, 'over/ride')).toBe(
      'over/ride'
    )
  })
})

describe('resolveQaDriverModel (per-flow drivers)', () => {
  it('inherits the lead knobs so one env var moves the whole system', () => {
    // Zero-config keeps the cheap driver default (opus lead + sonnet driver split).
    expect(resolveQaDriverModel({})).toBe(DEFAULT_MODEL)
    // Setting SHIPPIE_MODEL / SHIPPIE_QA_MODEL moves the drivers too (the bug this fixes).
    expect(resolveQaDriverModel({ SHIPPIE_MODEL: 'base/m' })).toBe('base/m')
    expect(resolveQaDriverModel({ SHIPPIE_QA_MODEL: 'qa/m' })).toBe('qa/m')
    // Dedicated override wins and lets you keep a cheaper driver tier.
    expect(
      resolveQaDriverModel({
        SHIPPIE_QA_MODEL: 'qa/m',
        SHIPPIE_QA_DRIVER_MODEL: 'cheap/m',
      })
    ).toBe('cheap/m')
  })
})
