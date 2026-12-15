import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { checkSavedWager, depositTable, playTable, readTable, resumeTable, savedWagerIds, withdrawTable } from './beaconTable'
import policy from './mutinynet.json'
import { readWagerHistory, rememberWager } from './wagerHistory'
import { projectTable } from './beaconMarket'
import { tableWagerEquity } from './arcadeOdds'
import { readElasticPoolSnapshots, readPairedPoolSnapshots, type PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'

const api = vi.hoisted(() => ({
  lane: 'primary', stageBeaconOrder: vi.fn(), recoverBeaconReceipt: vi.fn(), verifyFlipReceipt: vi.fn(),
  submitPoolWalletStage: vi.fn(), stageDirectWager: vi.fn(), confirmDirectAdmission: vi.fn(), queueVaultLiquidity: vi.fn(),
}))
vi.mock('./directAdmission', async original => ({
  ...await original<object>(), confirmDirectAdmission: api.confirmDirectAdmission,
}))
vi.mock('arkade-coinflip/dist/direct-wager.js', async original => ({
  ...await original<object>(), stageDirectWager: api.stageDirectWager,
  directWalletScript: () => ({ pkScript: new Uint8Array(34) }),
}))
vi.mock('./arcadeLane', async original => ({
  ...await original<object>(), get poolId() { return api.lane },
  get hostedArcade() { return globalThis.location?.hostname === policy.site },
  get archivedPool() { return api.lane === 'paired' && globalThis.location?.hostname === policy.site },
}))
vi.mock('arkade-coinflip/beacon-vault', async original => ({
  ...await original<object>(), ...api,
  createBeaconReceiptReader: (client: unknown) => (...args: unknown[]) => api.recoverBeaconReceipt(client, ...args),
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', async original => ({
  ...await original<object>(), ...api, createPoolGameVault: vi.fn(), verifyPoolBootstrap: vi.fn(), readPoolSnapshot: vi.fn(), readPairedPoolSnapshots: vi.fn(),
  readElasticPoolSnapshots: vi.fn(), poolInputPolicy: () => ({ minTTL: 6000 }),
}))
vi.mock('./beaconLiquidity', () => ({
  queueVaultLiquidity: api.queueVaultLiquidity,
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

// Captured from the first evmnet activation on MutinyNet. The order fixes roll 0 in slot 0.
const drawRound = 23225211
const signature = '02b338055e58aa37fb4e36798dde01c2d662e711f9461b64c6d83384b377ad1d1ef32a8d559294e0983b0d9a0a7f912aa3d5c970d41310c7010f14a1ba4639e4'
const ticketHex = '4d3f020effb61cf7f8eedbdddb9c04df5bece03e19974c30d6624e771b3435f9f401000000c70b1f6b007805d34ddd326157958eec3fc817b601'

function pairedState() {
  const genesis = 'ac'.repeat(32)
  const descriptor = { ...first.descriptor, version: 1, name: 'Direct', operatorUrl: 'http://localhost:7070',
    controlAssetId: genesis + '0000', shareAssetId: genesis + '0100', operatorPubkey: 'ab'.repeat(32),
    operatorPayoutPkScript: '5120' + 'ab'.repeat(32), operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
    network: 'regtest', bootstrapTxid: 'af'.repeat(32), checkpointPsbts: ['', ''] as [string, string],
    beacon: { games: 2, pairedDirect: 1, drand: 'evmnet', atomicLiquidity: 1, directAdmission: 1, admissionProof: 1,
      depositFeeBps: 50, withdrawalFeeBps: 75 },
  } as const
  const snapshot = { outpoint: { txid: 'bf'.repeat(32), vout: 0 }, navSats: '50000', supply: '90000000000',
    phase: 'idle', valueSats: '50330', readyForOperations: true, expiresAt: null, expiresAtHeight: null,
    admissionClosesAt: null, rescueOpensAt: null, requiredLifetimeSeconds: 6000, recoveryMarginSeconds: 2400 } as const
  return {
    descriptor, snapshot, recent: [],
    peer: { descriptor: { ...descriptor, controlAssetId: genesis + '0200' },
      snapshot: { ...snapshot, outpoint: { txid: 'df'.repeat(32), vout: 2 }, navSats: '40000', valueSats: '40330' }, recent: [] },
  }
}

function elasticState() {
  const { descriptor, snapshot } = pairedState()
  const bank = { ...descriptor, beacon: { ...descriptor.beacon, elasticDirect: 1, fastSettlement: 1 } } as const
  const game = (i: number, cash: number) => ({
    descriptor: { ...bank, controlAssetId: bank.shareAssetId.slice(0, 64) + '0' + (i + 2) + '00' },
    snapshot: { ...snapshot, navSats: String(cash), supply: '1000', valueSats: String(cash + 330),
      outpoint: cash ? { txid: (i + 1).toString().repeat(64), vout: 1 } : { txid: bank.bootstrapTxid, vout: i + 2 } } as PoolGameSnapshot,
    recent: [],
  })
  return { descriptor: bank, snapshot: { ...snapshot, activeCount: 3 }, recent: [],
    games: [game(0, 15_000), game(1, 0), game(2, 20_000), game(3, 5_000)] }
}

function elasticWallet(state: ReturnType<typeof elasticState>) {
  api.lane = 'elastic'
  const wallet = Object.assign(tab(), { getOperatorInfo: async () => ({ unilateralExitDelay: 512n }) })
  vi.mocked(readElasticPoolSnapshots).mockResolvedValue([state.snapshot, state.games[0].snapshot, state.games[1].snapshot,
    state.games[2].snapshot, state.games[3].snapshot])
  vi.stubGlobal('fetch', async () => Response.json(state))
  return wallet
}

it('prices all four games and bank once, but only accepts wagers on ready nonparked games', () => {
  const state = elasticState()
  const table = projectTable(state)
  expect(table).toMatchObject({ bankCashSats: 50_000, navSats: 90_000, supply: 90_000_000_000n,
    activeCount: 3, liquidityReady: true, finalWithdrawalReady: true, cashOnlyReady: false,
    wagerNavSats: [15_000, 20_000, 5_000], maxStakeSats: 4_000 })
  expect(table.poolEvidence?.gameSnapshots).toEqual(state.games.map(game => game.snapshot))
  expect(table.games?.map(game => game.renewal?.vout)).toEqual([1, 3, 1, 1])
  state.games[1].snapshot.readyForOperations = false
  expect(projectTable(state)).toMatchObject({ liquidityReady: true, finalWithdrawalReady: false })
  state.games[2].snapshot.readyForOperations = false
  expect(projectTable(state)).toMatchObject({ available: true, liquidityReady: false, cashOnlyReady: true,
    navSats: 90_000, maxStakeSats: 3_000, wagerNavSats: [15_000, 5_000] })
})

it('fails closed on unpinned elastic activation and rejects substituted controls or stale counts for equity', () => {
  const state = elasticState()
  state.games[2].descriptor = state.games[0].descriptor
  expect(projectTable(state)).toMatchObject({ available: true, maxStakeSats: 3_000, navSats: 0,
    liquidityReady: false, missingSnapshot: 'indexing' })
  const changed = elasticState()
  changed.snapshot.activeCount = 2
  expect(projectTable(changed).poolEvidence).toBeUndefined()
  vi.stubGlobal('location', { hostname: policy.site })
  const forged = { ...state, descriptor: { ...state.descriptor, network: 'mutinynet', operatorUrl: policy.operator,
    bootstrapTxid: policy.activations.paired } }
  for (const id of ['paired', 'elastic']) expect(projectTable(forged, forged.snapshot, undefined, id).available).toBe(false)
})

it('uses only indexed game snapshots and rejects routing to the bank', async () => {
  const state = elasticState(), wallet = elasticWallet(state)
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/route')
    ? Response.json({ controlAssetId: state.descriptor.controlAssetId }) : Response.json(state))
  vi.mocked(readElasticPoolSnapshots).mockResolvedValueOnce([state.snapshot, state.games[0].snapshot, state.games[1].snapshot,
    undefined, state.games[3].snapshot])
  expect(await readTable(wallet)).toMatchObject({ available: true, navSats: 0, liquidityReady: false, wagerNavSats: [15_000, 5_000] })
  await expect(playTable(wallet, 500, 'heads', progress)).rejects.toThrow('selected vault changed')
  expect(api.stageDirectWager).not.toHaveBeenCalled()
})

it('routes directly to the fourth game with its own immutable control and shared policy', async () => {
  const state = elasticState(), wallet = elasticWallet(state)
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/route')
    ? Response.json({ controlAssetId: state.games[3].descriptor.controlAssetId }) : Response.json(state))
  api.stageDirectWager.mockRejectedValueOnce(new Error('stop before signing'))
  await readTable(wallet)
  await expect(playTable(wallet, 500, 'heads', progress)).rejects.toThrow('stop before signing')
  expect(api.stageDirectWager.mock.calls[0][2]).toEqual(state.games[3].descriptor)
})

it('requires explicit partial cash-only consent while a game cannot be merged', async () => {
  const state = elasticState(), wallet = elasticWallet(state)
  const lot = { txid: '22'.repeat(32), vout: 1 }
  state.games[0].snapshot.readyForOperations = false
  const table = await readTable(wallet)
  await expect(depositTable(wallet, 1000, 500n)).rejects.toThrow('Refresh')
  await expect(withdrawTable(wallet, table.supply / 2n, 24000n, lot)).rejects.toThrow('Refresh')
  await expect(withdrawTable(wallet, table.supply, 24000n, lot, true)).rejects.toThrow('Refresh')
  expect(api.queueVaultLiquidity).not.toHaveBeenCalled()
  await withdrawTable(wallet, table.supply / 2n, 24000n, lot, true)
  expect(api.queueVaultLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, expect.anything(), state.descriptor, 'withdraw',
    table.supply / 2n, 24000n, lot, true)
  state.games[0].snapshot.readyForOperations = true
  await expect(withdrawTable(wallet, table.supply / 2n, 24000n, lot, true)).rejects.toThrow('Refresh')
})

it('keeps the other vault open when a draw stalls and prices shares from both vaults', () => {
  const state = pairedState()
  const paused = {
    ...state, status: 'paused' as const, admissionPause: 'unsupported-proof' as const,
  }
  const table = projectTable(paused)
  expect(table).toMatchObject({
    available: true, busy: false, navSats: 90_000, supply: 90_000_000_000n, maxStakeSats: 8_000,
    poolEvidence: { peerSnapshot: { outpoint: state.peer.snapshot.outpoint } },
  })
  expect(table.admissionPause).toBeUndefined()
  expect(tableWagerEquity(table, 2)).toBe(40_000)
  const mismatch = projectTable({ ...paused, peer: { ...paused.peer, snapshot: { ...paused.peer.snapshot, supply: '1' } } })
  expect(mismatch).toMatchObject({ available: true, liquidityReady: false, missingSnapshot: 'indexing', navSats: 0 })
  expect(mismatch.poolEvidence).toBeUndefined()
})

it('keeps paired history in the new table without resuming or migrating the old wager', async () => {
  vi.stubGlobal('location', { hostname: policy.site })
  api.lane = 'elastic'
  const wallet = { ...tab(), network: { name: 'mutinynet' } } as unknown as Wallet
  const base = main.replace('regtest', 'mutinynet')
  const old = base + ':lane:paired'
  localStorage.setItem(old, JSON.stringify(second))
  rememberWager(old, first.stage.arkTxid)
  rememberWager(base + ':lane:elastic', 'cd'.repeat(32))
  expect((await savedWagerIds(wallet)).ids).toEqual(['cd'.repeat(32), first.stage.arkTxid])
  await expect(resumeTable(wallet, progress, second.stage.arkTxid)).rejects.toThrow('No pending wager')
  expect(localStorage.getItem(old)).toBe(JSON.stringify(second))
  expect(api.confirmDirectAdmission).not.toHaveBeenCalled()
  expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
})

it('allows only pinned withdrawals on the retired MutinyNet pair even if the server advertises it as ready', async () => {
  vi.stubGlobal('location', { hostname: policy.site })
  api.lane = 'paired'
  const wallet = Object.assign(tab(), { network: { name: 'mutinynet' }, getOperatorInfo: async () => ({ unilateralExitDelay: 512n }) })
  const { descriptor, snapshot, peer } = pairedState()
  const paired = { ...descriptor, network: 'mutinynet', operatorUrl: policy.operator, bootstrapTxid: policy.activations.paired,
    controlAssetId: policy.shareAssets.paired.slice(0, 64) + '0000', shareAssetId: policy.shareAssets.paired }
  const state = { descriptor: paired, snapshot, recent: [],
    peer: { ...peer, descriptor: { ...paired, controlAssetId: paired.shareAssetId.slice(0, 64) + '0200' } } }
  vi.mocked(readPairedPoolSnapshots).mockResolvedValue([snapshot, peer.snapshot])
  vi.stubGlobal('fetch', async () => Response.json(state))
  expect(await readTable(wallet)).toMatchObject({ admissionPause: 'recovery-only', available: false, liquidityReady: true })
  await expect(playTable(wallet, 500, 'heads', progress)).rejects.toThrow('paused')
  await expect(depositTable(wallet, 5000, 1n)).rejects.toThrow('paused')
  expect(api.stageDirectWager).not.toHaveBeenCalled()
  expect(api.queueVaultLiquidity).not.toHaveBeenCalled()
  const lot = { txid: 'af'.repeat(32), vout: 1 }
  const paused = { status: 'paused', admissionPause: 'recovery-only' }
  vi.stubGlobal('fetch', async () => Response.json({ ...state, ...paused, withdrawalsOnly: true, peer: { ...state.peer, ...paused } }))
  await withdrawTable(wallet, 500_000_000n, 490n, lot)
  expect(api.queueVaultLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, expect.anything(), paired, 'withdraw', 500_000_000n, 490n, lot, undefined)
  vi.stubGlobal('fetch', async () => Response.json({ ...state, descriptor: { ...paired, bootstrapTxid: policy.activations.elastic } }))
  await expect(withdrawTable(wallet, 500_000_000n, 490n, lot)).rejects.toThrow('Pool changed')
  expect(api.queueVaultLiquidity).toHaveBeenCalledTimes(1)
})

it.each(['peer', 'unrelated'])('requires the routing response to belong to the selected pair (%s)', async mode => {
  const state = pairedState()
  const getOperatorInfo = vi.fn(async () => ({ unilateralExitDelay: 512n }))
  const wallet = Object.assign(tab(), { getOperatorInfo })
  vi.spyOn(Date, 'now').mockReturnValue(1797196706000)
  vi.mocked(readPairedPoolSnapshots).mockResolvedValue([state.snapshot!, state.peer.snapshot!])
  const routes = vi.fn<(options: RequestInit) => Response>()
    .mockImplementation(() => Response.json({
      controlAssetId: mode === 'peer' ? state.peer.descriptor.controlAssetId : 'dc'.repeat(34),
    }))
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/route')) return routes(options)
    if (url.endsWith('/api/beacon')) return Response.json(state)
    return Response.json({ round: drawRound, signature })
  })
  const admitted = Promise.withResolvers<string>()
  api.confirmDirectAdmission.mockReturnValueOnce(admitted.promise)
  api.stageDirectWager.mockImplementation(async (_wallet, _client, descriptor, _stake, _code, save) => {
    expect(descriptor).toEqual(state.peer.descriptor)
    const stage = { ...first.stage, confirmed: false, submitted: false, direct: { round: drawRound, ticketHex } }
    await save(stage)
    return stage
  })
  await readTable(wallet)
  expect(getOperatorInfo).toHaveBeenCalledExactlyOnceWith({ requireLive: true })
  expect(arkade.Arkade.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    arkade: { getInfo: expect.any(Function) },
  }))
  const result = playTable(wallet, 500, 'heads', progress)
  if (mode === 'unrelated') {
    await expect(result).rejects.toThrow('selected vault changed')
    expect(api.stageDirectWager).not.toHaveBeenCalled()
    expect(localStorage.getItem(main)).toBeNull()
  } else {
    await vi.waitFor(() => expect(api.confirmDirectAdmission).toHaveBeenCalledOnce())
    expect(JSON.parse(localStorage.getItem(main)!).descriptor).toEqual(state.peer.descriptor)
    admitted.resolve('confirmed')
    api.recoverBeaconReceipt.mockResolvedValueOnce({ orderTxid: first.stage.arkTxid, drand: 'evmnet' })
    await expect(result).resolves.toMatchObject({ orderTxid: first.stage.arkTxid })
    expect(api.recoverBeaconReceipt.mock.calls[0][1]).toEqual(state.peer.descriptor)
    expect(readWagerHistory(main)).toEqual([first.stage.arkTxid])
  }
  expect(routes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    method: 'POST', body: JSON.stringify({ stakeSats: 500, code: 0 }),
  }))
})

it.each(['confirmed', 'declined'])('overlaps a Direct proof with submission and only reveals after indexed admission (%s)', async mode => {
  const descriptor = { ...first.descriptor, minHouseEdgeBps: 100,
    beacon: { ...first.descriptor.beacon, drand: 'evmnet', atomicLiquidity: 1, directAdmission: 1 } }
  const wallet = Object.assign(tab(), { getOperatorInfo: async () => ({ unilateralExitDelay: 512n }) })
  const admitted = Promise.withResolvers<string>(), payout = Promise.withResolvers<object>()
  const drawRequest = vi.fn(() => Response.json({ round: drawRound, signature }))
  vi.spyOn(Date, 'now').mockReturnValue(1797196706000)
  vi.stubGlobal('fetch', async (url: string) => String(url).includes('/api/beacon')
    ? Response.json({ descriptor, snapshot: {}, recent: [] }) : drawRequest())
  api.stageDirectWager.mockImplementation(async (_wallet, _client, _descriptor, _stake, _code, save) => {
    const stage = { ...first.stage, confirmed: false, submitted: false, direct: { round: drawRound, ticketHex } }
    await save(stage)
    return stage
  })
  api.confirmDirectAdmission.mockReturnValue(admitted.promise)
  api.recoverBeaconReceipt.mockReturnValue(payout.promise)
  await readTable(wallet)
  const report = vi.fn()
  const result = playTable(wallet, 500, 'heads', report)
  const previews = () => report.mock.calls.flatMap(([, draw]) => draw ? [draw] : [])
  await vi.waitFor(() => expect(drawRequest).toHaveBeenCalled())
  expect(previews()).toEqual([])
  expect(api.recoverBeaconReceipt).not.toHaveBeenCalled()
  admitted.resolve(mode)
  if (mode === 'declined') {
    await expect(result).rejects.toThrow('not admitted')
    expect(previews()).toEqual([])
    expect(localStorage.getItem(main)).toBeNull()
    return
  }
  await vi.waitFor(() => expect(previews()).toEqual([{
    orderTxid: first.stage.arkTxid, code: 0, stakeSats: 500, round: drawRound, roll: 0, payoutSats: 990,
  }]))
  expect(readWagerHistory(main)).toEqual([])
  payout.resolve({ orderTxid: first.stage.arkTxid, drand: 'evmnet' })
  await result
  expect(localStorage.getItem(main)).toBeNull()
})

it.each(['verified', 'signed', 'settling', 'wrong round', 'different stake'])('previews only the indexed ticket with a valid evmnet proof (%s)', async mode => {
  const descriptor = { ...first.descriptor, minHouseEdgeBps: 100, beacon: { ...first.descriptor.beacon, drand: 'evmnet' } }
  const raw = JSON.stringify({ descriptor, stage: first.stage })
  localStorage.setItem(main, raw)
  vi.spyOn(Date, 'now').mockReturnValue(1797196706000)
  const orderTxid = first.stage.arkTxid
  const admission = { orderTxid, drand: 'evmnet', round: drawRound, slot: 0, code: 0, stakeSats: mode === 'different stake' ? 501 : 500 }
  vi.stubGlobal('fetch', async () => Response.json({ round: mode === 'wrong round' ? drawRound + 1 : drawRound, signature }))
  const report = vi.fn()
  api.recoverBeaconReceipt.mockImplementationOnce(async (_client, _descriptor, _order, notify) => {
    notify({ phase: mode === 'signed' ? 'accepted' : mode === 'settling' ? 'verifying' : 'admitted', round: drawRound, admission, ticketHex })
  }).mockImplementationOnce(async () => {
    expect(localStorage.getItem(main)).toBe(raw)
    expect(readWagerHistory(main)).toEqual([])
    return { orderTxid, drand: 'evmnet' }
  })
  await resumeTable(tab(), report, orderTxid)
  const draws = report.mock.calls.flatMap(([, draw]) => draw ? [draw] : [])
  expect(draws).toEqual(['verified', 'signed', 'settling'].includes(mode)
    ? [{ code: 0, roll: 0, orderTxid, round: drawRound, stakeSats: 500, payoutSats: 990 }] : [])
  expect(localStorage.getItem(main)).toBeNull()
})

it.each(['recovers', 'still offline', 'receipt first'])('retries a missed draw once without delaying the receipt (%s)', async mode => {
  vi.useFakeTimers({ now: 1797196706000 })
  const descriptor = { ...first.descriptor, minHouseEdgeBps: 100, beacon: { ...first.descriptor.beacon, drand: 'evmnet' } }
  const raw = JSON.stringify({ descriptor, stage: first.stage })
  const orderTxid = first.stage.arkTxid
  const admission = { orderTxid, drand: 'evmnet', round: drawRound, slot: 0, code: 0, stakeSats: 500 }
  localStorage.setItem(main, raw)
  let online = false, paid = false
  const fetcher = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async () =>
    online ? Response.json({ round: drawRound, signature }) : new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', fetcher)
  const report = vi.fn()
  api.recoverBeaconReceipt.mockImplementation(async (_client, _descriptor, _order, notify) => {
    if (paid) return { orderTxid, drand: 'evmnet' }
    notify({ phase: 'admitted', round: drawRound, admission, ticketHex })
  })
  try {
    const result = resumeTable(tab(), report, orderTxid)
    await vi.advanceTimersByTimeAsync(0)
    const firstRequests = fetcher.mock.calls.length
    online = mode !== 'still offline'
    paid = mode === 'receipt first'
    await vi.advanceTimersByTimeAsync(3_000)
    const journal = localStorage.getItem(main)
    paid = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toEqual({ orderTxid, drand: 'evmnet' })
    expect(firstRequests).toBeGreaterThan(0)
    expect(fetcher).toHaveBeenCalledTimes(firstRequests * (mode === 'receipt first' ? 1 : 2))
    for (const [url, options] of fetcher.mock.calls.slice(firstRequests)) {
      expect(url.endsWith('/public/' + drawRound)).toBe(true)
      expect(options.cache).toBe('no-store')
    }
    const revealed = report.mock.calls.flatMap(([, draw]) => draw ? [draw] : [])
    expect(revealed).toEqual(mode === 'recovers'
      ? [{ code: 0, roll: 0, orderTxid, round: drawRound, stakeSats: 500, payoutSats: 990 }] : [])
    expect(journal).toBe(mode === 'receipt first' ? null : raw)
    expect(readWagerHistory(main)).toEqual([orderTxid])
    expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it('stays on an indexed spend while its payout is publishing and never attempts a second settlement', async () => {
  localStorage.setItem(main, JSON.stringify(first))
  const report = vi.fn(), orderTxid = first.stage.arkTxid
  const now = vi.spyOn(Date, 'now').mockReturnValue(1800000000000)
  api.recoverBeaconReceipt.mockImplementationOnce(async (_client, _descriptor, _order, notify) => {
    now.mockReturnValue(1800000005000)
    notify({ phase: 'admitted', round: 34757129 })
    notify({ phase: 'verifying', round: 34757129 })
  }).mockImplementationOnce(async () => ({ orderTxid }))
  expect(await resumeTable(tab(), report, orderTxid)).toEqual({ orderTxid })
  expect(report.mock.calls).toEqual([
    ['Confirming ticket…', undefined, { orderTxid, controlAssetId: first.descriptor.controlAssetId }],
    ['Verifying payout…'],
  ])
  expect(api.recoverBeaconReceipt).toHaveBeenCalledTimes(2)
  expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
  expect(arkade.Arkade.connect).toHaveBeenCalledTimes(1)
})

it('bounds a persistent indexing gap and retains the original funded ticket', async () => {
  const raw = JSON.stringify(first)
  localStorage.setItem(main, raw)
  const now = vi.spyOn(Date, 'now').mockReturnValue(1800000000000)
  api.recoverBeaconReceipt.mockImplementationOnce(async (_client, _descriptor, _order, notify) => {
    notify({ phase: 'verifying', round: 34757129 })
  }).mockImplementationOnce(async (_client, _descriptor, _order, notify) => {
    now.mockReturnValue(1800000008001)
    notify({ phase: 'verifying', round: 34757129 })
  })
  await expect(resumeTable(tab(), progress, first.stage.arkTxid)).rejects.toThrow('Settlement is delayed')
  expect(localStorage.getItem(main)).toBe(raw)
  expect(api.recoverBeaconReceipt).toHaveBeenCalledTimes(2)
  expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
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
