import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress, asset, Batch, DefaultVtxo, Extension, SettlementEventType, SingleKey, Transaction,
  type NormalizedExtendedVirtualCoin, type SettlementEvent, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { createFundedPoolInputRenewal, restorePoolInputRenewalHolds } from './fundedPoolInputRenewal'
import { saveRenewal, type SavedRenewal } from './poolInputClaims'
import { refreshPoolHolds, restorePoolHolds, type FundedPoolContext } from './fundedPoolJournal'
import type { FundedPoolInputRenewalDisplay } from './fundedPoolTypes'

vi.mock('arkade-coinflip/dist/pool-input-renewal.js', () => import('../../packages/lib/src/pool-input-renewal'))
let serial = 0
afterEach(() => vi.restoreAllMocks())
async function fixture(values: Array<{ value: number; shares?: bigint; otherAsset?: boolean; lifetime?: number }> = [{ value: 10000 }]) {
  const owner = SingleKey.fromHex('01'.repeat(32)), server = SingleKey.fromHex('02'.repeat(32))
  const script = new DefaultVtxo.Script({ pubKey: await owner.xOnlyPublicKey(), serverPubKey: await server.xOnlyPublicKey(), csvTimelock: { type: 'seconds', value: 1536n } })
  const address = script.address('tark', await server.xOnlyPublicKey()).encode(), shareAssetId = asset.AssetId.create('11'.repeat(32), 1).toString()
  const coins = values.map((value, index) => {
    const source = new Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true })
    source.addInput({ txid: (index + 20).toString(16).padStart(64, '0'), index: 0 }); source.addOutput({ script: script.pkScript, amount: BigInt(value.value) })
    return { txid: source.id, vout: 0, value: value.value, prevTx: source.toBytes(),
      script: hex.encode(script.pkScript), tapTree: script.encode(), forfeitTapLeafScript: script.forfeit(), proofTapLeafScript: script.forfeit(),
      assets: value.shares ? [{ assetId: value.otherAsset ? asset.AssetId.create('33'.repeat(32), 0).toString() : shareAssetId, amount: value.shares }] : [],
      createdAt: new Date(), expiresAt: new Date(Date.now() + (value.lifetime ?? 5000) * 1000), isSpent: false, isUnrolled: false, isSwept: false,
      isPreconfirmed: false, spentBy: '', commitmentTxIds: [], status: { confirmed: false } } as NormalizedExtendedVirtualCoin
  })
  const context: FundedPoolContext = { publicKey: String(++serial).padStart(64, '0'), network: 'regtest', operatorUrl: 'http://operator.invalid' }
  let config = { offchainInput: '10.0', offchainOutput: '5.0' }, current = true
  const releases: ReturnType<typeof vi.fn>[] = [], states: FundedPoolInputRenewalDisplay[] = [], held = new Set<string>()
  const reserveVtxos = vi.fn((points: Array<{ txid: string; vout: number }>) => {
    if (points.some(point => held.has(`${point.txid}:${point.vout}`))) throw new Error('Already reserved')
    points.forEach(point => held.add(`${point.txid}:${point.vout}`))
    const release = vi.fn(() => points.forEach(point => held.delete(`${point.txid}:${point.vout}`)))
    releases.push(release); return { outpoints: points, release }
  })
  const registerIntent = vi.fn(async (request: { proof: string; message: unknown }) => { void request; return 'intent-public-uuid' }), sign = vi.fn((tx: Transaction) => owner.sign(tx))
  const join = vi.spyOn(Batch, 'join').mockRejectedValue(new Error('batch stream interrupted'))
  const createBatchHandler = vi.fn((id: string, inputs: unknown, recipients: unknown, session: { getPublicKey(): Promise<Uint8Array> }) => {
    void [id, inputs, recipients, session]
    return { onBatchStarted: vi.fn(), onTreeSigningStarted: vi.fn(), onTreeNonces: vi.fn(), onBatchFinalization: vi.fn() }
  })
  const wallet = { identity: owner, getAddress: vi.fn(async () => address), getArkadeInfo: vi.fn(async () => ({ fees: { intentFee: config } })),
    getSpendableVtxos: vi.fn(async () => coins.filter(coin => !coin.isSpent)), getVtxos: vi.fn(async () => coins), reserveVtxos, signInputsByWitnessScript: sign, createBatchHandler,
    arkProvider: { registerIntent, getEventStream: vi.fn(async function* (): AsyncGenerator<SettlementEvent> { yield { type: SettlementEventType.StreamStarted, id: '' } as SettlementEvent }) },
    indexerProvider: { getVtxos: vi.fn(async () => ({ vtxos: coins })), getCommitmentTx: vi.fn(async () => ({})), getVirtualTxs: vi.fn(async () => ({ txs: [] })) } } as unknown as Wallet
  const options = { wallet, context, shareAssetId, minimumLifetimeSeconds: 6000, isCurrent: () => current, onState: (state: FundedPoolInputRenewalDisplay) => { states.push(state) } }
  const service = createFundedPoolInputRenewal(options)
  return { service, options, wallet, coins, address, context, sign, join, registerIntent, createBatchHandler, reserveVtxos, releases, states,
    fee: (input: string) => { config = { ...config, offchainInput: `${input}.0` } }, stale: () => { current = false } }
}

async function savedRenewals(context: FundedPoolContext): Promise<SavedRenewal[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('coinflip-pool-input-renewal-v1')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('renewals').objectStore('renewals').getAll()
      request.onsuccess = () => resolve(request.result.filter(row =>
        row.state === 'pending' && row.context.publicKey === context.publicKey &&
        row.context.network === context.network && row.context.operatorUrl === context.operatorUrl))
      request.onerror = () => reject(request.error)
    })
  } finally { db.close() }
}

describe('reviewed wallet input renewal', () => {
  it('recovers a delayed registration after controller disposal using the same two held inputs', async () => {
    const f = await fixture([{ value: 330, shares: 500n }, { value: 1000 }])
    const quote = await f.service.prepare({ kind: 'shares', amount: 500n })
    let deliver!: (id: string) => void
    const reply = new Promise<string>(resolve => { deliver = resolve })
    f.registerIntent.mockImplementationOnce(async () => { f.service.dispose(); return reply })
    await expect(f.service.confirm(quote)).rejects.toThrow()
    expect(f.join).not.toHaveBeenCalled()
    const resumed = createFundedPoolInputRenewal(f.options)
    await expect(resumed.recover()).rejects.toThrow('registration is unknown')
    deliver('delayed-registration')
    await f.registerIntent.mock.results[0].value
    await resumed.refresh()
    expect((await savedRenewals(f.context))[0].journal?.intentId).toBeUndefined()
    await expect(resumed.recover()).rejects.toThrow('batch stream interrupted')
    expect((await savedRenewals(f.context))[0].journal?.intentId).toBe('delayed-registration')
    expect(f.createBatchHandler.mock.calls[0][0]).toBe('delayed-registration')
    expect(f.registerIntent).toHaveBeenCalledOnce()
    expect(f.sign).toHaveBeenCalledOnce()
    expect(f.reserveVtxos).toHaveBeenCalledOnce()
    expect(f.releases[0]).not.toHaveBeenCalled()
  })

  it('does not rejoin an expired registration while checking for its indexed outcome', async () => {
    const f = await fixture()
    await expect(f.service.confirm(await f.service.prepare())).rejects.toThrow('batch stream interrupted')
    const row = (await savedRenewals(f.context))[0]
    const now = vi.spyOn(Date, 'now').mockReturnValue(row.journal!.message.expire_at * 1000)
    try {
      await expect(f.service.recover()).rejects.toThrow('expired')
      expect(f.join).toHaveBeenCalledOnce()
      expect(f.registerIntent).toHaveBeenCalledOnce()
      expect(f.releases[0]).not.toHaveBeenCalled()
    } finally { now.mockRestore() }
  })

  it('keeps the local hold if a second tab commits during the expiry inspection', async () => {
    const f = await fixture()
    await expect(f.service.confirm(await f.service.prepare())).rejects.toThrow('batch stream interrupted')
    const [active] = await savedRenewals(f.context)
    const committed = { ...active, journal: { ...active.journal!, commitmentTxid: 'cc'.repeat(32) } }
    const now = vi.spyOn(Date, 'now').mockReturnValue((active.journal!.message.expire_at + 601) * 1000)
    vi.mocked(f.wallet.indexerProvider.getVtxos).mockImplementationOnce(async () => {
      await saveRenewal(committed)
      return { vtxos: f.coins }
    })
    try {
      await expect(f.service.recover()).rejects.toThrow('cannot discard')
      expect(await savedRenewals(f.context)).toEqual([committed])
      expect(f.releases[0]).not.toHaveBeenCalled()
      expect(f.registerIntent).toHaveBeenCalledOnce()
    } finally { now.mockRestore() }
  })

  it('checks a second disjoint renewal when the first index lookup fails', async () => {
    const f = await fixture([{ value: 10000 }, { value: 2200, shares: 500n }])
    const shares = await f.service.prepare({ kind: 'shares', amount: 500n })
    await expect(f.service.confirm(shares)).rejects.toThrow('batch stream interrupted')
    const plain = createFundedPoolInputRenewal({ ...f.options, shareAssetId: undefined })
    await expect(plain.confirm(await plain.prepare())).rejects.toThrow('batch stream interrupted')
    const rows = await savedRenewals(f.context)
    expect(rows).toHaveLength(2)
    const index = vi.mocked(f.wallet.indexerProvider.getVtxos)
    index.mockClear()
    index.mockRejectedValueOnce(new Error('Read deadline'))
    await expect(f.service.refresh()).rejects.toThrow('Read deadline')
    expect(index).toHaveBeenCalledTimes(2)
    expect(index.mock.calls[0][0]).not.toEqual(index.mock.calls[1][0])
    expect(await savedRenewals(f.context)).toEqual(rows)
    expect(f.registerIntent).toHaveBeenCalledTimes(2)
  })

  async function committedRenewal() {
    const f = await fixture()
    await expect(f.service.confirm(await f.service.prepare())).rejects.toThrow('batch stream interrupted')
    const [active] = await savedRenewals(f.context)
    const journal = { ...active.journal!, commitmentTxid: 'cc'.repeat(32) }
    const committed = { ...active, journal }
    await saveRenewal(committed)
    expect(await savedRenewals(f.context)).toEqual([committed])
    return { f, committed, journal }
  }

  it.each([
    ['commitmentTxid', undefined],
    ['commitmentTxid', 'dd'.repeat(32)],
    ['intentId', undefined],
    ['intentId', 'replaced-registration'],
  ] as const)('rejects a stale IndexedDB writer changing committed %s to %s', async (field, value) => {
    const { f, committed, journal } = await committedRenewal()
    await expect(saveRenewal({ ...committed, journal: { ...journal, [field]: value } })).rejects.toThrow()
    expect(await savedRenewals(f.context)).toEqual([committed])
    expect(f.releases[0]).not.toHaveBeenCalled()
  })

  it('rejects a stale IndexedDB writer aborting a committed renewal', async () => {
    const { f, committed } = await committedRenewal()
    await expect(saveRenewal({ ...committed, state: 'aborted' })).rejects.toThrow()
    expect(await savedRenewals(f.context)).toEqual([committed])
    expect(f.releases[0]).not.toHaveBeenCalled()
  })

  it.each(['refresh', 'recover'] as const)('keeps a committed renewal in recovery during %s beyond the expiry margin', async action => {
    const { f, committed, journal } = await committedRenewal()
    const now = vi.spyOn(Date, 'now').mockReturnValue((journal.message.expire_at + 601) * 1000)
    try {
      if (action === 'refresh') await f.service.refresh()
      else await f.service.recover().catch(() => undefined)
      const pending = await savedRenewals(f.context)
      expect(pending).toHaveLength(1)
      expect(pending[0]).toEqual(committed)
      expect(f.states.at(-1)?.status).toBe('recovery')
      expect(f.releases[0]).not.toHaveBeenCalled()
      expect(f.join).toHaveBeenCalledOnce()
      expect(f.registerIntent).toHaveBeenCalledOnce()
    } finally { now.mockRestore() }
  })

  it('persists only the three context strings when the runtime context also owns a callback-bearing wallet', async () => {
    const f = await fixture(), runtimeContext = { ...f.context, wallet: f.wallet, eventCallback: (txs: Transaction[]) => txs }
    expect(() => structuredClone(runtimeContext)).toThrow()
    const stored: FundedPoolContext[] = [], original = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'renewals') stored.push(value.context)
      return original.call(this, value, key)
    })
    const service = createFundedPoolInputRenewal({ ...f.options, context: runtimeContext })
    const quote = await service.prepare()
    await expect(service.confirm(quote)).rejects.toThrow('batch stream interrupted')
    expect(f.registerIntent).toHaveBeenCalledOnce()
    expect(stored.length).toBeGreaterThan(0)
    for (const context of stored) {
      expect(context).toEqual(f.context)
      expect(Object.keys(context).sort()).toEqual(['network', 'operatorUrl', 'publicKey'])
      expect(() => structuredClone(context)).not.toThrow()
    }
  })
  it('prepares without signing and persists a signed fee-capped self output', async () => {
    const f = await fixture(), quote = await f.service.prepare({ kind: 'plain', amount: 5000n })
    expect(quote).toMatchObject({ estimatedFeeSats: '15', estimatedOutputSats: '9985', feeEstimateOnly: false })
    expect(f.sign).not.toHaveBeenCalled(); expect(f.reserveVtxos).not.toHaveBeenCalled()
    expect(Object.isFrozen(quote.inputs[0].outpoint)).toBe(true)
    await expect(f.service.confirm(quote)).rejects.toThrow('batch stream interrupted')
    const sent = f.registerIntent.mock.calls[0][0], proof = Transaction.fromPSBT(base64.decode(sent.proof))
    expect(proof.getOutput(0)).toMatchObject({ amount: 9985n, script: ArkAddress.decode(f.address).pkScript })
    expect(proof.getInput(1).tapScriptSig?.length).toBeGreaterThan(0)
    expect(f.states.at(-1)?.status).toBe('recovery'); expect(f.releases[0]).not.toHaveBeenCalled()
  })
  it('preserves the sole share asset on 330 sats and returns the fee sponsor as plain bitcoin', async () => {
    const f = await fixture([{ value: 330, shares: 500n }, { value: 1000 }, { value: 100000, shares: 99n, otherAsset: true }])
    const quote = await f.service.prepare({ kind: 'shares', amount: 500n })
    expect(quote.inputs.map(input => input.valueSats)).toEqual(['330', '1000'])
    expect(quote).toMatchObject({ estimatedFeeSats: '30', estimatedOutputSats: '1300' })
    await expect(f.service.confirm(quote)).rejects.toThrow('batch stream interrupted')
    const proof = Transaction.fromPSBT(base64.decode(f.registerIntent.mock.calls[0][0].proof)), groups = Extension.fromTx(proof).getAssetPacket()!.groups
    expect(groups).toHaveLength(1); expect(groups[0].inputs).toEqual([asset.AssetInput.create(1, 500n)])
    expect(groups[0].outputs).toEqual([asset.AssetOutput.create(0, 500n)])
    expect([proof.getOutput(0).amount, proof.getOutput(1).amount]).toEqual([330n, 970n])
    expect(f.createBatchHandler.mock.calls[0][2]).toEqual([{ address: f.address, amount: 330, assets: f.coins[0].assets }, { address: f.address, amount: 970, assets: [] }])
    expect(f.coins[2].isSpent).toBe(false)
  })
  it('rejects a higher fee or changed source before requesting a signature', async () => {
    const f = await fixture(), quote = await f.service.prepare(); f.fee('100')
    await expect(f.service.confirm(quote)).rejects.toThrow(/fee increased/)
    expect(f.sign).not.toHaveBeenCalled(); expect(f.registerIntent).not.toHaveBeenCalled()
    f.fee('10'); f.coins[0].value++
    await expect(f.service.confirm(quote)).rejects.toThrow(/inputs changed/); expect(f.sign).not.toHaveBeenCalled()
  })
  it('never posts when the mandatory registration-attempt journal cannot be saved', async () => {
    const f = await fixture(), quote = await f.service.prepare(), original = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (value.journal?.registrationAttempted === true) throw new DOMException('disk full', 'QuotaExceededError')
      return original.call(this, value, key)
    })
    await expect(f.service.confirm(quote)).rejects.toThrow('disk full')
    expect(f.registerIntent).not.toHaveBeenCalled(); expect(f.releases[0]).toHaveBeenCalledOnce()
  })
  it('never posts when the exact signed proof cannot be durably saved', async () => {
    const f = await fixture(), quote = await f.service.prepare(), original = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (value.journal?.proof) throw new DOMException('proof storage failed', 'QuotaExceededError')
      return original.call(this, value, key)
    })
    await expect(f.service.confirm(quote)).rejects.toThrow('proof storage failed')
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.registerIntent).not.toHaveBeenCalled(); expect(f.releases[0]).toHaveBeenCalledOnce()
  })
  it('does not release after a lost registration response and an empty journal read', async () => {
    const f = await fixture(), quote = await f.service.prepare()
    const original = IDBObjectStore.prototype.getAll
    f.registerIntent.mockImplementationOnce(async () => {
      vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore) {
        return original.call(this, 'unrelated-record')
      })
      throw new Error('registration response lost')
    })
    await expect(f.service.confirm(quote)).rejects.toThrow('registration response lost')
    expect(f.releases[0]).not.toHaveBeenCalled()
    expect(f.states.at(-1)?.status).toBe('recovery')
    await f.service.refresh()
    expect(f.states.at(-1)?.status).toBe('recovery')
    expect(f.registerIntent).toHaveBeenCalledOnce()
  })

  it('retains a lost registration response through restart and never signs from refresh', async () => {
    const f = await fixture(), quote = await f.service.prepare(); f.registerIntent.mockRejectedValueOnce(new Error('response lost'))
    await expect(f.service.confirm(quote)).rejects.toThrow('response lost'); f.service.dispose()
    expect(f.releases[0]).not.toHaveBeenCalled()
    const restored = { reserveVtxos: vi.fn(points => ({ outpoints: points, release: vi.fn() })) } as unknown as Wallet
    await restorePoolInputRenewalHolds(restored, f.context); expect(restored.reserveVtxos).toHaveBeenCalledWith([quote.inputs[0].outpoint])
    const resumed = createFundedPoolInputRenewal(f.options)
    await resumed.refresh(); expect(f.sign).toHaveBeenCalledOnce(); expect(f.registerIntent).toHaveBeenCalledOnce()
    await expect(resumed.recover()).rejects.toThrow(/registration is unknown/)
    expect(f.registerIntent).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce()
  })
  it('rejects a reviewed renewal when another tab saves an overlapping wager and allows a disjoint renewal', async () => {
    const f = await fixture([{ value: 10000 }, { value: 2200, shares: 500n }])
    const plain = await f.service.prepare({ kind: 'plain', amount: 5000n })
    const share = await f.service.prepare({ kind: 'shares', amount: 500n })
    expect(plain.inputs).toHaveLength(1)
    expect(share.inputs).toHaveLength(1)
    expect(share.inputs[0].outpoint).not.toEqual(plain.inputs[0].outpoint)
    const key = 'coinflip:beacon-order:v1:' + f.context.network + ':' + f.context.publicKey + ':lane:side'
    const wager = JSON.stringify({
      descriptor: { network: f.context.network, operatorUrl: f.context.operatorUrl, beacon: { games: 2 } },
      stage: { arkTxid: 'aa'.repeat(32), confirmed: false, submitted: true, inputOutpoints: [plain.inputs[0].outpoint] },
    })
    localStorage.setItem(key, wager)
    try {
      await expect(f.service.confirm(plain)).rejects.toThrow()
      expect(f.sign).not.toHaveBeenCalled()
      expect(f.registerIntent).not.toHaveBeenCalled()
      expect(localStorage.getItem(key)).toBe(wager)
      expect(await savedRenewals(f.context)).toHaveLength(0)
      await expect(f.service.confirm(share)).rejects.toThrow('batch stream interrupted')
      expect(f.registerIntent).toHaveBeenCalledOnce()
      const proof = Transaction.fromPSBT(base64.decode(f.registerIntent.mock.calls[0][0].proof))
      expect(hex.encode(proof.getInput(1).txid!)).toBe(share.inputs[0].outpoint.txid)
      expect(proof.getInput(1).index).toBe(share.inputs[0].outpoint.vout)
      expect(localStorage.getItem(key)).toBe(wager)
    } finally { localStorage.removeItem(key) }
  })

  it('blocks a competing reviewed renewal during and after a lost registration reply', async () => {
    const first = await fixture(), second = await fixture()
    const rival = createFundedPoolInputRenewal({ ...second.options, context: { ...first.context } })
    const quote = await first.service.prepare(), other = await rival.prepare()
    expect(quote.id).not.toBe(other.id)
    expect(quote.inputs.map(input => input.outpoint)).toEqual(other.inputs.map(input => input.outpoint))
    const entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<string>()
    void reply.promise.catch(() => {})
    first.registerIntent.mockImplementationOnce(() => { entered.resolve(); return reply.promise })
    const outcome = first.service.confirm(quote).catch(error => error)
    try {
      await Promise.race([entered.promise, outcome.then(error => { throw error })])
      const saved = await savedRenewals(first.context)
      expect(saved).toHaveLength(1)
      expect(saved[0]).toMatchObject({ quote: { id: quote.id }, journal: { registrationAttempted: true } })
      await expect(rival.confirm(other)).rejects.toThrow()
      expect(second.sign).not.toHaveBeenCalled()
      expect(second.registerIntent).not.toHaveBeenCalled()
      expect(await savedRenewals(first.context)).toEqual(saved)
      reply.reject(new Error('registration reply lost'))
      expect(await outcome).toEqual(new Error('registration reply lost'))
      await expect(rival.confirm(other)).rejects.toThrow()
      expect(first.registerIntent).toHaveBeenCalledOnce()
      expect(second.registerIntent).not.toHaveBeenCalled()
      expect(first.releases[0]).not.toHaveBeenCalled()
      expect(await savedRenewals(first.context)).toEqual(saved)
    } finally {
      reply.reject(new Error('registration reply lost'))
      await outcome
    }
  })

  it('rechecks competing transfer inputs after signing and before registration', async () => {
    const f = await fixture(), quote = await f.service.prepare()
    const key = 'coinflip:beacon-liquidity:v1:regtest:pool:' + f.context.publicKey
    const sign = f.sign.getMockImplementation()!
    f.sign.mockImplementationOnce(tx => {
      localStorage.setItem(key, JSON.stringify({ stage: { inputOutpoints: [quote.inputs[0].outpoint] } }))
      return sign(tx)
    })
    try {
      await expect(f.service.confirm(quote)).rejects.toThrow(/reserved/)
      expect(f.sign).toHaveBeenCalledOnce()
      expect(f.registerIntent).not.toHaveBeenCalled()
      expect(await savedRenewals(f.context)).toHaveLength(0)
    } finally { localStorage.removeItem(key) }
  })

  it('keeps disjoint pending renewals visible and releases a reservation retired in another tab', async () => {
    const f = await fixture([{ value: 10000 }, { value: 2200, shares: 500n }])
    const share = await f.service.prepare({ kind: 'shares', amount: 500n })
    await expect(f.service.confirm(share)).rejects.toThrow('batch stream interrupted')
    const plain = createFundedPoolInputRenewal({ ...f.options, shareAssetId: undefined })
    await plain.refresh()
    expect(f.states.at(-1)?.status).toBe('idle')
    const quote = await plain.prepare()
    await expect(plain.confirm(quote)).rejects.toThrow('batch stream interrupted')
    await expect(plain.recover()).rejects.toThrow('batch stream interrupted')
    expect(f.join).toHaveBeenCalledTimes(3)
    const rows = await savedRenewals(f.context)
    expect(rows).toHaveLength(2)
    await saveRenewal({ ...rows.find(row => row.quote.id === quote.id)!, state: 'aborted' })
    await f.service.refresh()
    expect(f.states.at(-1)?.status).toBe('recovery')
    expect(f.releases[1]).toHaveBeenCalledOnce()
    expect(f.releases[0]).not.toHaveBeenCalled()
    await plain.refresh()
    expect(f.states.at(-1)?.status).toBe('idle')
  })

  it('releases a terminal renewal before restoring the next tab’s saved wager on that same coin', async () => {
    const f = await fixture(), quote = await f.service.prepare()
    await expect(f.service.confirm(quote)).rejects.toThrow('batch stream interrupted')
    const observer = await fixture()
    await restorePoolHolds(observer.wallet, f.context)
    expect(observer.reserveVtxos).toHaveBeenCalledOnce()
    await refreshPoolHolds(observer.wallet)
    expect(observer.releases[0]).not.toHaveBeenCalled()
    const [active] = await savedRenewals(f.context)
    await saveRenewal({ ...active, state: 'aborted' })
    const key = 'coinflip:beacon-order:v1:regtest:' + f.context.publicKey
    const stage = { arkTxid: '22'.repeat(32), submitted: true, inputOutpoints: [quote.inputs[0].outpoint] }
    localStorage.setItem(key, JSON.stringify({ descriptor: { beacon: { games: 2 } }, stage }))
    try {
      await refreshPoolHolds(observer.wallet)
      expect(observer.releases[0]).toHaveBeenCalledOnce()
      expect(observer.reserveVtxos).toHaveBeenCalledTimes(2)
      expect(observer.releases[1]).not.toHaveBeenCalled()
      expect(observer.registerIntent).not.toHaveBeenCalled()
      expect(observer.sign).not.toHaveBeenCalled()
    } finally { localStorage.removeItem(key) }
  })

  it('resumes only by explicit recovery using the saved session and accepted intent', async () => {
    const f = await fixture(), quote = await f.service.prepare()
    await expect(f.service.confirm(quote)).rejects.toThrow('batch stream interrupted')
    await f.service.refresh(); expect(f.join).toHaveBeenCalledOnce()
    await expect(f.service.recover()).rejects.toThrow('batch stream interrupted')
    expect(f.join).toHaveBeenCalledTimes(2); expect(f.registerIntent).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce()
    const first = f.createBatchHandler.mock.calls[0], second = f.createBatchHandler.mock.calls[1]
    expect(first[0]).toBe(second[0]); expect(await first[3].getPublicKey()).toEqual(await second[3].getPublicKey())
    f.coins[0].isSpent = true; f.coins[0].settledBy = 'bb'.repeat(32)
    await f.service.refresh(); expect(f.releases[0]).not.toHaveBeenCalled()
  })
  it('uses the actual network lifetime plus 120 seconds and refuses unrelated assets or stale context', async () => {
    const f = await fixture([{ value: 10000, lifetime: 6200 }])
    await expect(f.service.prepare()).rejects.toThrow(/No eligible/)
    const production = createFundedPoolInputRenewal({ ...f.options, minimumLifetimeSeconds: 90428 })
    expect((await production.prepare()).inputs).toHaveLength(1)
    const other = await fixture([{ value: 10000, shares: 500n, otherAsset: true }])
    await expect(other.service.prepare()).rejects.toThrow(/No eligible/)
    const stale = await fixture(), quote = await stale.service.prepare(); stale.stale()
    await expect(stale.service.confirm(quote)).rejects.toThrow(/context changed/); expect(stale.registerIntent).not.toHaveBeenCalled()
  })
  it('funds a plain renewal with aging spendable coins and includes room for the fee', async () => {
    const f = await fixture([{ value: 25000, shares: 500n }, { value: 10000 }, { value: 550 }, { value: 20000, lifetime: 7000 }])
    const plain = createFundedPoolInputRenewal({ ...f.options, shareAssetId: undefined })
    const quote = await plain.prepare({ kind: 'plain', amount: 10000n })
    expect(quote.inputs.map(input => input.valueSats)).toEqual(['10000', '550'])
    expect(quote.inputs.flatMap(input => input.assets)).toEqual([])
    expect(quote).toMatchObject({ estimatedFeeSats: '25', estimatedOutputSats: '10525' })
    expect(f.wallet.getSpendableVtxos).toHaveBeenCalledWith(expect.objectContaining({ withRecoverable: false }))
  })
})
