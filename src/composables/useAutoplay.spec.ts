import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutoplay } from './useAutoplay'

function setup() {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const play = vi.fn<() => Promise<number | undefined>>().mockResolvedValue(100)
  const blocked = vi.fn<() => string | undefined>()
  const scope = effectScope()
  const autoplay = scope.run(() => useAutoplay(play, blocked))!
  return { ...autoplay, play, blocked, hidden, scope }
}

describe('autoplay', () => {
  let game: ReturnType<typeof setup>
  beforeEach(() => { game = setup() })
  afterEach(() => {
    game.scope.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('starts immediately, ignores duplicate starts and waits for settlement plus the result delay', async () => {
    const first = Promise.withResolvers<number>()
    game.play.mockReturnValueOnce(first.promise)
    const limits = { rounds: 2 }
    game.start(limits, 500)
    expect(game.play).toHaveBeenCalledOnce()
    limits.rounds = 12
    game.start(limits, 700)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.active.value).toMatchObject({ stake: 500, rounds: 0, net: 0, streak: 0 })
    first.resolve(-500)
    await vi.advanceTimersByTimeAsync(1499)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.active.value).toMatchObject({ rounds: 1, net: -500, streak: -1 })
    await vi.advanceTimersByTimeAsync(1)
    expect(game.play).toHaveBeenCalledTimes(2)
    expect(game.active.value).toBeUndefined()
    expect(game.message.value).toBe('All rounds complete.')
  })

  it('allows an in-flight wager to finish after stop without starting another', async () => {
    const first = Promise.withResolvers<number>()
    game.play.mockReturnValueOnce(first.promise)
    game.start({ rounds: 3 }, 500)
    game.stop()
    first.resolve(120)
    await vi.advanceTimersByTimeAsync(5000)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.active.value).toBeUndefined()
    expect(game.message.value).toBe('Stopped by you.')
  })

  it.each(['stop', 'dispose', 'pagehide', 'hidden'])('cancels the next round on %s during the delay', async event => {
    game.start({ rounds: 5 }, 500)
    await vi.advanceTimersByTimeAsync(500)
    expect(game.active.value?.rounds).toBe(1)
    if (event === 'stop') game.stop()
    if (event === 'dispose') game.scope.stop()
    if (event === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (event === 'hidden') {
      game.hidden.mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      game.hidden.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
    }
    expect(game.active.value).toBeUndefined()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(game.play).toHaveBeenCalledOnce()
  })

  it.each(['late settlement', 'late failure'])('isolates a new run from a previous %s', async event => {
    const old = Promise.withResolvers<number>()
    const current = Promise.withResolvers<number>()
    game.play.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    game.start({ rounds: 5 }, 500)
    game.stop()
    game.start({ rounds: 1 }, 600)
    if (event === 'late settlement') old.resolve(400)
    else old.reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(game.play).toHaveBeenCalledTimes(2)
    expect(game.active.value).toMatchObject({ rounds: 0, net: 0, streak: 0, stake: 600 })
    expect(game.message.value).toBe('')
    current.resolve(500)
    await vi.advanceTimersByTimeAsync(5000)
    expect(game.message.value).toBe('All rounds complete.')
    expect(game.play).toHaveBeenCalledTimes(2)
  })

  it('checks page visibility before the first and every subsequent round', async () => {
    game.hidden.mockReturnValue(true)
    game.start({ rounds: 2 }, 500)
    expect(game.play).not.toHaveBeenCalled()
    expect(game.message.value).toBe('Tab hidden.')
    game.hidden.mockReturnValue(false)
    game.start({ rounds: 2 }, 500)
    await vi.advanceTimersByTimeAsync(500)
    game.hidden.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.message.value).toBe('Tab hidden.')
  })

  it('rechecks funding before each wager and stops when the wallet can no longer cover the stake', async () => {
    game.start({ rounds: 4 }, 500)
    await vi.advanceTimersByTimeAsync(100)
    game.blocked.mockReturnValue('Insufficient funds.')
    await vi.advanceTimersByTimeAsync(3000)
    expect(game.blocked).toHaveBeenCalledTimes(2)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.active.value).toBeUndefined()
    expect(game.message.value).toBe('Insufficient funds.')
  })

  it('stops before risking more than the remaining loss budget', async () => {
    game.play.mockResolvedValue(-500)
    game.start({ rounds: 10, lossLimit: 1200 }, 500)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(game.play).toHaveBeenCalledTimes(2)
    expect(game.message.value).toMatch(/next stake/)
  })

  it('counts only consecutive wins after a loss or tie', async () => {
    for (const net of [100, 0, 100, -500, 100, 100]) game.play.mockResolvedValueOnce(net)
    game.start({ rounds: 10, winStreak: 2 }, 500)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(game.play).toHaveBeenCalledTimes(6)
    expect(game.message.value).toBe('Win streak reached.')
  })

  it.each([undefined, -501, NaN, 0.1])('stops on an unverified or invalid result (%s)', async result => {
    game.play.mockResolvedValueOnce(result)
    game.start({ rounds: 3 }, 500)
    await vi.advanceTimersByTimeAsync(5000)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.active.value).toBeUndefined()
    expect(game.message.value).toMatch(/No verified result/)
  })

  it('stops safely when the preflight check throws', async () => {
    game.blocked.mockImplementationOnce(() => { throw new Error('wallet unavailable') })
    game.start({ rounds: 3 }, 500)
    await vi.advanceTimersByTimeAsync(5000)
    expect(game.play).not.toHaveBeenCalled()
    expect(game.active.value).toBeUndefined()
    expect(game.message.value).toBeTruthy()
  })

  it('never retries a rejected wager', async () => {
    game.play.mockRejectedValueOnce(new Error('timeout'))
    game.start({ rounds: 3 }, 500)
    await vi.advanceTimersByTimeAsync(5000)
    expect(game.play).toHaveBeenCalledOnce()
    expect(game.active.value).toBeUndefined()
    expect(game.message.value).toMatch(/interrupted/)
  })
})
