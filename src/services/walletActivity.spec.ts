import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asset, Extension, TxType, UnknownPacket, type Activity, type Transaction, type Wallet } from '@arkade-os/sdk'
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
  history: vi.fn(),
  created: vi.fn(), snapshot: vi.fn(),
}))
vi.mock('@arkade-os/sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@arkade-os/sdk')>()
  return { ...sdk, arkade: { Arkade: { connect: mocks.connect } } }
})
vi.mock('arkade-coinflip/beacon-vault', () => ({
  beaconOrderContract: (_: unknown, pool: { wager: string }) => ({ pkScript: hex.decode(pool.wager) }),
  createBeaconReceiptReader: () => mocks.receipt,
}))
vi.mock('arkade-coinflip/liquidity-input', () => ({
  liquidityOrderContract: (_: unknown, pool: { liquidity: string }) => ({ pkScript: hex.decode(pool.liquidity) }),
  recoverLiquidityOutcome: mocks.liquidity,
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  createPoolGameVault: mocks.created,
  readPoolSnapshot: mocks.snapshot,
  createPoolTransactionReader: () => mocks.source,
  readPoolBootstrapSources: mocks.verify,
}))
vi.mock('arkade-coinflip/dist/pool-activity.js', () => ({ readPoolActivity: mocks.history }))
vi.mock('./payoutScripts', () => ({ ownedPayoutScripts: () => new Set([owner]) }))

const owner = '5120' + '11'.repeat(32)
const stranger = '5120' + '22'.repeat(32)
const share = asset.AssetId.create('ff'.repeat(32), 1)
const main = { network: 'regtest', controlAssetId: 'aa', shareAssetId: share.toString(), wager: 'a0', liquidity: 'a1', vault: 'a2', beacon: { games: 2, atomicLiquidity: 1 } }
const north = { ...main, controlAssetId: 'bb', wager: 'b0', liquidity: 'b1', vault: 'b2' }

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
  return funding(marker, script, 1000, 44, encodeTicket(hex.decode(payout), 1000, code, 1_798_000_000, id))
}

const getVtxos = vi.fn()
const dispose = vi.fn()
const wallet = { network: { name: 'regtest' }, indexerProvider: { getVtxos } } as unknown as Wallet

beforeEach(() => {
  mocks.connect.mockResolvedValue({ network: wallet.network, dispose })
  mocks.verify.mockResolvedValue(undefined)
  mocks.created.mockImplementation((_, pool) => ({ pkScript: hex.decode(pool.vault) }))
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/lanes') return Response.json({ lanes: ['primary', 'north'] })
    if (path === '/api/beacon') return Response.json({ descriptor: main, snapshot: null })
    if (path === '/lanes/north/api/beacon') return Response.json({ descriptor: north, snapshot: null })
    return new Response(null, { status: 404 })
  }))
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

describe('wallet activity', () => {
  it('reuses settled receipts across pages, checks fresh credits and retries pending wagers', async () => {
    const known = [wager('1', main.wager, owner), wager('2', main.wager, owner)]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.receipt.mockImplementation(async (_, id) => id.startsWith('1')
      ? { txid: '4'.repeat(64), payoutSats: 15840 } : undefined)
    const rows = [activity('won', '1', -1000), activity('pending', '2', -1000),
      activity('win', '4', 15840), activity('wrong', '4', 999)]
    const page = activityPages(wallet, rows)
    expect((await page(2)).get('won')?.outcome).toBe('won')
    mocks.source.mockClear()
    mocks.receipt.mockResolvedValue({ txid: '5'.repeat(64), payoutSats: 0 })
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

  it('finds historical wagers across pools, and labels only the corresponding owned payout', async () => {
    const known = [wager('1', main.wager, owner), wager('2', north.wager, owner, 0), wager('3', north.wager, stranger)]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.receipt.mockImplementation(async (_, id) => id.startsWith('1')
      ? { txid: '4'.repeat(64), payoutSats: 15840 } : { txid: '5'.repeat(64), payoutSats: 0 })
    const rows = [activity('main', '1', -1000), activity('north', '2', -1000), activity('foreign', '3', -1000),
      activity('win', '4', 15840), activity('no-payment', '5', 15840), activity('transfer', '6', 15840)]
    const labels = await readWalletActivity(wallet, rows)
    expect([...labels.entries()]).toEqual([
      ['main', { kind: 'wager', label: 'Slots wager', poolId: 'primary', game: 'slots', outcome: 'won' }],
      ['north', { kind: 'wager', label: 'Coinflip wager', poolId: 'north', game: 'coin', outcome: 'lost' }],
      ['win', { kind: 'payout', label: 'Slots payout', poolId: 'primary', game: 'slots', outcome: 'won' }],
    ])
    expect(mocks.receipt).toHaveBeenCalledTimes(2)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('labels a signed threshold ticket and its payout with the committed game', async () => {
    const group = { game: 'wheel', wins: 16, start: 7 } as const
    const code = variantCode(group)
    const known = [
      wager('a', north.wager, owner, code, variantTicketId(new Uint8Array(16), group)),
      wager('b', north.wager, owner, code),
    ]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.receipt.mockImplementation(async (_, id) => id.startsWith('a')
      ? { txid: 'c'.repeat(64), payoutSats: 3960 } : { txid: 'd'.repeat(64), payoutSats: 0 })
    const rows = [activity('group', 'a', -1000), activity('dice', 'b', -1000), activity('credit', 'c', 3960)]
    expect([...(await readWalletActivity(wallet, rows))]).toEqual([
      ['group', { kind: 'wager', label: 'Wheel wager', poolId: 'north', game: 'wheel', outcome: 'won' }],
      ['dice', { kind: 'wager', label: 'Dice wager', poolId: 'north', game: 'dice', outcome: 'lost' }],
      ['credit', { kind: 'payout', label: 'Wheel payout', poolId: 'north', game: 'wheel', outcome: 'won' }],
    ])
  })

  it('labels a direct wager and payout only after checking the indexed admission', async () => {
    const direct = { ...main, beacon: { ...main.beacon, directAdmission: 1 } }
    vi.mocked(fetch).mockImplementation(async path => path === '/api/lanes' ? Response.json({ lanes: ['primary'] }) :
      Response.json({ descriptor: direct, snapshot: null }))
    const accepted = '1'.repeat(64), pending = '3'.repeat(64)
    const ticket = (payout: string) => encodeTicket(hex.decode(payout), 1000, 0, 1_798_000_000, new Uint8Array(16))
    const known = [
      funding('1', main.vault, 101_330, 44, ticket(owner)),
      funding('3', main.vault, 102_330, 44, ticket(owner)),
      funding('4', main.vault, 102_330, 44, ticket(owner)),
      funding('5', main.vault, 102_330, 44, ticket(stranger)),
      funding('6', main.vault, 102_330, 44, ticket(owner)),
    ]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.receipt.mockImplementation(async (_, id, __, observe) => {
      if (id === accepted || id === pending) observe({ admissionTxid: id, orderTxid: id, slot: 0, stakeSats: 1000, code: 0 })
      if (id === accepted) return { txid: '2'.repeat(64), payoutSats: 1980 }
    })
    const rows = [
      activity('direct', '1', -1000), activity('payment', '2', 1980), activity('pending', '3', -1000),
      activity('unverified', '4', -1000), activity('foreign', '5', -1000), activity('incorrect amount', '6', -2000),
    ]
    expect(await readWalletActivity(wallet, rows)).toEqual(new Map([
      ['direct', { kind: 'wager', label: 'Coinflip wager', poolId: 'primary', game: 'coin', outcome: 'won' }],
      ['payment', { kind: 'payout', label: 'Coinflip payout', poolId: 'primary', game: 'coin', outcome: 'won' }],
      ['pending', { kind: 'wager', label: 'Coinflip wager', poolId: 'primary', game: 'coin', outcome: 'pending' }],
    ]))
    expect(mocks.receipt).toHaveBeenCalledTimes(3)
  })

  it.each([false, true])('labels a wager and payout from the last vault under the shared pool (elastic %s)', async elastic => {
    const genesis = 'ff'.repeat(32)
    const descriptor = { ...main, controlAssetId: genesis + '0000',
      beacon: { ...main.beacon, directAdmission: 1, pairedDirect: 1, ...(elastic && { fastSettlement: 1, elasticDirect: 1 }) } }
    const peer = genesis + (elastic ? '0500' : '0200')
    vi.mocked(fetch).mockImplementation(async path => path === '/api/lanes' ? Response.json({ lanes: ['primary'] }) :
      Response.json({ descriptor, snapshot: null }))
    mocks.created.mockImplementation((_, pool) => ({ pkScript: hex.decode(pool.controlAssetId === peer ? north.vault : main.vault) }))
    const admitted = wager('1', north.vault, owner, 0)
    mocks.source.mockImplementation(async id => id === admitted.id ? admitted : undefined)
    mocks.receipt.mockImplementation(async (pool, id, __, observe) => {
      expect(pool.controlAssetId).toBe(peer)
      observe({ admissionTxid: id, orderTxid: id, slot: 0, stakeSats: 1000, code: 0 })
      return { txid: '2'.repeat(64), payoutSats: 1980 }
    })
    const rows = [activity('wager', '1', -1000), activity('payment', '2', 1980)]
    expect(await readWalletActivity(wallet, rows)).toEqual(new Map([
      ['wager', { kind: 'wager', label: 'Coinflip wager', poolId: 'primary', game: 'coin', outcome: 'won' }],
      ['payment', { kind: 'payout', label: 'Coinflip payout', poolId: 'primary', game: 'coin', outcome: 'won' }],
    ]))
    expect(mocks.receipt).toHaveBeenCalledOnce()
  })

  it('distinguishes a cash-only redemption from a full-price pool withdrawal', async () => {
    const descriptor = { ...main, controlAssetId: 'ff'.repeat(32) + '0000',
      beacon: { ...main.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1 } }
    vi.mocked(fetch).mockImplementation(async path => path === '/api/lanes' ? Response.json({ lanes: ['primary'] }) :
      Response.json({ descriptor, snapshot: null }))
    const request = funding('2', main.liquidity, 330, LIQUIDITY_ORDER_PACKET, encodeLiquidityOrder({
      kind: 'withdraw', cashOnly: true, payout: hex.decode(owner.slice(4)), amount: 5_000n,
      minimum: 100n, expires: 1_798_000_000, nonce: new Uint8Array(16),
    }))
    mocks.source.mockImplementation(async id => id === request.id ? request : undefined)
    mocks.liquidity.mockResolvedValue({ txid: '1'.repeat(64), memberSats: 4830n, refunded: false })
    const rows = await readWalletActivity(wallet, [activity('withdrawal', '1', 4830), activity('request', '2', -330)])
    expect(rows.get('request')?.label).toBe('Shares sent for cash-only withdrawal')
    expect(rows.get('withdrawal')?.label).toBe('Cash-only withdrawal')
    expect(mocks.liquidity).toHaveBeenCalledExactlyOnceWith(expect.anything(), descriptor, request.id)
  })

  it.each([true, false])('uses the verified redemption credit when member change is SENT (snapshot available %s)', async present => {
    const tx = '1'.repeat(64), row = activity('redemption', '1', -4500)
    row.txs[0].amount = -4500
    row.txs.push({ ...row.txs[0], type: TxType.TxReceived, amount: 4830 })
    const transfer = asset.AssetGroup.create(share, null, [asset.AssetInput.create(1, 1000n)], [], [])
    const outputs = [
      { script: hex.decode(main.vault), amount: 95_000n },
      { script: hex.decode(owner), amount: 4_830n },
      Extension.create([asset.Packet.create([transfer])]).txOut(),
    ]
    mocks.source.mockResolvedValue({ id: tx, outputsLength: outputs.length, getOutput: (i: number) => outputs[i] })
    mocks.history.mockResolvedValue({ events: [{ txid: tx, kind: 'withdrawal', amountSats: '4500' }] })
    const snapshot = { outpoint: { txid: tx, vout: 0 } }
    mocks.snapshot.mockResolvedValue(snapshot)
    vi.mocked(fetch).mockImplementation(async path => {
      if (path === '/api/lanes') return Response.json({ lanes: ['primary'] })
      return Response.json({ descriptor: main, snapshot: present ? snapshot : null })
    })
    expect(await readWalletActivity(wallet, [row])).toEqual(new Map([
      ['redemption', { kind: 'pool-withdrawal', label: 'Pool withdrawal', poolId: 'primary', amountSats: 4500 }],
    ]))
    expect(mocks.history).toHaveBeenCalledOnce()
    expect(mocks.snapshot).toHaveBeenCalledTimes(present ? 0 : 1)
  })

  it.each([
    ['deposit', 100_000, 80_000, false], ['withdrawal', 330, 20_080, false],
    ['deposit', 5_330, 330, true], ['withdrawal', 330, 5_267, true],
  ] as const)(
    'matches a %s from %i to %i only once (queued %s)', async (kind, spent, returned, queued) => {
      const txid = '1'.repeat(64), stage = '2'.repeat(64), checkpoint = '3'.repeat(64)
      const group = asset.AssetGroup.create(share, null, [asset.AssetInput.create(1, 1000n)], [], [])
      const outputs = [
        { script: hex.decode(main.vault), amount: 95_000n },
        { script: hex.decode(owner), amount: BigInt(returned) },
        Extension.create([asset.Packet.create([group])]).txOut(),
      ]
      const settlement = { id: txid, outputsLength: outputs.length, inputsLength: 2, getOutput: (i: number) => outputs[i],
        getInput: (index: number) => index === 1 ? { txid: hex.decode(checkpoint), index: 0 } : {} }
      const witnessUtxo = { amount: BigInt(spent), script: hex.decode(queued ? main.liquidity : owner) }
      const link = { inputsLength: 1, getInput: () => ({ txid: hex.decode(stage), index: 0, witnessUtxo }) }
      const request = queued ? funding('2', main.liquidity, spent, LIQUIDITY_ORDER_PACKET, encodeLiquidityOrder({
        kind: kind === 'deposit' ? 'deposit' : 'withdraw', payout: hex.decode(owner.slice(4)), amount: 5_000n,
        minimum: 100n, expires: 1_798_000_000, nonce: new Uint8Array(16),
      })) : undefined
      mocks.source.mockImplementation(async id => id === txid ? settlement : id === checkpoint ? link : id === stage ? request : undefined)
      mocks.liquidity.mockResolvedValue({ txid, memberSats: BigInt(returned), refunded: false })
      const event = { txid, kind, amountSats: String(Math.abs(spent - returned)) }
      mocks.history.mockResolvedValue({ events: [event] })
      vi.mocked(fetch).mockImplementation(async path => path === '/api/lanes' ? Response.json({ lanes: ['primary'] }) :
        Response.json({ descriptor: main, snapshot: { outpoint: { txid, vout: 0 } } }))
      const history = [activity('payment', '1', returned), activity('other', '4', -spent), activity('stage', '2', -spent)]
      const labels = await readWalletActivity(wallet, history)
      const rows = walletActivityRows(history, labels)
      expect(mocks.liquidity).toHaveBeenCalledTimes(queued ? 1 : 0)
      expect(mocks.history).toHaveBeenCalledTimes(queued ? 0 : 1)
      expect(rows).toHaveLength(2)
      expect(rows[0].detail?.label).toBe('Pool ' + kind)
      expect(rows[0].act.amount).toBe(returned - spent)
      expect(rows[0].act.txs.map(tx => tx.key.arkTxid)).toEqual([stage, txid])
      expect(rows[1].detail).toBeUndefined()
      expect(walletActivityRows(history.slice(0, 2), labels)[0].act.amount).toBe(returned)
      if (queued) mocks.liquidity.mockResolvedValue(undefined)
      else event.amountSats = String(Number(event.amountSats) + 1)
      expect(walletActivityRows(history, await readWalletActivity(wallet, history))).toHaveLength(3)
    })

  it('preserves verified partial recoveries without calling them wins', async () => {
    mocks.source.mockResolvedValueOnce(wager('1', main.wager, owner))
    mocks.receipt.mockResolvedValue({ txid: '2'.repeat(64), payoutSats: 500 })
    const labels = await readWalletActivity(wallet, [activity('wager', '1', -1000), activity('payment', '2', 500)])
    expect(labels.get('wager')).toMatchObject({ kind: 'wager', outcome: undefined })
    expect(labels.get('payment')).toMatchObject({ kind: 'payout', outcome: undefined })
  })

  it('keeps queued liquidity activity distinct from its verified credits and refunds', async () => {
    const terms = (kind: 'deposit' | 'withdraw') => encodeLiquidityOrder({
      kind, payout: hex.decode(owner.slice(4)), amount: 10_000n, minimum: 100n, expires: 1_798_000_000, nonce: new Uint8Array(16),
    })
    const known = [
      funding('a', main.liquidity, 10_330, LIQUIDITY_ORDER_PACKET, terms('deposit')),
      funding('b', north.liquidity, 330, LIQUIDITY_ORDER_PACKET, terms('withdraw')),
      funding('c', north.liquidity, 330, LIQUIDITY_ORDER_PACKET, terms('withdraw')),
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
    expect([...labels].map(([key, { kind, poolId, outcome }]) => [key, kind, poolId, outcome])).toEqual([
      ['deposit', 'pool-deposit', 'primary', undefined],
      ['request', 'pool-withdrawal', 'north', undefined],
      ['expired', 'pool-withdrawal', 'north', 'refunded'],
      ['shares', 'pool-deposit', 'primary', undefined],
      ['withdrawal', 'pool-withdrawal', 'north', undefined],
      ['returned', 'refund', 'north', 'refunded'],
    ])
    expect(mocks.verify).toHaveBeenCalledTimes(2)
    expect(walletActivityRows(rows, labels).map(({ act, detail }) => [detail?.label, act.amount])).toEqual([
      ['Pool deposit', -10_000], ['Pool withdrawal', 8000], ['Pool transfer refunded', 0],
    ])
  })

  it('keeps transfers generic if the pool bootstrap fails, and keeps pending wagers after a receipt failure', async () => {
    const known = [wager('1', main.wager, owner), wager('2', north.wager, owner, 0)]
    mocks.source.mockImplementation(async id => known.find(tx => tx.id === id))
    mocks.verify.mockImplementation(async ({ pkScript }) => {
      if (hex.encode(pkScript) === main.vault) throw new Error('Unconfirmed pool')
    })
    mocks.receipt.mockRejectedValue(new Error('Receipt temporarily unavailable'))
    const labels = await readWalletActivity(wallet, [activity('main', '1', -1000), activity('north', '2', -1000)])
    expect([...labels]).toEqual([
      ['north', { kind: 'wager', label: 'Coinflip wager', poolId: 'north', game: 'coin', outcome: 'pending' }],
    ])
  })
})
