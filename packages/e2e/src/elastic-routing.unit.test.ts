import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip'
import { elasticDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import { directRouting } from 'arkade-coinflip-server/dist/beacon/direct-routing.js'
import { ElasticControl } from 'arkade-coinflip-server/dist/beacon/elastic-control.js'
import type { BeaconPublicState, BeaconService } from 'arkade-coinflip-server/dist/beacon/service.js'

const hot = [true, true, true, true]
const cold = [true, true, false, false]
const [bank, ...games] = elasticDescriptors({
  controlAssetId: 'aa'.repeat(32) + '0000', shareAssetId: 'aa'.repeat(32) + '0100',
  bootstrapTxid: 'bb'.repeat(32), maxStakeBps: 2000, minHouseEdgeBps: 100,
  beacon: { games: 2, elasticDirect: 1, pairedDirect: 1, fastSettlement: 1, directAdmission: 1,
    drand: 'evmnet', atomicLiquidity: 1, admissionProof: 1 },
} as PoolGameDescriptor)

function controller() {
  let saved: boolean[] | undefined
  const load = jest.fn(async () => saved?.slice())
  const save = jest.fn(async (policy?: boolean[]) => { saved = policy?.slice() })
  const wake = jest.fn()
  const restart = () => new ElasticControl(load, save, wake).ready()
  return { load, save, wake, restart }
}

beforeEach(() => { jest.useFakeTimers() })
afterEach(() => { jest.useRealTimers() })

it('contracts after ten idle minutes and requests one split cycle on renewed demand', async () => {
  const { restart, wake, save } = controller()
  const control = await restart()
  jest.advanceTimersByTime(599_999)
  expect(control.targets()).toEqual(hot)
  jest.advanceTimersByTime(1)
  expect(control.targets()).toEqual(cold)
  control.used()
  control.used()
  expect(control.targets()).toEqual(hot)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(save).not.toHaveBeenCalled()
  jest.advanceTimersByTime(600_000)
  expect(control.targets()).toEqual(cold)
})

it('persists manual slots across restarts and leaves them unchanged if a write fails', async () => {
  const { restart, save, wake } = controller()
  await (await restart()).change('close', 1)
  const control = await restart()
  jest.advanceTimersByTime(600_000)
  control.used()
  const manual = { auto: false, desired: [true, false, true, true] }
  expect(control.status()).toMatchObject(manual)
  save.mockRejectedValueOnce(new Error('storage offline'))
  await expect(control.change('open', 1)).rejects.toThrow('storage offline')
  expect(control.status()).toMatchObject(manual)
  expect(wake).toHaveBeenCalledTimes(1)
  await control.change('auto', undefined)
  expect((await restart()).status()).toMatchObject({ auto: true, desired: hot })
})

function router(control: ElasticControl) {
  function pool(descriptor: PoolGameDescriptor, lane: number) {
    const view: BeaconPublicState = {
      descriptor, status: 'ready', recent: [],
      snapshot: { phase: 'idle', navSats: '10000', readyForOperations: true,
        outpoint: { txid: (lane + 2).toString().repeat(64), vout: lane < 0 ? 0 : 1 } } as PoolGameSnapshot,
    }
    return {
      view, state: jest.fn(async () => view), descriptor: async () => descriptor,
      canRouteDirect: async () => control.allows(lane), activity: jest.fn(), receipt: jest.fn(), retirement: jest.fn(),
    }
  }
  const slots = games.map(pool)
  const routes = directRouting(pool(bank, -1), undefined, slots as unknown as BeaconService[])
  return { slots, routes, choose: () => routes.choose(500, 0) }
}

it('rotates four concurrent hints, blocks all during an LP drain and resumes only enabled slots', async () => {
  const control = await controller().restart()
  const { choose, routes } = router(control)
  const hints = await Promise.all(games.map(choose))
  expect(new Set(hints)).toEqual(new Set(games.map(game => game.controlAssetId)))
  await expect(routes.admissionPool(bank.controlAssetId)).resolves.toBeUndefined()
  await control.change('close', 1)
  control.drain(true)
  jest.advanceTimersByTime(14_999)
  await expect(choose()).resolves.toBeUndefined()
  jest.advanceTimersByTime(1)
  await expect(choose()).resolves.toBe(games[0].controlAssetId)
  control.drain(true)
  control.drain(false)
  await expect(choose()).resolves.toBe(games[2].controlAssetId)
})

it('routes around failed, stalled and parked slots without redirecting a signed admission', async () => {
  const { slots, routes, choose } = router(await controller().restart())
  slots[0].state.mockRejectedValue(new Error('index unavailable'))
  slots[1].state.mockImplementation(() => new Promise<BeaconPublicState>(() => {}))
  slots[2].view.snapshot!.navSats = '0'
  const hint = choose()
  await jest.advanceTimersByTimeAsync(4000)
  await expect(hint).resolves.toBe(games[3].controlAssetId)
  await expect(routes.admissionPool(games[0].controlAssetId)).resolves.toBe(slots[0])
  await expect(routes.admissionPool(bank.shareAssetId)).resolves.toBeUndefined()
})
