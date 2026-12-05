import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL,
  DEFAULT_QA_LEAD_MODEL,
  resolveModel,
  resolveQaDriverModel,
  resolveQaLeadModel,
} from '../../src/common/models'

const TOKEN_ROUTER_URL = 'https://api.tokenrouter.com/v1'
/** Dummy key value for tests — not a real credential. */
const TEST_VALUE = 'dummy-test-value'
const MONSTER_ENV = {
  MONSTER_API_KEY: TEST_VALUE,
  MONSTER_BASE_URL: TOKEN_ROUTER_URL,
}

describe('resolveModel (review + mention)', () => {
  it('defaults, reads SHIPPIE_MODEL, and honours the override', () => {
    expect(resolveModel({})).toBe(DEFAULT_MODEL)
    expect(resolveModel({ SHIPPIE_MODEL: 'x/y' })).toBe('x/y')
    expect(resolveModel({ SHIPPIE_MODEL: 'x/y' }, 'over/ride')).toBe('over/ride')
    expect(resolveModel({ SHIPPIE_MODEL: '' })).toBe(DEFAULT_MODEL) // empty env is treated as unset
  })

  it('uses the Monster BYOK provider when the key and base URL are set', () => {
    expect(resolveModel(MONSTER_ENV)).toBe('monster/deepseek-flash')
    expect(
      resolveModel({
        ...MONSTER_ENV,
        MONSTER_MODEL_FAST: 'deepseek/deepseek-v4.1-flash-1017-free',
      })
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
    // A custom base URL does not change the specifier (it is the registration).
    expect(
      resolveModel({
        MONSTER_API_KEY: TEST_VALUE,
        MONSTER_BASE_URL: 'https://api.tokenrouter.com/v1',
      })
    ).toBe('monster/deepseek-flash')
    // A key without a base URL does not opt into Monster (no silent DeepSeek
    // default for a key that might belong to another provider).
    expect(resolveModel({ MONSTER_API_KEY: TEST_VALUE })).toBe(DEFAULT_MODEL)
  })

  it('precedence: override > SHIPPIE_MODEL > MONSTER_API_KEY > default', () => {
    // SHIPPIE_MODEL wins over Monster: the GitHub Action's MODEL input lands
    // in SHIPPIE_MODEL, so a key that also configures the Monster CLI must
    // never silently override an operator's explicit review model.
    expect(resolveModel({ ...MONSTER_ENV, SHIPPIE_MODEL: 'x/y' })).toBe('x/y')
    // Monster wins when no explicit model is configured.
    expect(resolveModel(MONSTER_ENV)).toBe('monster/deepseek-flash')
    // An explicit override still wins over everything.
    expect(resolveModel({ ...MONSTER_ENV, SHIPPIE_MODEL: 'x/y' }, 'over/ride')).toBe(
      'over/ride'
    )
    // An explicit monster/... override resolves (the provider is registered
    // up front, before the override check).
    expect(
      resolveModel(MONSTER_ENV, 'monster/deepseek/deepseek-v4.1-flash-1017-free')
    ).toBe('monster/deepseek/deepseek-v4.1-flash-1017-free')
    // An empty Monster key is treated as unset.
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
