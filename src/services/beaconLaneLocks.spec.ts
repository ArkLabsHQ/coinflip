import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { checkSavedWager, playTable, readTable, resumeTable } from './beaconTable'
import policy from './mutinynet.json'
import { readWagerHistory } from './wagerHistory'

const api = vi.hoisted(() => ({
  lane: 'primary', stageBeaconOrder: vi.fn(), recoverBeaconReceipt: vi.fn(), verifyFlipReceipt: vi.fn(),
  submitPoolWalletStage: vi.fn(),
}))
vi.mock('./arcadeLane', async original => ({
  ...await original<object>(), get poolId() { return api.lane },
}))
vi.mock('arkade-coinflip/beacon-vault', async original => ({ ...await original<object>(), ...api }))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', async original => ({
  ...await original<object>(), ...api, createPoolGameVault: vi.fn(), verifyPoolBootstrap: vi.fn(), readPoolSnapshot: vi.fn(),
}))
vi.mock('./beaconLiquidity', () => ({
  readLiquidityRequest: vi.fn(), pendingVaultLiquidity: vi.fn(), vaultLiquidityCoins: async () => ({ shareCoins: [], agingShareCoins: [], plainCoins: [], renewable: [] }),
}))

const main = 'coinflip:beacon-order:v1:regtest:' + 'aa'.repeat(32)
const east = main + ':lane:east'
const tab = () => ({
  network: { name: 'regtest' }, identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(170) },
  reserveVtxos: vi.fn(),
} as unknown as Wallet)
const order = (lane: string, confirmed = true) => ({
  descriptor: { network: 'regtest', controlAssetId: lane, beacon: { games: 2, admissionProof: 1 } },
  stage: { arkTxid: (lane === 'primary' ? '11' : '22').repeat(32), confirmed,
    inputOutpoints: [{ txid: (lane === 'primary' ? '33' : '44').repeat(32), vout: 0 }] },
})
const first = order('primary'), second = order('east')
const progress = () => {}

beforeEach(() => {
  vi.resetAllMocks()
  api.lane = 'primary'
  vi.stubGlobal('fetch', async () => Response.json({ descriptor: order(api.lane).descriptor, snapshot: {}, recent: [] }))
  vi.spyOn(arkade.Arkade, 'connect').mockResolvedValue({ dispose: vi.fn() } as unknown as arkade.Arkade)
  api.verifyFlipReceipt.mockReturnValue(true)
  api.stageBeaconOrder.mockImplementation(async (_wallet, _client, descriptor, _stake, _code, save) => {
    const { stage } = order(descriptor.controlAssetId)
    await save(stage)
    return stage.arkTxid
  })
  api.recoverBeaconReceipt.mockImplementation(async (_client, _descriptor, orderTxid) => ({ orderTxid }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('rechecks the approved deployment and unresolved batch before staging a wager', async () => {
  vi.stubGlobal('location', { hostname: policy.site })
  const wallet = { ...tab(), network: { name: 'mutinynet' } } as unknown as Wallet
  const pinned = { ...first.descriptor, network: 'mutinynet', operatorUrl: policy.operator, bootstrapTxid: policy.activations.primary }
  const state = { descriptor: pinned, snapshot: {}, recent: [] }
  const fetcher = vi.fn().mockImplementationOnce(async () => Response.json(state))
    .mockImplementationOnce(async () => Response.json({ ...state, descriptor: { ...pinned, bootstrapTxid: 'aa'.repeat(32) } }))
    .mockImplementationOnce(async () => Response.json({ ...state, rejectedBatch: { txid: 'aa'.repeat(32), round: 34_757_129 } }))
    .mockImplementationOnce(async () => Response.json({ ...state, descriptor: { ...pinned, beacon: { games: 2 } } }))
  vi.stubGlobal('fetch', fetcher)
  await readTable(wallet)
  await expect(playTable(wallet, 500, 'heads', progress)).rejects.toThrow('Pool changed')
  await expect(playTable(wallet, 500, 'heads', progress)).rejects.toThrow('are paused')
  expect(await readTable(wallet)).toMatchObject({ admissionPause: 'recovery-only' })
  await expect(playTable(wallet, 500, 'heads', progress)).rejects.toThrow('are paused')
  expect(fetcher).toHaveBeenCalledTimes(4)
  expect(api.stageBeaconOrder).not.toHaveBeenCalled()
})

it('shows saved wagers before public reads, bounds stalled reads and ignores late replies', async () => {
  vi.useFakeTimers()
  const wallet = tab(), slow = Promise.withResolvers<Response>(), next = Promise.withResolvers<Response>()
  localStorage.setItem(main, JSON.stringify(first))
  localStorage.setItem(main + ':vault', JSON.stringify(first.descriptor))
  const fetcher = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(next.promise)
  vi.stubGlobal('fetch', fetcher)
  const early = vi.fn()
  try {
    const blocked = readTable(wallet, early)
    await vi.advanceTimersByTimeAsync(0)
    expect(early).toHaveBeenCalledWith(expect.objectContaining({
      available: false, pending: first.stage.arkTxid, admissionPause: 'recovery-only', missingSnapshot: 'recovering',
    }))
    await vi.advanceTimersByTimeAsync(8000)
    await expect(blocked).resolves.toMatchObject({ available: false, pending: first.stage.arkTxid })
    const secondRead = readTable(wallet)
    await vi.advanceTimersByTimeAsync(8000)
    await expect(secondRead).resolves.toMatchObject({ pending: first.stage.arkTxid })
    await expect(readTable(wallet)).resolves.toMatchObject({ pending: first.stage.arkTxid })
    expect(fetcher).toHaveBeenCalledTimes(2)
    const reply = () => Response.json({ descriptor: { ...first.descriptor, name: 'late' }, snapshot: {}, recent: [] })
    slow.resolve(reply())
    next.resolve(reply())
    await vi.advanceTimersByTimeAsync(0)
    expect(localStorage.getItem(main + ':vault:' + first.descriptor.controlAssetId)).toBeNull()
    expect(localStorage.getItem(main + ':vault')).toBe(JSON.stringify(first.descriptor))
    expect(localStorage.getItem(main)).toBe(JSON.stringify(first))
    expect(api.stageBeaconOrder).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

function installLocks() {
  const active = new Set<string>()
  vi.stubGlobal('navigator', { locks: { request: async (name: string, _opts: LockOptions, run: LockGrantedCallback<unknown>) => {
    if (active.has(name)) return run(null)
    active.add(name)
    try { return await run({ name, mode: 'exclusive' }) } finally { active.delete(name) }
  } } })
  return active
}

it.each(['play', 'resume', 'fallback'])('isolates a held confirmed receipt from another vault (%s)', async mode => {
  const locks = mode === 'fallback' ? undefined : installLocks()
  const a = tab(), b = tab()
  await readTable(a)
  const waiting = Promise.withResolvers<void>(), held = Promise.withResolvers<'refunded'>()
  api.recoverBeaconReceipt.mockImplementationOnce(() => { waiting.resolve(); return held.promise })
  if (mode === 'resume') localStorage.setItem(main, JSON.stringify(first))
  const pending = mode === 'resume' ? resumeTable(a, progress, first.stage.arkTxid) : playTable(a, 500, 0, progress)
  const done = pending.catch(error => error.message)
  try {
    await waiting.promise
    expect(localStorage.getItem(main)).toBe(JSON.stringify(first))
    await expect(resumeTable(tab(), progress, first.stage.arkTxid)).rejects.toThrow(/another tab|in progress/)
    api.lane = 'east'
    await readTable(b)
    expect(await playTable(b, 500, 0, progress)).toEqual({ orderTxid: second.stage.arkTxid })
    expect(locks?.has(main)).not.toBe(true)
    expect(localStorage.getItem(main)).toBe(JSON.stringify(first))
    expect(localStorage.getItem(east)).toBeNull()
    expect(readWagerHistory(east)).toEqual([second.stage.arkTxid])
    expect(readWagerHistory(main)).toEqual([])
    expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
  } finally { held.resolve('refunded'); await done }
  expect(localStorage.getItem(main)).toBeNull()
  expect(readWagerHistory(main)).toEqual([first.stage.arkTxid])
  expect(locks?.size ?? 0).toBe(0)
})

it('allows a disjoint wager and a confirmed receipt while a different wager resumes', async () => {
  const locks = installLocks()
  const waiting = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
  localStorage.setItem(main, JSON.stringify(order('primary', false)))
  api.submitPoolWalletStage.mockImplementationOnce(async (_wallet, _stage, save) => {
    waiting.resolve()
    await held.promise
    await save(first.stage)
    return first.stage
  })
  const pending = resumeTable(tab(), progress, first.stage.arkTxid)
  try {
    await waiting.promise
    expect(locks.has(main + ':journal')).toBe(true)
    api.lane = 'east'
    const b = tab()
    await readTable(b)
    expect(await playTable(b, 500, 0, progress)).toEqual({ orderTxid: second.stage.arkTxid })
    expect(api.stageBeaconOrder).toHaveBeenCalledOnce()
    expect(localStorage.getItem(main)).toEqual(JSON.stringify(order('primary', false)))
    localStorage.setItem(east, JSON.stringify(second))
    expect(await checkSavedWager(b, () => true)).toBe('done')
    expect(readWagerHistory(east)).toEqual([second.stage.arkTxid])
    expect(locks.has(main + ':journal')).toBe(true)
  } finally { held.resolve(); await pending }
  expect(api.submitPoolWalletStage).toHaveBeenCalledOnce()
  expect(locks.size).toBe(0)
})

it('rejects the exact reserved coin after a tab exits, even with a stale SDK selection', async () => {
  localStorage.setItem(main, JSON.stringify(order('primary', false)))
  api.lane = 'east'
  const b = tab()
  await readTable(b)
  const send = vi.fn()
  api.stageBeaconOrder.mockImplementationOnce(async (_wallet, _client, _descriptor, _stake, _code, save, _ttl, _check, available) => {
    expect(available(first.stage.inputOutpoints[0])).toBe(false)
    expect(available(second.stage.inputOutpoints[0])).toBe(true)
    await save({ ...second.stage, inputOutpoints: [...second.stage.inputOutpoints, ...first.stage.inputOutpoints] })
    send()
  })
  await expect(playTable(b, 500, 0, progress)).rejects.toThrow(/reserved/)
  expect(send).not.toHaveBeenCalled()
  expect(localStorage.getItem(east)).toBeNull()
  expect(localStorage.getItem(main)).toBe(JSON.stringify(order('primary', false)))
})

it('rejects a resume click on a wager replaced by another tab before connecting', async () => {
  const replacement = { ...first, stage: { ...second.stage, confirmed: false } }
  localStorage.setItem(main, JSON.stringify(replacement))
  await expect(resumeTable(tab(), progress, first.stage.arkTxid)).rejects.toThrow('saved wager changed')
  expect(arkade.Arkade.connect).not.toHaveBeenCalled()
  expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
  expect(localStorage.getItem(main)).toEqual(JSON.stringify(replacement))
})

it('never deletes a replacement journal when an old foreground read resolves', async () => {
  localStorage.setItem(main, JSON.stringify(first))
  api.recoverBeaconReceipt.mockImplementationOnce(async () => {
    localStorage.setItem(main, JSON.stringify(second))
    return { orderTxid: first.stage.arkTxid }
  })
  await expect(resumeTable(tab(), progress, first.stage.arkTxid)).rejects.toThrow(/changed/)
  expect(localStorage.getItem(main)).toBe(JSON.stringify(second))
  expect(readWagerHistory(main)).toEqual([])
})
