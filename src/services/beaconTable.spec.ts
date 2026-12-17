import { elasticState } from './elastic.fixture'
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { encodeBeaconTicket } from '@arkade-os/spellbook/beacon-order'
import { timeOfRound } from '@arkade-os/spellbook/evmnet-clock'
import { drawProgress, readTable, type FlipReceipt } from './beaconTable'
import { restorePoolHolds } from './fundedPoolJournal'

const context = { publicKey: 'aa'.repeat(32), network: 'regtest', operatorUrl: 'http://localhost:37770' }
const key = 'coinflip:beacon-order:v1:' + context.network + ':' + context.publicKey + ':lane:elastic'
const point = { txid: '11'.repeat(32), vout: 0 }

function saveOrder(confirmed = false) {
  const serialized = JSON.stringify({
    descriptor: elasticState().games[0].descriptor,
    stage: { direct: { round: 23225211 }, arkTxid: '22'.repeat(32), inputOutpoints: [point], confirmed },
  })
  localStorage.setItem(key, serialized)
  return serialized
}

function fixture() {
  const reserveVtxos = vi.fn((outpoints: typeof point[]) => ({ outpoints, release: vi.fn() }))
  return { wallet: { reserveVtxos } as unknown as Wallet, reserveVtxos }
}

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Arcade wager recovery', () => {
  it('restores an unconfirmed Arcade wager with its exact inputs', async () => {
    const { wallet, reserveVtxos } = fixture()
    const order = saveOrder()
    await restorePoolHolds(wallet, context)
    expect(reserveVtxos).toHaveBeenCalledExactlyOnceWith([point])
    expect(localStorage.getItem(key)).toBe(order)
  })

  it('does not reserve inputs of an already confirmed Arcade wager', async () => {
    const { wallet, reserveVtxos } = fixture()
    saveOrder(true)
    await restorePoolHolds(wallet, context)
    expect(reserveVtxos).not.toHaveBeenCalled()
  })
})

describe('public Arcade table', () => {
  const receipt = {
    orderTxid: 'aa'.repeat(32), round: 1, stakeSats: 500, payoutSats: 990, drand: 'evmnet',
    slot: 0, edgeBps: 100, side: 'heads', result: 'heads', code: 0, roll: 4,
  } satisfies Partial<FlipReceipt>
  const serve = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)))

  it('distinguishes an unfunded deployment from a vault waiting on its snapshot', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'unconfigured', descriptor: null, snapshot: null, recent: [] }))
      .mockResolvedValueOnce(Response.json({ status: 'unavailable', descriptor: elasticState().descriptor, snapshot: null, recent: [] })))
    expect(await readTable()).toMatchObject({ available: false, missingSnapshot: 'unconfigured' })
    expect(await readTable()).toMatchObject({ available: false, missingSnapshot: 'indexing' })
  })

  it.each([false, true])('isolates a late or inconsistent funded head with partial fills enabled = %s', async partial => {
    const round = 23225211, due = timeOfRound(round) * 1000
    const now = vi.spyOn(Date, 'now').mockReturnValue(due - 1)
    const ticketsHex = hex.encode(encodeBeaconTicket(hex.decode('5120' + 'aa'.repeat(32)), 500, 0, due / 1000 + 30, new Uint8Array(16)))
    const state = elasticState(partial)
    const slot = state.games[0]
    slot.snapshot = { ...slot.snapshot, outpoint: point, valueSats: '15830', phase: 'funded', batch: { round, ticketsHex }, admittedAt: due / 1000 - 5 }
    serve(state)
    expect(drawProgress(round, due - 1, 'evmnet')).toMatch(/Awaiting draw/)
    expect(drawProgress(round, due, 'evmnet')).toBe('Waiting for settlement…')
    now.mockReturnValue(due + 12_000)
    expect(drawProgress(round, Date.now(), 'evmnet')).toMatch(/Settlement delayed/)
    const delayed = await readTable()
    expect(delayed).toMatchObject({ available: true, navSats: 90_000, liquidityReady: false, cashOnlyReady: !partial,
      partialFillReady: partial, wagerNavSats: [20_000, 5_000] })
    expect(delayed.games?.[0].draw).toMatchObject({ round, delayed: true, exposure: { count: 1, stakeSats: 500 } })
    slot.snapshot.batch!.ticketsHex = '00'
    const inconsistent = await readTable()
    expect(inconsistent.games?.[0].draw).toMatchObject({ round, exposure: undefined })
    expect(inconsistent.games?.[0].available).toBe(false)
    expect(inconsistent.partialFillReady).toBe(false)
    expect(inconsistent.available).toBe(true)
  })

  it('recognizes two pending games carried under the same withdrawal transaction and rejects a substituted output', async () => {
    const round = 23225211, due = timeOfRound(round), txid = '32'.repeat(32)
    const original = elasticState(true)
    const state = { ...original, snapshot: { ...original.snapshot, outpoint: { txid, vout: 0 } } }
    vi.spyOn(Date, 'now').mockReturnValue((due + 60) * 1000)
    const ticketsHex = hex.encode(encodeBeaconTicket(hex.decode('5120' + 'aa'.repeat(32)), 500, 0, due + 30, new Uint8Array(16)))
    state.games.forEach(({ snapshot }, i) => {
      snapshot.outpoint = { txid, vout: i + 2 }
      if (i !== 0 && i !== 2) return
      snapshot.phase = 'funded'
      snapshot.valueSats = String(Number(snapshot.valueSats) + 500)
      snapshot.batch = { round, ticketsHex }
      snapshot.admittedAt = due - 5
    })
    serve(state)
    const carried = await readTable()
    expect(carried).toMatchObject({ navSats: 90_000, partialFillReady: true, cashOnlyReady: false, wagerNavSats: [5_000] })
    expect(carried.games?.map(game => game.renewal?.vout)).toEqual([2, 3, 4, 5])
    state.games[2].snapshot.outpoint.vout = 2
    const stale = await readTable()
    expect(stale.partialFillReady).toBe(false)
    expect(stale.poolEvidence).toBeUndefined()
  })

  it('rejects a vault outside the Elastic policy even when it reports ready', async () => {
    const state = elasticState()
    serve({ ...state, descriptor: { ...state.descriptor, beacon: { games: 2 } } })
    expect(await readTable()).toMatchObject({ available: false, recent: [] })
  })

  it('only shows valid codes and draws, even if a game head disappears', async () => {
    const state = elasticState()
    const [game, ...others] = state.games
    for (const snapshot of [game.snapshot, null]) {
      const recent = [null, receipt, { ...receipt, code: undefined }, { ...receipt, roll: 64 }, { ...receipt, code: 3 }]
      serve({ ...state, games: [{ ...game, snapshot, recent }, ...others] })
      expect(await readTable()).toMatchObject({ available: true, recent: [receipt] })
    }
  })
})
