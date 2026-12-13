import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { encodeBeaconTicket } from '@arkade-os/spellbook/beacon-order'
import { timeOfRound } from '@arkade-os/spellbook/quicknet'
import { drawProgress, readTable, type FlipReceipt } from './beaconTable'
import { restorePoolHolds } from './fundedPoolJournal'

const context = { publicKey: 'aa'.repeat(32), network: 'regtest', operatorUrl: 'http://localhost:37770' }
const key = 'coinflip:beacon-order:v1:' + context.network + ':' + context.publicKey
const point = { txid: '11'.repeat(32), vout: 0 }

function saveOrder(games: number | undefined, confirmed = false) {
  const serialized = JSON.stringify({
    descriptor: { beacon: { games } },
    stage: { arkTxid: '22'.repeat(32), inputOutpoints: [point], confirmed },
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
  it('leaves coin-only journals intact without restoring their holds', async () => {
    const { wallet, reserveVtxos } = fixture()
    const old = saveOrder(undefined)
    await restorePoolHolds(wallet, context)
    expect(reserveVtxos).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(old)
  })

  it('restores an unconfirmed Arcade wager with its exact inputs', async () => {
    const { wallet, reserveVtxos } = fixture()
    const order = saveOrder(2)
    await restorePoolHolds(wallet, context)
    expect(reserveVtxos).toHaveBeenCalledExactlyOnceWith([point])
    expect(localStorage.getItem(key)).toBe(order)
  })

  it('restores holds from another pool without confusing its cached vault with a ticket', async () => {
    const { wallet, reserveVtxos } = fixture()
    const other = key + ':lane:north'
    const unconfirmed = saveOrder(2)
    localStorage.setItem(other, unconfirmed)
    localStorage.setItem(other + ':vault', JSON.stringify({ beacon: { games: 2 } }))
    const confirmed = saveOrder(2, true)
    await restorePoolHolds(wallet, context)
    expect(reserveVtxos).toHaveBeenCalledExactlyOnceWith([point])
    expect(localStorage.getItem(other)).toBe(unconfirmed)
    expect(localStorage.getItem(key)).toBe(confirmed)
  })

  it('does not reserve inputs of an already confirmed Arcade wager', async () => {
    const { wallet, reserveVtxos } = fixture()
    saveOrder(2, true)
    await restorePoolHolds(wallet, context)
    expect(reserveVtxos).not.toHaveBeenCalled()
  })
})

describe('public Arcade table', () => {
  const receipt = {
    orderTxid: 'aa'.repeat(32), round: 1, stakeSats: 400, payoutSats: 792,
    slot: 0, edgeBps: 100, side: 'heads', result: 'heads', code: 0, roll: 4,
  } satisfies Partial<FlipReceipt>
  function serveTable(games: number | undefined) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      descriptor: { beacon: { games }, maxStakeBps: 2000, minHouseEdgeBps: 100 },
      snapshot: { navSats: '500000', supply: '1000000', readyForOperations: true, phase: 'idle' },
      recent: [receipt, { ...receipt, code: undefined }, { ...receipt, roll: undefined }, { ...receipt, code: 3 }],
    })))
  }

  it('distinguishes an unfunded deployment from a vault waiting on its snapshot', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'unconfigured', descriptor: null, snapshot: null, recent: [] }))
      .mockResolvedValueOnce(Response.json({ status: 'unavailable', descriptor: { beacon: { games: 2 } }, snapshot: null, recent: [] })))
    expect(await readTable()).toMatchObject({ available: false, missingSnapshot: 'unconfigured' })
    expect(await readTable()).toMatchObject({ available: false, missingSnapshot: 'indexing' })
  })

  it('separates a future draw from slow settlement and reopens only after the funded batch clears', async () => {
    const round = 34757129, due = timeOfRound(round) * 1000
    const now = vi.spyOn(Date, 'now').mockReturnValue(due - 1)
    const ticketsHex = hex.encode(encodeBeaconTicket(hex.decode('5120' + 'aa'.repeat(32)), 500, 0, due / 1000 + 30, new Uint8Array(16)))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      descriptor: { beacon: { games: 2 }, maxStakeBps: 2000, minHouseEdgeBps: 100 },
      snapshot: { outpoint: point, navSats: '100000', valueSats: '100830', supply: '100000000000', readyForOperations: true, phase: 'funded', batch: { round, ticketsHex }, admittedAt: due / 1000 - 5 },
      settlementIssueAt: due / 1000 + 10,
      settlementIssue: Date.now() >= due + 12000 ? 'unsupported-proof' : undefined,
      recent: [],
    })))
    expect(drawProgress(round, due - 1)).toMatch(/Awaiting draw/)
    expect(drawProgress(round, due)).toBe('Waiting for settlement…')
    now.mockReturnValue(due + 11999)
    expect(await readTable()).toMatchObject({ busy: true, available: true, settlementDelayed: false })
    now.mockReturnValue(due + 12000)
    expect(drawProgress(round, Date.now())).toMatch(/Settlement delayed/)
    expect(await readTable()).toMatchObject({
      busy: true, available: false, settlementDelayed: true, navSats: 100000,
      poolEvidence: { snapshot: { phase: 'funded', navSats: '100000', valueSats: '100830', batch: { round } } },
      draw: {
        round, admittedAt: due / 1000 - 5, delayed: true, issue: 'unsupported-proof', issueAt: due / 1000 + 10,
        exposure: { count: 1, stakeSats: 500, maxPayoutSats: 990, maxLossSats: 490, exposureSats: 500, games: { coin: 1 } },
      },
    })
    serveTable(2)
    expect(await readTable()).toMatchObject({ busy: false, available: true, settlementDelayed: false, draw: undefined })
  })

  it('keeps a malformed funded head closed without losing the draw for recovery', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      descriptor: { beacon: { games: 2 }, maxStakeBps: 2000, minHouseEdgeBps: 100 },
      snapshot: { outpoint: point, navSats: '100000', supply: '100000000000', valueSats: '100830', phase: 'funded',
        batch: { round: 34757129, ticketsHex: '00' }, readyForOperations: true },
      recent: [],
    })))
    expect(await readTable()).toMatchObject({
      available: false, busy: true, poolEvidence: undefined, draw: { round: 34757129, exposure: undefined },
      reason: expect.stringMatching(/reconciled/),
    })
  })

  it('ignores a coin-only vault even when it reports ready', async () => {
    serveTable(undefined)
    expect(await readTable()).toMatchObject({ available: false, recent: [] })
  })

  it('keeps valid historical receipts available for verification after the head disappears', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      descriptor: { beacon: { games: 2 } }, snapshot: null, recent: [null, receipt, { ...receipt, roll: 64 }],
    })))
    expect(await readTable()).toMatchObject({ available: false, missingSnapshot: 'indexing', recent: [receipt] })
  })

  it('shows only receipts with valid Arcade codes and draws', async () => {
    serveTable(2)
    expect(await readTable()).toMatchObject({ available: true, recent: [receipt] })
  })
})
