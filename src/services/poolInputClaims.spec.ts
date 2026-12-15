import 'fake-indexeddb/auto'
import { afterEach, expect, it } from 'vitest'
import { availablePoolInputs, claimPoolInputs } from './poolInputClaims'

const owner = { network: 'regtest', publicKey: 'aa'.repeat(32) }
const [one, shared, three] = [1, 2, 3].map(vout => ({ txid: '22'.repeat(32), vout }))
const wager = 'coinflip:beacon-order:v1:regtest:' + owner.publicKey + ':lane:elastic'
const lp = 'coinflip:beacon-liquidity:v1:regtest:pool:' + owner.publicKey

afterEach(() => localStorage.clear())

it('admits only one of two overlapping stale selections, without stranding the losing inputs', async () => {
  const write = (key: string, inputOutpoints: typeof one[]) =>
    claimPoolInputs(owner, inputOutpoints, () => localStorage.setItem(key, JSON.stringify({ stage: { inputOutpoints } })))
  const attempts = await Promise.allSettled([write(wager, [one, shared]), write(lp, [shared, three])])
  expect(attempts.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
  const free = await availablePoolInputs(owner)
  expect(free(shared)).toBe(false)
  expect(free(one)).not.toBe(free(three))
  expect(localStorage.length).toBe(1)
  await write(free(one) ? wager : lp, [free(one) ? one : three])
})

it('includes an unconfirmed cash release and isolates networks and wallets', async () => {
  localStorage.setItem(lp, JSON.stringify({ stage: { confirmed: true, inputOutpoints: [one] }, cashRelease: { inputOutpoints: [shared] } }))
  expect([one, shared].map(await availablePoolInputs(owner))).toEqual([true, false])
  localStorage.setItem(lp, JSON.stringify({ stage: { confirmed: 'false', inputOutpoints: [shared] } }))
  expect((await availablePoolInputs(owner))(shared)).toBe(false)
  expect((await availablePoolInputs({ ...owner, network: 'mutinynet' }))(shared)).toBe(true)
  expect((await availablePoolInputs({ ...owner, publicKey: 'bb'.repeat(32) }))(shared)).toBe(true)
  await expect(claimPoolInputs(owner, [one], () => { throw new Error('disk full') })).rejects.toThrow('disk full')
  expect((await availablePoolInputs(owner))(one)).toBe(true)
})
