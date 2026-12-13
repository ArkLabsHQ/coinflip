import { arkade, ArkAddress, asset, getAllNormalizedVtxos, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { bootstrapPool, type PoolBootstrapJournal } from 'arkade-coinflip/dist/pool-game-vault'
import { assertRecentQuicknetCheck, quicknetCheck, verifyAdmissionRecovery } from 'arkade-coinflip/dist/quicknet-check'
import { OperatorProofGate } from 'arkade-coinflip-server'
import { createTestWallet, fundWallet, regtest } from './helpers'
import { waitForIndexedResult } from './test-helpers/await-beacon-index'

it.each([
  { scheme: 'Quicknet', mixed: false, drand: undefined },
  { scheme: 'Quicknet', mixed: true, drand: undefined },
  { scheme: 'drand evmnet', mixed: true, drand: 'evmnet' },
] as const)('checks $scheme at funding and across interrupted genesis writes (mixed=$mixed)', async ({ mixed, drand }) => {
  const alternate = drand === 'evmnet' ? undefined : 'evmnet'
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
  const wallet = await createTestWallet(SingleKey.fromRandomBytes())
  let client: arkade.Arkade | undefined
  try {
    expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    await fundWallet(wallet, 10_000)
    const indexer = wallet.indexerProvider
    client = await arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer, network: wallet.network })
    const recipient = hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)
    const check = quicknetCheck(client, recipient, drand)
    expect(check.round).toBe(drand === 'evmnet' ? 22_936_000 : 34_757_129)
    expect(check.address).not.toBe(quicknetCheck(client, recipient, alternate).address)
    const script = hex.encode(ArkAddress.decode(check.address).pkScript)
    let journal: PoolBootstrapJournal | undefined
    let gate = new OperatorProofGate()
    let interrupt: 'prepared' | 'intent' | 'crash' | 'expire' | undefined
    let proofClock: jest.SpyInstance | undefined
    let expiry = 0
    const currentProof = (point?: string) => assertRecentQuicknetCheck(client!, point, drand)
    const setup = (quicknetCheck: string) => bootstrapPool(wallet, {
      name: 'Proof gate', network: 'regtest', operatorUrl: regtest.ark, initialNavSats: '5000',
      minHouseEdgeBps: 100, maxStakeBps: 2000, quicknetCheck,
      beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75, admissionProof: 1, ...(mixed && { atomicLiquidity: 1 as const }), ...(drand && { drand }) },
    }, {
      load: async () => journal,
      assertProofCurrent: at => gate.assertCurrent(at, drand),
      save: async next => {
        journal = structuredClone(next)
        if (interrupt === 'prepared' && next.genesis?.submitted === false) gate.reject('other', true, drand)
        if (next.genesis?.submitted && !next.genesis.confirmed) {
          if (interrupt === 'intent') gate.reject('other', true, drand)
          if (interrupt === 'crash') throw new Error('lost journal acknowledgment')
          if (interrupt === 'expire') proofClock = jest.spyOn(Date, 'now').mockReturnValue(expiry)
        }
      },
    })
    await expect(currentProof()).rejects.toThrow('funding outpoint')
    for (const path of ['refund', 'check'] as const) {
      await wallet.send({ recipients: [{ address: check.address, amount: check.amount }] })
      const { txid, vout } = await waitForIndexedResult('probe funding', async () =>
        (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true })).find(c => c.value === check.amount))
      const point = { txid, vout }, key = txid + ':' + vout
      await expect(currentProof(key)).rejects.toThrow(/indexed .*proof spend/i)
      expect(await check.inspect(point)).toEqual({ status: 'funded' })
      if (path === 'refund' && drand === undefined) {
        const failed = jest.spyOn(wallet.arkProvider, 'submitTx').mockRejectedValueOnce(new Error('unsupported pubkey scheme'))
        await expect(check.submit(point, 'check')).rejects.toThrow('unsupported pubkey scheme')
        failed.mockRestore()
        expect(await check.inspect(point)).toEqual({ status: 'funded' })
      }
      // Exercise the real two-step operator route. Accepted inputs and the
      // transaction packet may already be visible before a return exists.
      const finalize = wallet.arkProvider.finalizeTx.bind(wallet.arkProvider)
      const pending = jest.spyOn(wallet.arkProvider, 'finalizeTx').mockImplementationOnce(async (...args) => {
        const [id] = args
        try {
          const accepted = await waitForIndexedResult('accepted drand check input', async () => {
            const row = (await indexer.getVtxos({ outpoints: [point], spendableOnly: false })).vtxos[0]
            return row?.arkTxId === id && row.spentBy ? row : undefined
          })
          expect(accepted.spentBy).toMatch(/^[a-f0-9]{64}$/)
          expect((await indexer.getVtxos({ outpoints: [{ txid: id, vout: 0 }], spendableOnly: false })).vtxos).toEqual([])
          expect(await check.inspect(point)).toEqual({ status: 'pending', txid: id })
          await expect(currentProof(key)).rejects.toThrow(/indexed .*proof spend/i)
        } finally {
          // No other request can have finalized this fresh test output.
          await finalize(...args)
        }
      })
      let spend: string
      try {
        spend = await check.submit(point, path)
        expect(pending).toHaveBeenCalledTimes(1)
      } finally { pending.mockRestore() }
      const result = await waitForIndexedResult('probe return', async () => {
        const index = await check.inspect(point)
        return index.txid === spend && index.status !== 'pending' ? index : undefined
      })
      expect(result.status).toBe(path === 'check' ? 'verified' : 'refunded')
      const returned = await waitForIndexedResult('drand check return output', async () => {
        const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: spend, vout: 0 }], spendableOnly: false })
        return vtxos[0]
      })
      expect(returned).toMatchObject({ txid: spend, vout: 0, value: check.amount, script: recipient })
      await expect(check.submit(point, path)).rejects.toThrow('no longer spendable')
      const fundedAt = result.fundedAt!
      const marker = { outpoint: key, rejectedAt: fundedAt - 1000, fundedAt, resumedAt: fundedAt + 1, ...(drand && { drand }) }
      if (path === 'refund') {
        await expect(verifyAdmissionRecovery(client, marker)).rejects.toThrow(/indexed .*proof spend/i)
        await expect(setup(key)).rejects.toThrow(/indexed .*proof spend/i)
        expect(journal).toBeUndefined()
      } else {
        await expect(currentProof(key)).resolves.toBe(fundedAt)
        await expect(assertRecentQuicknetCheck(client, key, alternate)).rejects.toThrow(/check script/i)
        await expect(verifyAdmissionRecovery(client, { ...marker, drand: alternate })).rejects.toThrow(/check script/i)
        const clock = jest.spyOn(Date, 'now').mockReturnValue(result.fundedAt! + 900_001)
        try {
          await expect(currentProof(key)).rejects.toThrow('last 15 minutes')
          await expect(verifyAdmissionRecovery(client, marker)).resolves.toBe(true)
          for (const invalid of [{ fundedAt: fundedAt - 1 }, { resumedAt: fundedAt - 1 }, { rejectedAt: fundedAt },
            { resumedAt: fundedAt + 900_001 }, { rejectedAt: 0 }]) {
            await expect(verifyAdmissionRecovery(client, { ...marker, ...invalid })).resolves.toBe(false)
          }
          clock.mockReturnValue(result.fundedAt! - 1)
          await expect(currentProof(key)).rejects.toThrow('last 15 minutes')
        } finally { clock.mockRestore() }
        const sent = jest.spyOn(wallet.arkProvider, 'submitTx')
        try {
          interrupt = 'prepared'
          await expect(setup(key)).rejects.toThrow(/rejected .* batch/i)
          expect(journal?.genesis?.submitted).toBe(false)
          interrupt = undefined
          await expect(setup(key)).rejects.toThrow(/rejected .* batch/i)
          gate.recovered('other', drand)
          await expect(setup(key)).rejects.toThrow('after the last operator rejection')
          expect(sent).not.toHaveBeenCalled()
          const original = journal!.genesis!
          // A sibling can fail after the last pre-save check. A durable intent is
          // not evidence that the first request reached the operator.
          gate = new OperatorProofGate()
          interrupt = 'intent'
          await expect(setup(key)).rejects.toThrow(/rejected .* batch/i)
          expect(sent).not.toHaveBeenCalled()
          expect(journal!.genesis!.arkTx).toBe(original.arkTx)
          gate = new OperatorProofGate()
          interrupt = 'expire'
          expiry = fundedAt + 900_001
          try { await expect(setup(key)).rejects.toThrow('last 15 minutes') }
          finally { proofClock?.mockRestore() }
          expect(sent).not.toHaveBeenCalled()
          interrupt = 'crash'
          await expect(setup(key)).rejects.toThrow('lost journal acknowledgment')
          expect(journal!.genesis!.submitted).toBe(true)
          interrupt = undefined
          gate = new OperatorProofGate(['other'])
          await expect(setup(key)).rejects.toThrow('every pool')
          gate.restored('other', fundedAt, 'unresolved', drand)
          await expect(setup(key)).rejects.toThrow(/rejected .* batch/i)
          gate.recovered('unresolved', drand)
          await expect(setup(key)).rejects.toThrow('after the last operator rejection')
          expect(journal!.genesis!.checkpointTxs).toEqual(original.checkpointTxs)
          expect(sent).not.toHaveBeenCalled()
        } finally { sent.mockRestore() }
        // A separate run with no contradictory evidence can commit this exact plan.
        gate = new OperatorProofGate()
        gate.reject('other-chain', true, alternate)
        const plannedId = journal!.genesis!.arkTxid
        const { descriptor, snapshot } = await setup(key)
        expect(descriptor.controlAssetId).toBe(asset.AssetId.create(plannedId, 0).toString())
        expect(descriptor.beacon.atomicLiquidity === 1).toBe(mixed)
        expect(descriptor.beacon.drand).toBe(drand)
        expect(descriptor.beacon.admissionProof).toBe(1)
        expect(snapshot.navSats).toBe('5000')
        gate.reject('other', true, drand)
        expect((await setup('invalid-after-funding')).descriptor).toEqual(descriptor)
      }
    }
  } finally {
    await client?.dispose()
    await wallet.dispose()
  }
}, 120_000)
