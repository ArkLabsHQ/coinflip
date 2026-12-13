import 'fake-indexeddb/auto'
import { execFileSync } from 'node:child_process'
import { arkade, SingleKey, type Wallet } from '@arkade-os/sdk'
import { timeOfRound } from '@arkade-os/spellbook/quicknet'
import { discoverBeaconOrders, executeBeaconStep, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import {
  bootstrapPool, createPoolGameVault, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { expect, it, vi } from 'vitest'
import { createTestWallet, fundWallet, regtest, sleep } from '../../packages/e2e/src/helpers'
import { waitForIndexedResult } from '../../packages/e2e/src/test-helpers/await-beacon-index'
import { playTable, readTable, savedWagerIds } from './beaconTable'

const page = vi.hoisted(() => ({ pool: 'primary' }))
vi.mock('./arcadeLane', async original => ({ ...await original<object>(), get poolId() { return page.pool } }))
// Let the test drive the two keepers independently, including leaving Main stalled.
vi.mock('./beaconQueue', async original => ({ ...await original<object>(), shouldAssistQueue: () => false }))

it('settles a second vault while the first confirmed wager from the same wallet is waiting', async () => {
  const url = regtest.ark
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(url).hostname)
  expect(execFileSync('docker', ['inspect', '--format', '{{ index .Config.Labels "com.docker.compose.project" }}',
    regtest.prefix + 'arkd'], { encoding: 'utf8' }).trim()).toBe(regtest.project)
  const storage: Record<string, string> = {}
  vi.stubGlobal('localStorage', Object.assign(storage, {
    getItem: (key: string) => storage[key] ?? null,
    setItem: (key: string, value: string) => { storage[key] = value },
    removeItem: (key: string) => { delete storage[key] },
  }))
  const wallets: Wallet[] = []
  let keeper: arkade.Arkade | undefined
  try {
    for (const sats of [150_000, 150_000, 30_000]) {
      const w = await createTestWallet(SingleKey.fromRandomBytes(), { concurrentSpending: true })
      wallets.push(w)
      expect((await w.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(w, sats)
    }
    const [mainOwner, eastOwner, player] = wallets
    const client = await arkade.Arkade.connect({
      arkade: mainOwner.arkProvider, indexer: mainOwner.indexerProvider, network: mainOwner.network,
    })
    keeper = client
    const create = async (owner: Wallet, name: string) => {
      let journal: PoolBootstrapJournal | undefined
      const pool = await bootstrapPool(owner, {
        name, initialNavSats: '100000', network: 'regtest', operatorUrl: url, minHouseEdgeBps: 100, maxStakeBps: 2000,
        beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1 },
      }, { load: async () => journal, save: async next => { journal = structuredClone(next) } })
      const { descriptor } = pool
      const vault = createPoolGameVault(client, descriptor)
      const position = () => readPoolGamePosition(vault, descriptor, client.indexer!)
      const admit = async () => {
        const [order] = await waitForIndexedResult(name + ' wager', async () => {
          const orders = await discoverBeaconOrders(client, descriptor)
          return orders.length ? orders : undefined
        })
        const result = await executeBeaconStep(client, descriptor)
        expect(result.action).toBe('admitted')
        const head = await waitForIndexedResult(name + ' admission', async () => {
          const current = await position()
          return current?.coin.txid === result.txid ? current : undefined
        })
        const round = head.state.batch!.round
        return { orderTxid: order.coin.txid, txid: head.coin.txid, settle: async () => {
          await sleep(Math.max(0, timeOfRound(round) * 1000 + 1000 - Date.now()))
          const settlement = await executeBeaconStep(client, descriptor, { expectedRound: round })
          expect(settlement.action).toBe('settled')
          const receipt = settlement.receipts![0]
          expect(verifyFlipReceipt(receipt)).toBe(true)
          expect(receipt.orderTxid).toBe(order.coin.txid)
          return receipt
        } }
      }
      return { pool, position, admit }
    }
    const main = await create(mainOwner, 'Main'), east = await create(eastOwner, 'East')
    expect(main.pool.descriptor.controlAssetId).not.toBe(east.pool.descriptor.controlAssetId)
    const network = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('/api/beacon')
      ? Promise.resolve(Response.json({ ...(page.pool === 'primary' ? main : east).pool, recent: [] }))
      : network(input, init))
    const play = async () => {
      await readTable(player)
      return playTable(player, 500, 0, () => {})
    }
    const first = play()
    const previous = await Promise.race([main.admit(), first.then(() => { throw new Error('Main settled before admission') })])
    page.pool = 'east'
    const second = play()
    const next = await Promise.race([east.admit(), second.then(() => { throw new Error('East settled before admission') })])
    expect(await next.settle()).toEqual(await second)
    expect((await savedWagerIds(player)).ids).toEqual([next.orderTxid])
    expect((await main.position())?.coin.txid).toBe(previous.txid)
    page.pool = 'primary'
    expect((await savedWagerIds(player)).ids).toEqual([])
    expect(await previous.settle()).toEqual(await first)
    expect((await savedWagerIds(player)).ids).toEqual([previous.orderTxid])
    expect((await main.position())?.state.phase).toBe('idle')
    expect((await east.position())?.state.phase).toBe('idle')
  } finally {
    keeper?.dispose()
    await Promise.all(wallets.map(w => w.dispose()))
    vi.unstubAllGlobals()
  }
}, 180_000)
