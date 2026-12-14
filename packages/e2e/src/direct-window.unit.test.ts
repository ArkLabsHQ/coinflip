import { directFundingWindow } from 'arkade-coinflip/dist/direct-wager.js'
import { futureBeaconRound, timeOfBeaconRound } from 'arkade-coinflip/dist/beacon-market.js'

it('shortens only an eligible draw and preserves every round boundary and input lifetime', () => {
  const start = timeOfBeaconRound(5100000, 'evmnet') * 1000
  let earlier = 0
  for (let ms = 0; ms < 3000; ms++) {
    const now = start + ms
    const old = futureBeaconRound(Math.floor(now / 1000), 3, 'evmnet')
    const normal = directFundingWindow(now, 44)
    if (normal.round !== old) throw new Error('Changed default window at ' + ms)
    const fast = directFundingWindow(now, 44, 1000)
    const ahead = fast.expires * 1000 - now
    if (ahead <= 2250 || ahead > 5250 || fast.minExpiryMs !== (fast.expires + 104) * 1000 ||
      fast.round > normal.round || fast.round < normal.round - 1) throw new Error('Invalid fast window at ' + ms)
    if (fast.round < normal.round) earlier++
  }
  expect(earlier).toBe(750)
  for (const delay of [1001, -1, NaN, Infinity]) {
    expect(directFundingWindow(start, 44, delay)).toEqual(directFundingWindow(start, 44))
  }
})
