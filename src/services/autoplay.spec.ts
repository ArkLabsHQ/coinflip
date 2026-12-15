import { describe, expect, it } from 'vitest'
import { autoplayStop, limitsError, type AutoplayLimits } from './autoplay'

describe('autoplay settings', () => {
  it('accepts both round boundaries, omitted conditions and exact limits', () => {
    expect(limitsError({ rounds: 1 }, 1)).toBeUndefined()
    expect(limitsError({ rounds: 100, lossLimit: 500, profitTarget: 1, winStreak: 100, lossStreak: 1 }, 500)).toBeUndefined()
  })

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid numbers (%s)', value => {
    expect(limitsError({ rounds: 10 }, value)).toMatch(/stake/)
    for (const key of ['rounds', 'lossLimit', 'profitTarget', 'winStreak', 'lossStreak']) {
      expect(limitsError({ rounds: 10, [key]: value }, 1)).toBeTruthy()
    }
  })

  it('rejects impossible settings', () => {
    expect(limitsError({ rounds: 101 }, 500)).toMatch(/100/)
    expect(limitsError({ rounds: 10, lossLimit: 499 }, 500)).toMatch(/loss limit/)
    expect(limitsError({ rounds: 10, winStreak: 11 }, 500)).toMatch(/win streak/)
    expect(limitsError({ rounds: 10, lossStreak: 11 }, 500)).toMatch(/loss streak/)
  })
})

describe('autoplay stops', () => {
  const stop = (limits: Partial<AutoplayLimits>, net: number, streak = 0, rounds = 4) =>
    autoplayStop({ rounds: 10, ...limits }, 500, { net, streak, rounds })

  it('allows a stake up to the exact loss limit and protects the remaining budget', () => {
    expect(stop({ lossLimit: 500 }, 0, 0, 0)).toBeUndefined()
    expect(stop({ lossLimit: 1000 }, -500)).toBeUndefined()
    expect(stop({ lossLimit: 1000 }, -501)).toMatch(/next stake/)
    expect(stop({ lossLimit: 1000 }, -1000)).toBe('Loss limit reached.')
    expect(stop({ lossLimit: 1000 }, -1001)).toBe('Loss limit reached.')
  })

  it('uses net profit and stops on a hit or overshoot', () => {
    const limits = { profitTarget: 1000, lossLimit: 500 }
    expect(stop(limits, 999, -1)).toBeUndefined()
    expect(stop(limits, 1000)).toBe('Profit target reached.')
    expect(stop(limits, 1500)).toBe('Profit target reached.')
  })

  it('checks streak direction and handles ties and overshoots', () => {
    const limits = { winStreak: 2, lossStreak: 3 }
    for (const streak of [-2, 0, 1]) expect(stop(limits, 0, streak)).toBeUndefined()
    for (const streak of [2, 3]) expect(stop(limits, 0, streak)).toBe('Win streak reached.')
    for (const streak of [-3, -4]) expect(stop(limits, 0, streak)).toBe('Loss streak reached.')
    expect(stop({ winStreak: 2 }, -1500, -3)).toBeUndefined()
    expect(stop({ lossStreak: 2 }, 1500, 3)).toBeUndefined()
  })

  it('stops at the round count even with no other limits', () => {
    expect(stop({}, -4500, -9, 9)).toBeUndefined()
    expect(stop({}, -5000, -10, 10)).toBe('All rounds complete.')
    expect(stop({ lossLimit: 1000 }, -501, -1, 10)).toBe('All rounds complete.')
    expect(stop({ profitTarget: 500 }, 500, 1, 10)).toBe('Profit target reached.')
  })

  it('stops before spending on invalid input', () => {
    expect(stop({ lossLimit: 400 }, 0, 0, 0)).toMatch(/loss limit/)
    expect(stop({}, NaN)).toMatch(/progress/)
    expect(stop({}, 0, -2, 1)).toMatch(/progress/)
    expect(stop({}, 0, 0, -1)).toMatch(/progress/)
  })
})
