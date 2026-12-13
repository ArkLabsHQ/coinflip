import { planMixedBatch } from 'arkade-coinflip/dist/beacon-scheduling.js'

const policy = { maxStakeBps: 2000 }
const first = { id: 'oldest', stakeSats: 50_000, exposureSats: 70_000 }
const second = { id: 'second', stakeSats: 40_000, exposureSats: 50_000 }
const queue = [first, second]

// The same five scenarios as MixedScheduling.tla, scaled to the production ceiling.
it.each([
  ['withdrawal limits exposure', 600_000, 500_000, [first], true],
  ['deposit limits capacity', 900_000, 940_000, [first], true],
  ['LP alone', 600_000, 970_000, [], true],
  ['compatible', 600_000, 700_000, queue, false],
  ['deposit expands exposure', 500_000, 600_000, queue, false],
] as const)('shares turns under repeated demand when %s', (_, before, after, expected, conflict) => {
  const keeper = {}
  const choose = (vault = 'primary') => planMixedBatch(keeper, vault, policy, queue, before, after)
  const mixed = { includeLiquidity: true, wagers: expected }
  // An unsuccessful plan must not change who gets the next opportunity.
  expect(choose()).toMatchObject(mixed)
  for (let i = 0; i < 3; i++) {
    const plan = choose()
    expect(plan).toMatchObject(mixed)
    plan.committed()
    expect(choose('other')).toMatchObject(mixed)
    expect(planMixedBatch({}, 'primary', policy, queue, before, after)).toMatchObject(mixed)
    const next = conflict ? { includeLiquidity: false, wagers: queue } : mixed
    expect(choose()).toMatchObject(next)
    const retry = choose()
    expect(retry).toMatchObject(next)
    retry.committed()
  }
})

it('preserves the protected wager turn across an empty scan and a standalone transfer', () => {
  const keeper = {}
  const choose = (candidates = queue, after?: number) =>
    planMixedBatch(keeper, 'vault', policy, candidates, 600_000, after)
  choose(queue, 500_000).committed()
  expect(choose([])).toMatchObject({ includeLiquidity: false, wagers: [] })
  choose([], 650_000).committed()
  expect(choose(queue, 500_000)).toMatchObject({ includeLiquidity: false, wagers: queue })
  const wagers = choose()
  expect(wagers).toMatchObject({ includeLiquidity: false, wagers: queue })
  wagers.committed()
  expect(choose(queue, 500_000)).toMatchObject({ includeLiquidity: true, wagers: [first] })
})

it('keeps the first eligible wager when the oldest no longer fits and never exceeds six slots', () => {
  const small = Array.from({ length: 10 }, (_, i) => ({ id: 's' + i, stakeSats: 500, exposureSats: 500 }))
  const keeper = {}
  const choose = () => planMixedBatch(keeper, 'vault', policy, [first, second, ...small], 600_000, 300_000)
  const mixed = choose()
  expect(mixed.wagers).toEqual([second, ...small.slice(0, 5)])
  mixed.committed()
  expect(choose()).toMatchObject({ includeLiquidity: false, wagers: [first, ...small.slice(0, 5)] })
})
