import { describe, it, expect } from 'vitest'
import { setupDestination } from './guard'

describe('wallet setup destination', () => {
  it('can return to Liquidity', () => {
    expect(setupDestination('/pool')).toBe('/pool')
  })
  it('only accepts the local Arcade and Liquidity destinations', () => {
    for (const target of [undefined, '/', '/unknown', '//example.invalid', ['/', '/pool']]) {
      expect(setupDestination(target)).toBe('/')
    }
  })
  it('returns to the selected game after setup', () => {
    expect(setupDestination(undefined, 'rocket')).toEqual({ path: '/', query: { game: 'rocket' } })
    expect(setupDestination('/pool', 'rocket')).toBe('/pool')
  })
})
