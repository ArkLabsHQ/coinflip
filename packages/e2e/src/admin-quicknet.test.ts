import { arkade, ArkAddress, ArkError, Extension, SingleKey, Transaction } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import Database from 'better-sqlite3'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import request from 'supertest'
import { assertRecentQuicknetCheck, quicknetCheck } from 'arkade-coinflip/dist/quicknet-check'
import { BEACON_SCHEMA } from 'arkade-coinflip-server'
import { KeeperFinalizer } from 'arkade-coinflip-server/dist/beacon/finalizer.js'
import { SQLiteFinalizations } from 'arkade-coinflip-server/dist/beacon/finalization-store.js'
import { createQuicknetRoutes, restoreCheckHold } from 'arkade-coinflip-server/dist/admin/quicknet.js'
import { AdminWork } from 'arkade-coinflip-server/dist/shutdown.js'
import { createTestWallet, fundWallet, regtest } from './helpers'
import { waitForIndexedResult } from './test-helpers/await-beacon-index'
import { sqlite } from './test-helpers/keeper-store'

const endpoint = '/api/admin/quicknet'

it.each(['normal', 'rejected proof', 'lost funding confirmation'] as const)(
  'funds and reconciles the Quicknet check through the dashboard after %s', async mode => {
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
    const dir = mkdtempSync(join(tmpdir(), 'arcade-admin-check-'))
    const filename = join(dir, 'operator.sqlite')
    let db = new Database(filename)
    let wallet: Awaited<ReturnType<typeof createTestWallet>> | undefined
    let client: arkade.Arkade | undefined
    let work = new AdminWork()
    try {
      db.exec(BEACON_SCHEMA)
      const owner = wallet = await createTestWallet(SingleKey.fromRandomBytes())
      expect((await owner.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(owner, 12_000)
      const provider = owner.arkProvider
      const indexer = owner.indexerProvider
      client = await arkade.Arkade.connect({ arkade: provider, indexer, network: owner.network })
      const recipient = hex.encode(ArkAddress.decode(await owner.getAddress()).pkScript)
      const check = quicknetCheck(client, recipient)
      const checkScript = hex.encode(ArkAddress.decode(check.address).pkScript)
      let lost = false
      const app = () => {
        const store = sqlite(db)
        const get = store.get
        // One-shot operators can finish at submit. Interrupt the shared confirmation boundary.
        store.get = async <T>(query: string, values: unknown[] = []) => {
          if (mode === 'lost funding confirmation' && !lost && query.startsWith('UPDATE beacon_operator_check') &&
              JSON.parse(String(values[0])).confirmed) {
            lost = true
            throw new Error('dropped indexed funding confirmation')
          }
          return get<T>(query, values)
        }
        const finalizer = new KeeperFinalizer(provider, indexer, new SQLiteFinalizations(store))
        return express().use(express.json()).use(createQuicknetRoutes(owner, store, work, {
          checkProvider: finalizer.provider, checkCutoff: 0,
        }))
      }
      let api = request(app())

      const submit = provider.submitTx.bind(provider)
      const fundingAttempts: string[] = []
      const proofAttempts: string[] = []
      const submitted = jest.spyOn(provider, 'submitTx').mockImplementation(async (psbt, checkpoints) => {
        const tx = Transaction.fromPSBT(base64.decode(psbt))
        const outputs = Array.from({ length: tx.outputsLength }, (_, index) => tx.getOutput(index))
        if (outputs.some(out => out.amount === BigInt(check.amount) && out.script && hex.encode(out.script) === checkScript)) {
          fundingAttempts.push(tx.id)
        }
        if (outputs.some(out => out.script && Extension.isExtension(out.script)) && Extension.fromTx(tx).getPacketByType(45)) {
          proofAttempts.push(tx.id)
          if (mode === 'rejected proof' && proofAttempts.length === 1) {
            throw new ArkError(1, 'unsupported pubkey scheme', 'INVALID_ARK_PSBT', { tx: psbt })
          }
        }
        return submit(psbt, checkpoints)
      })
      const finalized = jest.spyOn(provider, 'finalizeTx')
      const read = async () => (await api.get(endpoint).expect(200)).body
      const invalid = (status: number) => {
        expect(status).toBeGreaterThanOrEqual(400)
        expect(status).toBeLessThan(500)
      }

      const ready = await read()
      expect(ready).toMatchObject({ status: 'ready', address: check.address, amount: 1000, round: check.round })
      expect(ready.revision).toEqual(expect.any(String))
      expect((await read()).revision).toBe(ready.revision)
      invalid((await api.post(endpoint).type('text').send(JSON.stringify({ action: 'run', revision: ready.revision }))).status)
      invalid((await api.post(endpoint).send({ action: 'run', revision: ready.revision, amount: 1001 })).status)
      expect(submitted).not.toHaveBeenCalled()
      expect(finalized).not.toHaveBeenCalled()

      const run = { action: 'run', revision: ready.revision }
      await api.post(endpoint).send(run).expect(mode === 'lost funding confirmation' ? 503 : 200)
      expect(fundingAttempts).toHaveLength(1)
      invalid((await api.post(endpoint).send(run)).status)
      expect(fundingAttempts).toHaveLength(1)

      await work.drain()
      db.close()
      db = new Database(filename)
      work = new AdminWork()
      await restoreCheckHold(owner, sqlite(db))
      api = request(app())
      const counts = [submitted.mock.calls.length, finalized.mock.calls.length]
      const resumed = await waitForIndexedResult('funded Quicknet check after restart', async () => {
        const state = await read()
        return state.outpoint && ['funded', 'verified'].includes(state.status) ? state : undefined
      })
      expect([submitted.mock.calls.length, finalized.mock.calls.length]).toEqual(counts)
      const fundingTxid = fundingAttempts[0]
      expect(resumed.outpoint).toMatch(new RegExp(`^${fundingTxid}:[0-9]+$`))

      let expected: 'verified' | 'refunded' = 'verified'
      if (mode === 'rejected proof') {
        expect(resumed.status).toBe('funded')
        expect(proofAttempts).toHaveLength(1)
        await expect(assertRecentQuicknetCheck(client, resumed.outpoint)).rejects.toThrow('indexed Quicknet proof spend')
        await api.post(endpoint).send({ action: 'refund', revision: resumed.revision }).expect(200)
        expected = 'refunded'
      } else if (mode === 'lost funding confirmation') {
        expect(lost).toBe(true)
        if (resumed.status === 'funded') {
          await api.post(endpoint).send({ action: 'retry', revision: resumed.revision }).expect(200)
        }
      }
      const result = await waitForIndexedResult('returned Quicknet check', async () => {
        const state = await read()
        return state.status === expected ? state : undefined
      })
      expect(result.outpoint).toBe(resumed.outpoint)
      expect(result.txid).toMatch(/^[a-f0-9]{64}$/)
      const returned = await waitForIndexedResult('Quicknet return output', async () => {
        const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: result.txid, vout: 0 }], spendableOnly: false })
        return vtxos[0]
      })
      expect(returned).toMatchObject({ txid: result.txid, vout: 0, script: recipient, value: check.amount })
      if (expected === 'verified') {
        await expect(assertRecentQuicknetCheck(client, resumed.outpoint)).resolves.toBe(result.fundedAt)
      } else {
        await expect(assertRecentQuicknetCheck(client, resumed.outpoint)).rejects.toThrow('indexed Quicknet proof spend')
      }
      expect(proofAttempts).toHaveLength(1)
      expect(fundingAttempts).toHaveLength(1)
    } finally {
      await work.drain()
      jest.restoreAllMocks()
      await client?.dispose()
      await wallet?.dispose()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  120_000,
)
