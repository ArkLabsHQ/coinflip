import { arkade, ArkAddress, getAllNormalizedVtxos, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizations } from './test-helpers/keeper-store'
import { KeeperFinalizer } from 'arkade-coinflip-server/dist/beacon/finalizer.js'
import { assertRecentQuicknetCheck, quicknetCheck } from 'arkade-coinflip/dist/quicknet-check'
import { createTestWallet, fundWallet, regtest } from './helpers'
import { waitForIndexedResult } from './test-helpers/await-beacon-index'

it.each(['finalize request', 'submit reply', 'finalize reply'] as const)('recovers a lost %s across a keeper restart', async lost => {
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
  const wallet = await createTestWallet(SingleKey.fromRandomBytes())
  const dir = mkdtempSync(join(tmpdir(), 'coinflip-keeper-'))
  const filename = join(dir, 'keeper.sqlite')
  let db = new Database(filename)
  let client: arkade.Arkade | undefined
  try {
    expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    const { arkProvider: provider, indexerProvider: indexer, network } = wallet
    const keeper = new KeeperFinalizer(provider, indexer, finalizations(db))
    const scope = lost === 'finalize request' ? 'liquidity' : lost === 'submit reply' ? 'wager' : 'keeper'
    client = await arkade.Arkade.connect({ arkade: keeper.providerFor(scope), indexer, network })
    const recipient = hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)
    const check = quicknetCheck(client, recipient)
    const script = hex.encode(ArkAddress.decode(check.address).pkScript)
    await fundWallet(wallet, 10_000)
    await wallet.send({ recipients: [{ address: check.address, amount: check.amount }] })
    const { txid, vout } = await waitForIndexedResult('probe funding', async () =>
      (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true })).find(coin => coin.value === check.amount))
    const point = { txid, vout }

    const submit = provider.submitTx.bind(provider)
    const finalize = provider.finalizeTx.bind(provider)
    const submissions = jest.spyOn(provider, 'submitTx')
    const finalizationsSent = jest.spyOn(provider, 'finalizeTx')
    let accepted: string | undefined
    submissions.mockImplementation(async (...args) => {
      const result = await submit(...args)
      accepted = result.arkTxid
      if (lost === 'submit reply') throw new Error('dropped submit reply')
      return result
    })
    let confirmed = 0
    finalizationsSent.mockImplementation(async (...args) => {
      await finalize(...args)
      confirmed++
      if (lost === 'finalize reply' && confirmed === 1) throw new Error('dropped finalize reply')
    })
    if (lost === 'finalize request') finalizationsSent.mockRejectedValueOnce(new Error('dropped finalize request'))

    try {
      await expect(check.submit(point, 'check')).rejects.toThrow('dropped ' + lost)
      expect(accepted).toMatch(/^[a-f0-9]{64}$/)
      expect(confirmed).toBe(lost === 'finalize reply' ? 1 : 0)
      await waitForIndexedResult('accepted probe', async () => {
        const receipt = await check.inspect(point)
        const expected = lost === 'finalize reply' ? 'verified' : 'pending'
        return receipt.status === expected && receipt.txid === accepted ? receipt : undefined
      })
      db.close()
      db = new Database(filename)
      const store = finalizations(db).scoped(scope)
      const [saved, ...extra] = await store.page(0, 4)
      expect(extra).toHaveLength(0)
      expect(saved.intent.txid).toBe(accepted)
      expect(Boolean(saved.intent.signed)).toBe(lost !== 'submit reply')
      const before = finalizationsSent.mock.calls.length
      if (lost === 'submit reply') {
        // Withheld or unsigned index responses must leave the intent alone.
        const withheld = jest.spyOn(indexer, 'getVirtualTxs').mockResolvedValueOnce({ txs: saved.intent.checkpoints })
        try { await new KeeperFinalizer(provider, indexer, store).recover() }
        finally { withheld.mockRestore() }
        expect((await store.page(0, 1))[0].intent.signed).toBeUndefined()
      } else if (lost === 'finalize request') {
        const { arkTx, checkpoints } = saved.intent
        await expect(new KeeperFinalizer(provider, indexer, store).provider.submitTx(arkTx, checkpoints))
          .rejects.toThrow('already accepted')
        const version = jest.spyOn(provider, 'getInfo').mockResolvedValueOnce({ ...await provider.getInfo(), version: 'unknown' })
        try { await new KeeperFinalizer(provider, indexer, store).recover() }
        finally { version.mockRestore() }
        expect((await store.page(0, 1)).length).toBe(1)
      }
      expect(finalizationsSent.mock.calls.length).toBe(before)

      const restarted = new KeeperFinalizer(provider, indexer, store)
      if (lost === 'finalize reply') {
        // Hide the real successor for one scan. This forces an actual same-ID
        // replay against the pinned operator after successful finalization.
        const read = indexer.getVtxos.bind(indexer)
        const lag = jest.spyOn(indexer, 'getVtxos').mockImplementation(async options => {
          const result = await read(options)
          return { ...result, vtxos: result.vtxos.filter(coin => coin.txid !== accepted) }
        })
        try { await restarted.recover() } finally { lag.mockRestore() }
        expect((await store.page(0, 1)).length).toBe(1)
        expect(finalizationsSent.mock.calls.map(args => args[0])).toEqual([accepted, accepted])
      } else await restarted.recover()
      const receipt = await waitForIndexedResult('verified probe return', async () => {
        const result = await check.inspect(point)
        return result.status === 'verified' && result.txid === accepted ? result : undefined
      })
      expect(receipt.status).toBe('verified')
      await assertRecentQuicknetCheck(client, txid + ':' + vout)
      await restarted.recover()
      expect(await store.page(0, 4)).toHaveLength(0)
      expect(submissions.mock.calls.length).toBe(1)
      expect(finalizationsSent.mock.calls.length).toBe(lost === 'submit reply' ? 1 : 2)
      expect(confirmed).toBe(lost === 'finalize reply' ? 2 : 1)
    } finally {
      submissions.mockRestore()
      finalizationsSent.mockRestore()
    }
  } finally {
    db.close()
    await client?.dispose()
    await wallet.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)

it('observes both indexed returns while every wager recovery POST is still waiting for its reply', async () => {
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
  const wallet = await createTestWallet(SingleKey.fromRandomBytes())
  const db = new Database(':memory:')
  const store = finalizations(db)
  const wagers = store.scoped('wager')
  const { arkProvider: provider, indexerProvider: indexer, network } = wallet
  let client: arkade.Arkade | undefined
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const reader = new KeeperFinalizer(provider, indexer, store)
  try {
    expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    const keeper = new KeeperFinalizer(provider, indexer, store)
    client = await arkade.Arkade.connect({ arkade: keeper.providerFor('wager'), indexer, network })
    const recipient = hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)
    const check = quicknetCheck(client, recipient)
    const script = hex.encode(ArkAddress.decode(check.address).pkScript)
    await fundWallet(wallet, 10_000)
    for (let i = 0; i < 2; i++) await wallet.send({ recipients: [{ address: check.address, amount: check.amount }] })
    const points = await waitForIndexedResult('two probe inputs', async () => {
      const owned = (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true })).filter(c => c.value === check.amount)
      return owned.length === 2 ? owned.map(({ txid, vout }) => ({ txid, vout })) : undefined
    })
    const finalize = provider.finalizeTx.bind(provider)
    const submitted = jest.spyOn(provider, 'submitTx')
    const stop = async () => { throw new Error('dropped before finalize') }
    const calls = jest.spyOn(provider, 'finalizeTx').mockImplementationOnce(stop).mockImplementationOnce(stop)
      .mockImplementation(async (...args) => { await finalize(...args); await held })
    for (const point of points) await expect(check.submit(point, 'check')).rejects.toThrow('dropped before finalize')
    await waitForIndexedResult('two accepted inputs', async () => {
      const states = await Promise.all(points.map(point => check.inspect(point)))
      return states.every(s => s.status === 'pending') ? true : undefined
    })
    expect((await store.page(0, 4)).length).toBe(0)
    expect((await wagers.page(0, 4)).length).toBe(2)
    const pass = reader.recover()
    await waitForIndexedResult('two finalized returns', async () => {
      const states = await Promise.all(points.map(point => check.inspect(point)))
      return states.every(s => s.status === 'verified') ? true : undefined
    })
    let drained = false
    const drain = reader.drain().then(() => { drained = true })
    await reader.recover()
    expect(await wagers.page(0, 4)).toHaveLength(0)
    expect(drained).toBe(false)
    expect(submitted).toHaveBeenCalledTimes(2)
    expect(calls).toHaveBeenCalledTimes(4)
    release()
    await Promise.all([pass, drain])
    expect(drained).toBe(true)
  } finally {
    release()
    await reader.drain()
    jest.restoreAllMocks()
    db.close()
    await client?.dispose()
    await wallet.dispose()
  }
}, 120_000)

it('clears an indexed wager while both restart recovery slots wait for operator info', async () => {
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
  const wallet = await createTestWallet(SingleKey.fromRandomBytes())
  const dir = mkdtempSync(join(tmpdir(), 'coinflip-keeper-preflight-'))
  const filename = join(dir, 'keeper.sqlite')
  let db = new Database(filename)
  const { arkProvider: provider, indexerProvider: indexer, network } = wallet
  let client: arkade.Arkade | undefined
  let reader: KeeperFinalizer | undefined
  let pass: Promise<void> | undefined
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    const keeper = new KeeperFinalizer(provider, indexer, finalizations(db))
    client = await arkade.Arkade.connect({ arkade: keeper.providerFor('wager'), indexer, network })
    const recipient = hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)
    const check = quicknetCheck(client, recipient)
    const script = hex.encode(ArkAddress.decode(check.address).pkScript)
    await fundWallet(wallet, 15_000)
    for (let i = 0; i < 3; i++) await wallet.send({ recipients: [{ address: check.address, amount: check.amount }] })
    const points = await waitForIndexedResult('three probe inputs', async () => {
      const owned = (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true })).filter(coin => coin.value === check.amount)
      return owned.length === 3 ? owned.map(({ txid, vout }) => ({ txid, vout })) : undefined
    })

    const finalize = provider.finalizeTx.bind(provider)
    const submitted = jest.spyOn(provider, 'submitTx')
    const blocked = jest.spyOn(provider, 'finalizeTx').mockRejectedValue(new Error('dropped before finalize'))
    try {
      for (const point of points) await expect(check.submit(point, 'check')).rejects.toThrow('dropped before finalize')
    } finally { blocked.mockRestore() }

    db.close()
    db = new Database(filename)
    const store = finalizations(db)
    const wagers = store.scoped('wager')
    const rows = await wagers.page(0, 4)
    expect(rows).toHaveLength(3)
    const [first, second, indexed] = rows.map(row => row.intent)
    const recoveryIds = [first.txid, second.txid]
    expect(indexed.signed).toBeDefined()
    expect(await store.page(0, 4)).toHaveLength(0)
    await waitForIndexedResult('three accepted inputs', async () => {
      const states = await Promise.all(points.map(point => check.inspect(point)))
      return states.every(state => state.status === 'pending') ? true : undefined
    })

    const info = await provider.getInfo()
    const preflight = jest.spyOn(provider, 'getInfo').mockImplementation(async () => { await held; return info })
    const posted = jest.spyOn(provider, 'finalizeTx')
    reader = new KeeperFinalizer(provider, indexer, store)
    pass = reader.recover()
    await waitForIndexedResult('two held recovery reads', async () => preflight.mock.calls.length === 2 ? true : undefined)

    // Let the operator complete the third intent while both recovery workers await getInfo.
    await finalize(indexed.txid, indexed.signed!)
    await waitForIndexedResult('third probe return', async () => {
      const result = await check.inspect(points[2])
      return result.status === 'verified' && result.txid === indexed.txid ? result : undefined
    })
    await reader.recover()
    expect((await wagers.page(0, 4)).map(row => row.intent.txid)).toEqual(recoveryIds)
    expect(preflight).toHaveBeenCalledTimes(2)
    expect(posted).not.toHaveBeenCalled()
    expect(submitted).toHaveBeenCalledTimes(3)

    release()
    await pass
    expect(posted.mock.calls.map(([txid]) => txid).sort()).toEqual(recoveryIds.sort())
    await waitForIndexedResult('remaining probe returns', async () => {
      const states = await Promise.all(points.slice(0, 2).map(point => check.inspect(point)))
      return states.every(state => state.status === 'verified') ? true : undefined
    })
    // The writer's old page horizon ended at the removed third row. Cross it
    // and let the next normal sweep revisit the first two indexed returns.
    await reader.recover()
    await reader.recover()
    expect((await wagers.page(0, 4)).map(row => row.intent.txid)).toEqual([])
    expect(posted).toHaveBeenCalledTimes(2)
    expect(submitted).toHaveBeenCalledTimes(3)
  } finally {
    release()
    await pass
    await reader?.drain()
    jest.restoreAllMocks()
    db.close()
    await client?.dispose()
    await wallet.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)
