import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Extension, TxType, UnknownPacket, type Activity, type Transaction, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { encodeTicket } from 'arkade-coinflip/beacon-receipt'
import { variantCode, variantTicketId } from 'arkade-coinflip/beacon-market'
import { encodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/liquidity-order'
import { activityPages, readWalletActivity } from './walletActivity'
import { walletActivityRows } from './walletActivityRows'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  source: vi.fn(),
  verify: vi.fn(),
  receipt: vi.fn(),
  liquidity: vi.fn(),
  created: vi.fn(),
}))
vi.mock('@arkade-os/sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@arkade-os/sdk')>()
  return { ...sdk, arkade: { Arkade: { connect: mocks.connect } } }
})
vi.mock('arkade-coinflip/beacon-vault', () => ({
  createBeaconReceiptReader: () => mocks.receipt,
}))
vi.mock('arkade-coinflip/liquidity-input', () => ({
  liquidityOrderContract: (_: unknown, pool: { liquidity: string }) => ({ pkScript: hex.decode(pool.liquidity) }),
  recoverLiquidityOutcome: mocks.liquidity,
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  createPoolGameVault: mocks.created,
  createPoolTransactionReader: () => mocks.source,
  readPoolBootstrapSources: mocks.verify,
}))
vi.mock('./payoutScripts', () => ({ ownedPayoutScripts: () => new Set([owner]) }))

const owner = '5120' + '11'.repeat(32)
const stranger = '5120' + '22'.repeat(32)
const genesis = 'ff'.repeat(32)
const descriptor = { network: 'regtest', controlAssetId: genesis + '0000', shareAssetId: genesis + '0100', liquidity: 'a1',
  beacon: { games: 2, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1 } }
const first = '0200', last = '0500'

function activity(id: string, marker: string, amount: number): Activity {
  return {
    id, amount, createdAt: 12, settled: true,
    txs: [{ key: { arkTxid: marker.repeat(64), boardingTxid: '', commitmentTxid: '' },
      type: amount < 0 ? TxType.TxSent : TxType.TxReceived, amount: Math.abs(amount), createdAt: 12, settled: true }],
  }
}

function funding(marker: string, script: string, amount: number, tag: number, bytes: Uint8Array): Transaction {
  const data = Extension.create([new UnknownPacket(tag, bytes)]).txOut()
  const outputs = [{ script: hex.decode(script), amount: BigInt(amount) }, data]
  return { id: marker.repeat(64), outputsLength: outputs.length, getOutput: (i: number) => outputs[i] } as Transaction
}

function wager(marker: string, script: string, payout: string, code = 2, id: Uint8Array = new Uint8Array(16)) {
  return funding(marker, script, 101_330, 44, encodeTicket(hex.decode(payout), 1000, code, 1_798_000_000, id))
}

function admit(match: (id: string) => { txid: string; payoutSats: number } | undefined, code = 2) {
  mocks.receipt.mockImplementation(async (_, id, __, observe) => {
    observe({ admissionTxid: id, orderTxid: id, slot: 0, stakeSats: 1000, code })
    return match(id)
  })
}

const dispose = vi.fn()
const wallet = { network: { name: 'regtest' }, indexerProvider: {} } as unknown as Wallet

beforeEach(() => {
  mocks.connect.mockResolvedValue({ network: wallet.network, dispose })
  mocks.verify.mockResolvedValue(undefined)
  mocks.created.mockImplementation((_, vault) => ({ pkScript: hex.decode(vault.controlAssetId.slice(64)) }))
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/beacon'
    ? Response.json({ descriptor }) : new Response(null, { status: 404 })))
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

describe('wallet activity', () => {
  it('reuses settled receipts across pages, checks fresh credits and retries pending wagers', async () => {
    const known = [wager('1', first, owner), wager('2', first, owner)]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    admit(id => id.startsWith('1')
      ? { txid: '4'.repeat(64), payoutSats: 15840 } : undefined)
    const rows = [activity('won', '1', -1000), activity('pending', '2', -1000),
      activity('win', '4', 15840), activity('wrong', '4', 999)]
    const page = activityPages(wallet, rows)
    expect((await page(2)).get('won')?.outcome).toBe('won')
    mocks.source.mockClear()
    admit(() => ({ txid: '5'.repeat(64), payoutSats: 0 }))
    const labels = await page(4)
    expect(mocks.source).not.toHaveBeenCalledWith('1'.repeat(64))
    expect(mocks.receipt).toHaveBeenCalledTimes(3)
    expect(labels.get('won')?.outcome).toBe('won')
    expect(labels.get('pending')?.outcome).toBe('lost')
    expect(labels.get('win')?.kind).toBe('payout')
    expect(labels.has('wrong')).toBe(false)
    mocks.receipt.mockClear()
    expect((await activityPages(wallet, [...rows])(2)).get('won')?.outcome).toBe('won')
    expect(mocks.receipt).not.toHaveBeenCalled()
    expect((await activityPages(wallet, [activity('won', '1', -999)])(1)).has('won')).toBe(false)
    expect((await activityPages({ ...wallet } as Wallet, rows)(2)).get('won')?.outcome).toBe('lost')
  })

  it('finds wagers across game vaults and labels only the corresponding owned payout', async () => {
    const known = [wager('1', first, owner), wager('2', last, owner, 0), wager('3', last, stranger)]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.receipt.mockImplementation(async (vault, id, __, observe) => {
      const slots = id.startsWith('1')
      expect(vault.controlAssetId).toBe(genesis + (slots ? first : last))
      observe({ admissionTxid: id, orderTxid: id, slot: 0, stakeSats: 1000, code: slots ? 2 : 0 })
      return slots ? { txid: '4'.repeat(64), payoutSats: 15840 } : { txid: '5'.repeat(64), payoutSats: 0 }
    })
    const rows = [activity('slots', '1', -1000), activity('coin', '2', -1000), activity('foreign', '3', -1000),
      activity('win', '4', 15840), activity('no-payment', '5', 15840), activity('transfer', '6', 15840)]
    const labels = await readWalletActivity(wallet, rows)
    expect([...labels.entries()]).toEqual([
      ['slots', { kind: 'wager', label: 'Slots wager', game: 'slots', outcome: 'won' }],
      ['coin', { kind: 'wager', label: 'Coinflip wager', game: 'coin', outcome: 'lost' }],
      ['win', { kind: 'payout', label: 'Slots payout', game: 'slots', outcome: 'won' }],
    ])
    expect(mocks.receipt).toHaveBeenCalledTimes(2)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('labels a signed threshold ticket and its payout with the committed game', async () => {
    const group = { game: 'wheel', wins: 16, start: 7 } as const
    const code = variantCode(group)
    const known = [
      wager('a', last, owner, code, variantTicketId(new Uint8Array(16), group)),
      wager('b', last, owner, code),
    ]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    admit(id => id.startsWith('a')
      ? { txid: 'c'.repeat(64), payoutSats: 3960 } : { txid: 'd'.repeat(64), payoutSats: 0 }, code)
    const rows = [activity('group', 'a', -1000), activity('dice', 'b', -1000), activity('credit', 'c', 3960)]
    expect([...(await readWalletActivity(wallet, rows))]).toEqual([
      ['group', { kind: 'wager', label: 'Wheel wager', game: 'wheel', outcome: 'won' }],
      ['dice', { kind: 'wager', label: 'Dice wager', game: 'dice', outcome: 'lost' }],
      ['credit', { kind: 'payout', label: 'Wheel payout', game: 'wheel', outcome: 'won' }],
    ])
  })

  it('labels games only after checking the indexed admission and rejects a ticket to the treasury', async () => {
    const accepted = '1'.repeat(64), pending = '3'.repeat(64)
    const ticket = (payout: string) => encodeTicket(hex.decode(payout), 1000, 0, 1_798_000_000, new Uint8Array(16))
    const known = [
      funding('1', first, 101_330, 44, ticket(owner)),
      funding('3', first, 102_330, 44, ticket(owner)),
      funding('4', first, 102_330, 44, ticket(owner)),
      funding('5', first, 102_330, 44, ticket(stranger)),
      funding('6', first, 102_330, 44, ticket(owner)),
      funding('7', '0000', 102_330, 44, ticket(owner)),
    ]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.receipt.mockImplementation(async (_, id, __, observe) => {
      if (id === accepted || id === pending) observe({ admissionTxid: id, orderTxid: id, slot: 0, stakeSats: 1000, code: 0 })
      if (id === accepted) return { txid: '2'.repeat(64), payoutSats: 1980 }
    })
    const rows = [
      activity('wager', '1', -1000), activity('payment', '2', 1980), activity('pending', '3', -1000),
      activity('unverified', '4', -1000), activity('foreign', '5', -1000), activity('incorrect amount', '6', -2000),
      activity('treasury', '7', -1000),
    ]
    expect(await readWalletActivity(wallet, rows)).toEqual(new Map([
      ['wager', { kind: 'wager', label: 'Coinflip wager', game: 'coin', outcome: 'won' }],
      ['payment', { kind: 'payout', label: 'Coinflip payout', game: 'coin', outcome: 'won' }],
      ['pending', { kind: 'wager', label: 'Coinflip wager', game: 'coin', outcome: 'pending' }],
    ]))
    expect(mocks.receipt).toHaveBeenCalledTimes(3)
  })

  it.each([
    [{ cashOnly: true }, 'Cash-only withdrawal'],
    [{ partialFill: true }, 'Partial withdrawal'],
  ] as const)('reports the selected withdrawal mode %o and nets out the share carrier', async (mode, label) => {
    const request = funding('2', descriptor.liquidity, 330, LIQUIDITY_ORDER_PACKET, encodeLiquidityOrder({
      kind: 'withdraw', ...mode, payout: hex.decode(owner.slice(4)), amount: 5_000n,
      minimum: 100n, expires: 1_798_000_000, nonce: new Uint8Array(16),
    }))
    mocks.source.mockImplementation(async id => id === request.id ? request : undefined)
    mocks.liquidity.mockResolvedValue({ txid: '1'.repeat(64), memberSats: 4830n, refunded: false, burnShares: 4500n, memberShares: 500n })
    const history = [activity('withdrawal', '1', 4830), activity('request', '2', -330)]
    const rows = await readWalletActivity(wallet, history)
    expect(walletActivityRows(history, rows)).toMatchObject([{ act: { amount: 4500 }, detail: { label } }])
    expect(rows.get('request')?.label).toBe('Shares sent for ' + label.toLowerCase())
    expect(rows.get('withdrawal')?.label).toBe(label)
    expect(rows.get('withdrawal')?.partial).toEqual('partialFill' in mode ? { burnShares: 4500n, returnedShares: 500n } : undefined)
    expect(mocks.liquidity).toHaveBeenCalledExactlyOnceWith(expect.anything(), descriptor, request.id)
  })

  it('preserves verified partial recoveries without calling them wins', async () => {
    mocks.source.mockResolvedValueOnce(wager('1', first, owner))
    admit(() => ({ txid: '2'.repeat(64), payoutSats: 500 }))
    const labels = await readWalletActivity(wallet, [activity('wager', '1', -1000), activity('payment', '2', 500)])
    expect(labels.get('wager')).toMatchObject({ kind: 'wager', outcome: undefined })
    expect(labels.get('payment')).toMatchObject({ kind: 'payout', outcome: undefined })
  })

  it('keeps queued liquidity activity distinct from its verified credits and refunds', async () => {
    const terms = (kind: 'deposit' | 'withdraw') => encodeLiquidityOrder({
      kind, payout: hex.decode(owner.slice(4)), amount: 10_000n, minimum: 100n, expires: 1_798_000_000, nonce: new Uint8Array(16),
    })
    const known = [
      funding('a', descriptor.liquidity, 10_330, LIQUIDITY_ORDER_PACKET, terms('deposit')),
      funding('b', descriptor.liquidity, 330, LIQUIDITY_ORDER_PACKET, terms('withdraw')),
      funding('c', descriptor.liquidity, 330, LIQUIDITY_ORDER_PACKET, terms('withdraw')),
    ]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.liquidity.mockImplementation(async (_client, _pool, id: string) => ({
      txid: ({ a: 'd', b: 'e', c: 'f' }[id[0]] ?? '0').repeat(64),
      refunded: id[0] === 'c',
      memberSats: id[0] === 'b' ? 8_330n : 330n,
    }))
    const rows = [activity('deposit', 'a', -10_330), activity('request', 'b', -330), activity('expired', 'c', -330),
      activity('shares', 'd', 330), activity('withdrawal', 'e', 8_330), activity('returned', 'f', 330)]
    const labels = await readWalletActivity(wallet, rows)
    expect([...labels].map(([key, { kind, outcome }]) => [key, kind, outcome])).toEqual([
      ['deposit', 'pool-deposit', undefined],
      ['request', 'pool-withdrawal', undefined],
      ['expired', 'pool-withdrawal', 'refunded'],
      ['shares', 'pool-deposit', undefined],
      ['withdrawal', 'pool-withdrawal', undefined],
      ['returned', 'refund', 'refunded'],
    ])
    expect(mocks.verify).toHaveBeenCalledOnce()
    expect(walletActivityRows(rows, labels).map(({ act, detail }) => [detail?.label, act.amount])).toEqual([
      ['Pool deposit', -10_000], ['Pool withdrawal', 8000], ['Pool transfer refunded', 0],
    ])
  })

  it('leaves unconfirmed wagers generic when a bootstrap or receipt check fails', async () => {
    const known = [wager('1', first, owner), wager('2', last, owner, 0)]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.verify.mockImplementation(async ({ pkScript }) => {
      if (hex.encode(pkScript) === first) throw new Error('Unconfirmed pool')
    })
    mocks.receipt.mockRejectedValue(new Error('Receipt temporarily unavailable'))
    const labels = await readWalletActivity(wallet, [activity('slots', '1', -1000), activity('coin', '2', -1000)])
    expect([...labels]).toEqual([])
    expect(mocks.receipt).toHaveBeenCalledOnce()
  })

  it('does not re-read unrelated credits from the indexer', async () => {
    const labels = await readWalletActivity(wallet, [activity('credit', '1', 1_000)])
    expect(labels.size).toBe(0)
    expect(mocks.connect).not.toHaveBeenCalled()
  })
})
