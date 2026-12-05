import { describe, expect, it } from 'vitest'
import { renderProfile } from './app'

describe('renderProfile', () => {
  it('renders a valid profile', () => {
    expect(renderProfile('{"displayName":"Ada"}')).toBe('ADA')
  })
})
