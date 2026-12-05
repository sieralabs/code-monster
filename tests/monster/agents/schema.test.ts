import { describe, expect, it } from 'vitest'
import {
  FindingSchema,
  SpecialistResponseSchema,
} from '../../../src/monster/agents/schema'

const validFinding = {
  severity: 8,
  file: 'src/index.ts',
  line: 12,
  message: 'Unhandled promise rejection can crash the process',
  suggestion: 'Await the promise or attach an error handler',
}

describe('FindingSchema', () => {
  it('accepts a complete finding', () => {
    expect(FindingSchema.parse(validFinding)).toEqual(validFinding)
  })

  it.each([
    ['missing suggestion', { ...validFinding, suggestion: undefined }],
    ['zero severity', { ...validFinding, severity: 0 }],
    ['severity above ten', { ...validFinding, severity: 11 }],
    ['fractional severity', { ...validFinding, severity: 7.5 }],
    ['zero line', { ...validFinding, line: 0 }],
    ['empty file', { ...validFinding, file: '' }],
    ['empty message', { ...validFinding, message: '' }],
  ])('rejects %s', (_name, value) => {
    expect(FindingSchema.safeParse(value).success).toBe(false)
  })

  it('rejects unexpected fields to prevent hallucinated metadata', () => {
    expect(FindingSchema.safeParse({ ...validFinding, confidence: 'high' }).success).toBe(
      false
    )
  })
})

describe('SpecialistResponseSchema', () => {
  it('accepts an empty finding list', () => {
    expect(SpecialistResponseSchema.parse({ findings: [] })).toEqual({ findings: [] })
  })

  it('rejects malformed nested findings', () => {
    expect(
      SpecialistResponseSchema.safeParse({ findings: [{ ...validFinding, line: -1 }] })
        .success
    ).toBe(false)
  })
})
