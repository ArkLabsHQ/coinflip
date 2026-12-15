import { ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const receipt = (orderTxid: string, payoutSats: number) => ({ orderTxid, stakeSats: 500, payoutSats })
const empty = { net: 0, rounds: 0, wins: 0, losses: 0, streak: 0 }

beforeEach(() => {
  sessionStorage.clear()
  vi.resetModules()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

it('tracks net payout less stake, signed streaks and a break-even result', async () => {
  const { usePlaySession } = await import('./usePlaySession')
  const { live, recordLive } = usePlaySession(ref('alice'))
  expect(live.value).toEqual(empty)
  recordLive('alice', receipt('one', 990))
  recordLive('alice', receipt('two', 1000))
  expect(live.value).toEqual({ net: 990, rounds: 2, wins: 2, losses: 0, streak: 2 })
  recordLive('alice', receipt('three', 0))
  recordLive('alice', receipt('four', 0))
  expect(live.value).toEqual({ net: -10, rounds: 4, wins: 2, losses: 2, streak: -2 })
  recordLive('alice', receipt('five', 500))
  expect(live.value).toEqual({ net: -10, rounds: 5, wins: 2, losses: 2, streak: 0 })
})

it('credits a late result to the original wallet, separately from practice and other wallets', async () => {
  const { usePlaySession } = await import('./usePlaySession')
  const owner = ref<string | null>('alice')
  const session = usePlaySession(owner)
  session.recordPractice('one', 500, 990)
  owner.value = 'bob'
  session.recordLive('alice', receipt('one', 0))
  expect(session.live.value).toEqual(empty)
  session.recordLive('bob', receipt('two', 990))
  expect(session.live.value.net).toBe(490)
  owner.value = null
  expect(session.live.value).toEqual(empty)
  session.reset(false)
  owner.value = 'alice'
  expect(session.live.value.net).toBe(-500)
  expect(session.practice.value.net).toBe(490)
  session.reset(true)
  expect(session.practice.value).toEqual(empty)
  expect(session.live.value.net).toBe(-500)
})

it('counts each play only once after remount, reload and reset', async () => {
  const { usePlaySession } = await import('./usePlaySession')
  const owner = ref('alice')
  const first = usePlaySession(owner)
  expect(first.recordLive('alice', receipt('one', 990))).toBe(true)
  expect(first.recordPractice('practice-one', 500, 0)).toBe(true)
  const next = usePlaySession(owner)
  expect(next.recordLive('alice', receipt('one', 990))).toBe(false)
  expect(next.recordPractice('practice-one', 500, 0)).toBe(false)
  vi.resetModules()
  const reload = (await import('./usePlaySession')).usePlaySession(owner)
  expect(reload.live.value.net).toBe(490)
  expect(reload.practice.value.net).toBe(-500)
  reload.reset(false)
  expect(reload.practice.value.net).toBe(-500)
  vi.resetModules()
  const restored = (await import('./usePlaySession')).usePlaySession(owner)
  expect(restored.recordLive('alice', receipt('one', 990))).toBe(false)
  expect(restored.live.value).toEqual(empty)
  expect(restored.recordLive('alice', receipt('two', 0))).toBe(true)
  expect(restored.live.value).toEqual({ net: -500, rounds: 1, wins: 0, losses: 1, streak: -1 })
})

it('continues tracking without storage and skips incomplete results', async () => {
  vi.stubGlobal('sessionStorage', undefined)
  const { usePlaySession } = await import('./usePlaySession')
  const owner = ref('alice')
  const session = usePlaySession(owner)
  expect(session.recordLive('alice', receipt('', 0))).toBe(false)
  expect(session.recordPractice('pending', 500, NaN)).toBe(false)
  expect(session.recordPractice('one', 0, 100)).toBe(false)
  session.recordLive('alice', receipt('one', 0))
  expect(usePlaySession(owner).live.value.net).toBe(-500)
  expect(session.practice.value).toEqual(empty)
})
