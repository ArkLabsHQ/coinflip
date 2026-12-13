import { compareFunding, planMixedBatch } from 'arkade-coinflip/dist/beacon-scheduling.js'

const policy = { maxStakeBps: 2000 }
const coin = (time: number, txid: string, vout = 0) => ({ createdAt: new Date(time), txid, vout })
const wager = (id: string, stakeSats: number, exposureSats: number, time: number) =>
  ({ id, stakeSats, exposureSats, order: { coin: coin(time, id) } })
const first = wager('a', 50_000, 70_000, 10)
const second = wager('c', 40_000, 50_000, 30)
const queue = [first, second]
const transfer = (navSats: number, time: number, id = 'b') => ({ navSats, lp: { coin: coin(time, id) } })

it.each([
  ['withdrawal limits exposure', 600_000, 500_000, [first], true],
  ['deposit limits capacity', 900_000, 940_000, [first], true],
  ['LP alone', 600_000, 970_000, [], true],
  ['compatible', 600_000, 700_000, queue, false],
  ['deposit expands exposure', 500_000, 600_000, queue, false],
] as const)('compares only competing orders when %s', (_, before, after, expected, conflict) => {
  const mixed = { includeLiquidity: true, wagers: expected }
  const ordinary = { includeLiquidity: false, wagers: queue }
  for (let i = 0; i < 3; i++) {
    expect(planMixedBatch(policy, queue, before, transfer(after, 5))).toEqual(mixed)
    expect(planMixedBatch(policy, queue, before, transfer(after, 40))).toEqual(conflict ? ordinary : mixed)
  }
})

it('allows a transfer between two wagers if the older wager still fits', () => {
  expect(planMixedBatch(policy, queue, 600_000, transfer(500_000, 20)))
    .toEqual({ includeLiquidity: true, wagers: [first] })
  expect(planMixedBatch(policy, queue, 600_000, transfer(970_000, 20)))
    .toEqual({ includeLiquidity: false, wagers: queue })
})

it('keeps priority after a restart, a missing queue and a rejected proposal', () => {
  const earlier = transfer(970_000, 5), later = transfer(970_000, 50)
  expect(planMixedBatch(policy, queue, 600_000, earlier)).toEqual({ includeLiquidity: true, wagers: [] })
  expect(planMixedBatch(policy, [], 600_000, later)).toEqual({ includeLiquidity: true, wagers: [] })
  for (let i = 0; i < 2; i++) {
    expect(planMixedBatch(policy, structuredClone(queue), 600_000, structuredClone(later)))
      .toEqual({ includeLiquidity: false, wagers: queue })
  }
  expect(planMixedBatch(policy, queue, 600_000)).toEqual({ includeLiquidity: false, wagers: queue })
})

it('uses the indexed outpoint for ties and ranks invalid timestamps last', () => {
  expect(planMixedBatch(policy, queue, 600_000, transfer(500_000, 30, 'b')).includeLiquidity).toBe(true)
  expect(planMixedBatch(policy, queue, 600_000, transfer(500_000, 30, 'd')).includeLiquidity).toBe(false)
  const points = [coin(NaN, 'a'), coin(10, 'b', 1), coin(10, 'a'), coin(10, 'b'), coin(0, 'b')]
  expect([...points].sort(compareFunding)).toEqual([points[2], points[3], points[1], points[0], points[4]])
})

it('keeps the first eligible wager when the oldest no longer fits and never exceeds six slots', () => {
  const small = Array.from({ length: 10 }, (_, i) => wager('s' + i, 500, 500, 40 + i))
  const candidates = [first, second, ...small]
  const mixed = planMixedBatch(policy, candidates, 600_000, transfer(300_000, 5))
  expect(mixed.wagers).toEqual([second, ...small.slice(0, 5)])
  expect(planMixedBatch(policy, candidates, 600_000, transfer(300_000, 20)).wagers)
    .toEqual([first, ...small.slice(0, 5)])
})
