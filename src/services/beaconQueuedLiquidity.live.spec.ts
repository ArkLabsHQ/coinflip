import 'fake-indexeddb/auto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { arkade, SingleKey, type Wallet } from '@arkade-os/sdk'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip'
import { executeBeaconStep } from 'arkade-coinflip/beacon-vault'
import { readLiquidityOrder } from 'arkade-coinflip/liquidity-input'
import { readPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  bootstrapPool, elasticDescriptors, readElasticPoolSnapshots, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { expect, it, vi } from 'vitest'
import { checkLiquidity, depositTable, readTable, withdrawTable } from './beaconTable'

it('opens four games, queues an Elastic deposit and redeems the new shares after reconnect', async () => {
  const envFile = process.env.REGTEST_ENV ?? fileURLToPath(new URL('../../.env.regtest.quicknet', import.meta.url))
  const config = Object.fromEntries(readFileSync(envFile, 'utf8').split(/\r?\n/).flatMap(line => {
    const pair = line.match(/^([A-Z0-9_]+)=(.*)$/)
    return pair ? [[pair[1], pair[2].trim()]] : []
  }))
  const ark = process.env.ARK_SERVER_URL ?? `http://127.0.0.1:${config.ARKD_PORT}`
  const esplora = process.env.ESPLORA_URL ?? `http://127.0.0.1:${config.MEMPOOL_WEB_PORT}/api`
  for (const endpoint of [ark, esplora]) expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(endpoint).hostname)
  expect(execFileSync('docker', ['inspect', '--format', '{{ index .Config.Labels "com.docker.compose.project" }}',
    `${config.REGTEST_CONTAINER_PREFIX}arkd`], { encoding: 'utf8' }).trim()).toBe(config.REGTEST_PROJECT)
  const env = { REGTEST_ENV: envFile, REGTEST_PROJECT: config.REGTEST_PROJECT,
    REGTEST_CONTAINER_PREFIX: config.REGTEST_CONTAINER_PREFIX, ARK_SERVER_URL: ark, ESPLORA_URL: esplora }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)

  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', new Proxy({
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  }, {
    ownKeys: target => [...Reflect.ownKeys(target), ...storage.keys()],
    getOwnPropertyDescriptor: (target, key) => typeof key === 'string' && storage.has(key)
      ? { configurable: true, enumerable: true, value: storage.get(key) }
      : Reflect.getOwnPropertyDescriptor(target, key),
  }))

  const wallets: Wallet[] = []
  let keeper: arkade.Arkade | undefined
  try {
    const { createTestWallet, fundWallet } = await import('../../packages/e2e/src/helpers')
    const { waitForIndexedResult } = await import('../../packages/e2e/src/test-helpers/await-beacon-index')
    const memberKey = SingleKey.fromRandomBytes()
    const founder = await createTestWallet(SingleKey.fromRandomBytes())
    wallets.push(founder)
    const member = await createTestWallet(memberKey)
    wallets.push(member)
    for (const wallet of wallets) expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    await fundWallet(founder, 150_000)
    await fundWallet(member, 50_000)
    const house = keeper = await arkade.Arkade.connect({
      arkade: founder.arkProvider, indexer: founder.indexerProvider, network: founder.network, identity: founder.identity,
    })
    let journal: PoolBootstrapJournal | undefined
    const { descriptor } = await bootstrapPool(founder, {
      name: 'Elastic regtest', network: 'regtest', operatorUrl: ark, initialNavSats: '100000',
      minHouseEdgeBps: 100, maxStakeBps: 2000,
      beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, depositFeeBps: 50, withdrawalFeeBps: 75,
        directAdmission: 1, pairedDirect: 1, drand: 'evmnet', fastSettlement: 1, elasticDirect: 1 },
    }, { load: async () => journal, save: async value => { journal = structuredClone(value) } })
    const [, ...games] = elasticDescriptors(descriptor)
    const state = async () => {
      const [snapshot, ...slots] = await readElasticPoolSnapshots(house, descriptor, founder.indexerProvider)
      if (!snapshot || slots.some(slot => !slot)) return
      return { descriptor, snapshot, recent: [],
        games: games.map((game, i) => ({ descriptor: game, snapshot: slots[i], recent: [] })) }
    }
    const elasticKeeper = { targets: () => [true, true, true, true], drain: vi.fn(), report: vi.fn() }
    const transition = async () => {
      const txid = await waitForIndexedResult('Elastic transition', async () => {
        const step = await executeBeaconStep(house, descriptor, { elasticKeeper, refundOrders: false })
        return step.action === 'liquidity' ? step.txid : undefined
      })
      return waitForIndexedResult('indexed bank and four games', async () => {
        const view = await state()
        return view?.snapshot.outpoint.txid === txid ? view : undefined
      })
    }
    let published = await waitForIndexedResult('Elastic bootstrap', state)
    for (let i = 0; i < 4; i++) {
      published = await transition()
      expect(published.snapshot.activeCount).toBe(i + 1)
    }
    const network = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/api/beacon') ? Promise.resolve(Response.json(published)) : network(input, init))
    const initial = await readTable(member)
    expect(initial).toMatchObject({ activeCount: 4, liquidityReady: true, navSats: 100_000, bankCashSats: 20_000 })
    expect(initial.games?.map(game => game.navSats)).toEqual([20_000, 20_000, 20_000, 20_000])
    const deposit = quoteVaultDeposit(100_000n, initial.supply, 10_000n, 50)
    const queued = await depositTable(member, 10_000, deposit.mintedShares)
    await waitForIndexedResult('deposit order', () => readLiquidityOrder(house, descriptor, queued.orderTxid))
    await member.dispose()
    wallets.pop()
    const restored = await createTestWallet(memberKey)
    wallets.push(restored)
    expect((await readTable(restored)).liquidityOrder).toEqual(queued)
    for (let i = 3; i >= 0; i--) {
      published = await transition()
      expect(published.snapshot.activeCount).toBe(i)
    }
    published = await transition()
    expect(await waitForIndexedResult('deposit fill', () => checkLiquidity(restored, queued.revision)))
      .toEqual({ txid: published.snapshot.outpoint.txid, refunded: false })
    const lot = await waitForIndexedResult('new share lot', async () =>
      (await readTable(restored)).shareLots.find(lot => lot.shares === deposit.mintedShares && lot.ready))
    const exit = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, lot.shares, 75)
    const redemption = await withdrawTable(restored, lot.shares, exit.payoutSats, { txid: lot.txid, vout: lot.vout })
    await waitForIndexedResult('redemption order', () => readLiquidityOrder(house, descriptor, redemption.orderTxid))
    published = await transition()
    expect(await waitForIndexedResult('redemption fill', () => checkLiquidity(restored, redemption.revision)))
      .toEqual({ txid: published.snapshot.outpoint.txid, refunded: false })
    expect(await readPoolActivity(house, descriptor, published.snapshot, { requireCurrent: true })).toMatchObject({
      depositsSats: '10000', withdrawalsSats: String(exit.payoutSats), feesSats: String(deposit.feeSats + exit.feeSats),
      gamePnlSats: '0', equitySats: String(exit.nextNavSats), supply: String(initial.supply),
    })
  } finally {
    await keeper?.dispose()
    await Promise.all(wallets.map(wallet => wallet.dispose()))
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
}, 240_000)
