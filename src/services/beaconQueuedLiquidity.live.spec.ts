import 'fake-indexeddb/auto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { arkade, SingleKey, Transaction, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip'
import { executeBeaconStep, stageBeaconOrder, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { timeOfRound } from 'arkade-coinflip/beacon'
import { readLiquidityOrder, stageLiquidityOrder } from 'arkade-coinflip/liquidity-input'
import { readPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, readPoolGamePosition,
  type PoolBootstrapJournal, type PoolBootstrapStage,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { expect, it, vi } from 'vitest'
import { checkLiquidity, depositTable, playTable, readTable, resumeLiquidity, withdrawTable } from './beaconTable'
import { restorePoolHolds } from './fundedPoolJournal'

it('queues liquidity in the browser, verifies mixed fills after reconnect, and resumes interrupted funding', async () => {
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

  let founder: Wallet | undefined
  let member: Wallet | undefined
  let memberTab: Wallet | undefined
  let player: Wallet | undefined
  let playerTab: Wallet | undefined
  let keeper: arkade.Arkade | undefined
  let playerClient: arkade.Arkade | undefined
  try {
    const { createTestWallet, fundWallet, sleep } = await import('../../packages/e2e/src/helpers')
    const { waitForIndexedResult, waitForVaultHead } = await import('../../packages/e2e/src/test-helpers/await-beacon-index')
    const memberKey = SingleKey.fromRandomBytes()
    const playerKey = SingleKey.fromRandomBytes()
    founder = await createTestWallet(SingleKey.fromRandomBytes())
    member = await createTestWallet(memberKey)
    player = await createTestWallet(playerKey)
    const rival = playerTab = await createTestWallet(playerKey)
    for (const wallet of [founder, member, player, rival]) expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    await fundWallet(founder, 150_000)
    await fundWallet(member, 50_000)
    await fundWallet(player, 20_000)
    const connect = (wallet: Wallet) => arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network })
    const house = keeper = await connect(founder)
    const activePlayer = player
    const game = playerClient = await connect(activePlayer)
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Queued liquidity regtest', network: 'regtest', operatorUrl: ark, initialNavSats: '100000',
      minHouseEdgeBps: 100, maxStakeBps: 2000,
      beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, depositFeeBps: 50, withdrawalFeeBps: 75 },
    }, { load: async () => journal, save: async (value) => { journal = structuredClone(value) } })
    const network = globalThis.fetch
    let publicHead = snapshot
    let serving = true, paused = false
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/api/beacon')) return network(input, init)
      return Promise.resolve(serving
        ? Response.json({ descriptor, snapshot: publicHead, recent: [], admissionPause: paused ? 'unsupported-proof' : undefined })
        : new Response(null, { status: 503 }))
    })

    const indexer = founder.indexerProvider
    const vault = createPoolGameVault(house, descriptor)
    const head = async (txid: string) => {
      const position = await waitForVaultHead(() => readPoolGamePosition(vault, descriptor, indexer), { txid, vout: 0 })
      publicHead = poolGameSnapshot(position)
      return position
    }
    const output = (txid: string, vout: number) => waitForIndexedResult('LP payout', async () => {
      const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid, vout }], spendableOnly: false })
      return vtxos.find(coin => coin.txid === txid && coin.vout === vout)
    })
    const stageWager = () => stageBeaconOrder(activePlayer, game, descriptor, 500, 'heads', async () => {})
    const accept = async () => {
      const batch = await executeBeaconStep(house, descriptor)
      expect(batch.action).toBe('admitted')
      return head(batch.txid!)
    }
    const settle = async (round: number, wager: string) => {
      const delay = timeOfRound(round) * 1000 + 1_000 - Date.now()
      if (delay > 0) await sleep(delay)
      const result = await executeBeaconStep(house, descriptor, { expectedRound: round })
      expect(result.action).toBe('settled')
      expect(result.receipts?.map(receipt => receipt.orderTxid)).toEqual([wager])
      expect(result.receipts?.every(verifyFlipReceipt)).toBe(true)
      return head(result.txid!)
    }

    const started = await readTable(member)
    expect(started).toMatchObject({ navSats: 100_000, liquidityPending: false })
    const deposit = quoteVaultDeposit(100_000n, started.supply!, 10_000n, descriptor.beacon.depositFeeBps)

    const observer = memberTab = await createTestWallet(memberKey)
    const context = { publicKey: hex.encode(await memberKey.xOnlyPublicKey()), network: 'regtest', operatorUrl: ark }
    const expiredKey = `coinflip:beacon-liquidity:v1:regtest:${descriptor.controlAssetId}:${context.publicKey}`
    const ownerSubmit = vi.spyOn(member.arkProvider, 'submitTx')
    const ownerFinalize = vi.spyOn(member.arkProvider, 'finalizeTx')
    const interruptedSave = new Error('Interrupted before recording liquidity submission')
    let prepared: PoolBootstrapStage | undefined
    await expect(stageLiquidityOrder(member, house, descriptor, 'deposit', 10_000n, deposit.mintedShares, async stage => {
      if (stage.submitted) throw interruptedSave
      prepared = stage
      storage.set(expiredKey, JSON.stringify({ version: 2, stage }))
    }, 3)).rejects.toBe(interruptedSave)
    expect(prepared).toMatchObject({ submitted: false })
    const expiredStage = prepared!
    expect(expiredStage.inputOutpoints).toHaveLength(1)
    const source = expiredStage.inputOutpoints[0]
    const seeSource = async () => (await observer.getSpendableVtxos({
      withRecoverable: false, requireSynced: true, genericallySpendableOnly: true,
    })).some(coin => coin.txid === source.txid && coin.vout === source.vout)
    await waitForIndexedResult('LP input before restoring the journal', async () => await seeSource() ? true : undefined)
    await restorePoolHolds(observer, context)
    expect(await seeSource()).toBe(false)

    const unsubmitted = (await readTable(member)).liquidityOrder!
    expect(unsubmitted).toMatchObject({ confirmed: false, orderTxid: expiredStage.arkTxid })
    const untilExpiry = (unsubmitted.expires + 1) * 1000 - Date.now()
    if (untilExpiry > 0) await sleep(untilExpiry)
    await expect(resumeLiquidity(member, unsubmitted.revision)).resolves.toBeUndefined()
    expect(storage.has(expiredKey)).toBe(false)
    expect(ownerSubmit).not.toHaveBeenCalled()
    expect(ownerFinalize).not.toHaveBeenCalled()
    expect(await seeSource()).toBe(false)

    await member.dispose()
    member = observer
    memberTab = undefined
    const stageSubmit = vi.spyOn(member.arkProvider, 'submitTx')
    const stageFinalize = vi.spyOn(member.arkProvider, 'finalizeTx')
    expect(await readTable(observer)).toMatchObject({ liquidityPending: false })
    expect(await seeSource()).toBe(true)
    expect(stageSubmit).not.toHaveBeenCalled()
    expect(stageFinalize).not.toHaveBeenCalled()
    paused = true
    await expect(depositTable(member, 10_000, deposit.mintedShares)).rejects.toThrow('paused')
    expect(stageSubmit).not.toHaveBeenCalled()
    paused = false
    const [queued, firstWager] = await Promise.all([
      depositTable(member, 10_000, deposit.mintedShares), stageWager(),
    ])
    if (typeof queued === 'string') throw new Error('Atomic deposit returned a completed transfer before admission')
    expect(queued).toMatchObject({ queued: true, kind: 'deposit', confirmed: true, amount: '10000', minimum: String(deposit.mintedShares) })
    expect(stageSubmit).toHaveBeenCalledTimes(1)
    const submittedInput = Transaction.fromPSBT(base64.decode(stageSubmit.mock.calls[0][1][0])).getInput(0)
    expect({ txid: hex.encode(submittedInput.txid!), vout: submittedInput.index }).toEqual(source)
    const initialFinalizations = stageFinalize.mock.calls.length
    expect(initialFinalizations).toBeLessThanOrEqual(1)
    expect(await readTable(member)).toMatchObject({ liquidityPending: true, liquidityOrder: queued })
    await expect(checkLiquidity(member, queued.revision)).resolves.toBeUndefined()
    await expect(depositTable(member, 10_000, deposit.mintedShares)).rejects.toThrow()
    expect(stageSubmit).toHaveBeenCalledTimes(1)
    expect(stageFinalize).toHaveBeenCalledTimes(initialFinalizations)

    const requestKey = [...storage.keys()].find(key => key.startsWith('coinflip:beacon-liquidity:'))!
    const depositJournal = storage.get(requestKey)!
    expect(depositJournal).toBeTruthy()
    await member.dispose()
    const restored = member = await createTestWallet(memberKey)
    const submitTx = restored.arkProvider.submitTx.bind(restored.arkProvider)
    const submit = vi.spyOn(restored.arkProvider, 'submitTx')
    const finalizeTx = restored.arkProvider.finalizeTx.bind(restored.arkProvider)
    const finalize = vi.spyOn(restored.arkProvider, 'finalizeTx')
    serving = false
    // A cold wallet may have an exact journal and healthy order-specific index
    // while the website and its unrelated spendable coin scan are unavailable.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const coins = vi.spyOn(restored, 'getSpendableVtxos').mockImplementationOnce(async () => {
      await held
      throw new Error('Wallet scan unavailable')
    })
    const early = vi.fn()
    const reading = readTable(restored, early)
    try {
      await waitForIndexedResult('wallet scan started', async () => coins.mock.calls.length ? true : undefined)
      expect(early).toHaveBeenCalledWith(expect.objectContaining({
        available: false, liquidityOrder: queued, liquidityPending: true, admissionPause: 'recovery-only',
      }))
      await expect(checkLiquidity(restored, queued.revision)).resolves.toBeUndefined()
      await expect(depositTable(restored, 10_000, deposit.mintedShares)).rejects.toThrow()
    } finally {
      release()
      coins.mockRestore()
      await reading.catch(() => {})
    }
    expect(await reading).toMatchObject({ available: false, liquidityPending: true, liquidityOrder: queued })
    await expect(checkLiquidity(restored, queued.revision)).resolves.toBeUndefined()
    expect(submit).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    serving = true

    const stagedDeposit = await waitForIndexedResult('funded deposit', () => readLiquidityOrder(house, descriptor, queued.orderTxid))
    const first = await accept()
    expect(first.state).toMatchObject({ phase: 'funded', navSats: deposit.nextNavSats, supply: deposit.nextSupply })
    serving = false
    const readOutputs = restored.indexerProvider.getVtxos.bind(restored.indexerProvider)
    let changed = false
    const mismatch = vi.spyOn(restored.indexerProvider, 'getVtxos').mockImplementation(async query => {
      const result = await readOutputs(query)
      return { ...result, vtxos: result.vtxos.map(coin => {
        if (coin.txid !== first.coin.txid || coin.vout !== 1) return coin
        changed = true
        return { ...coin, value: coin.value + 1 }
      }) }
    })
    try {
      await expect(checkLiquidity(restored, queued.revision)).resolves.toBeUndefined()
      expect(changed).toBe(true)
    } finally { mismatch.mockRestore() }
    expect((await readTable(restored)).liquidityOrder).toEqual(queued)
    const firstFill = await waitForIndexedResult('browser deposit fill', () => checkLiquidity(restored, queued.revision))
    expect(firstFill).toEqual({ txid: first.coin.txid, refunded: false })
    expect(await readTable(restored)).toMatchObject({ liquidityPending: false, busy: true })
    serving = true
    expect(submit).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    const lot = await output(first.coin.txid, 1)
    expect(lot).toMatchObject({ script: '5120' + hex.encode(stagedDeposit.order.payout), value: stagedDeposit.coin.value - 10_000,
      assets: [{ assetId: descriptor.shareAssetId, amount: deposit.mintedShares }] })
    const idle = await settle(first.state.batch!.round, firstWager)

    const burn = 1_000_000_000n
    const withdrawal = quoteVaultWithdrawal(idle.state.navSats, idle.state.supply, burn, descriptor.beacon.withdrawalFeeBps)
    expect(await readTable(restored)).toMatchObject({ busy: false, liquidityPending: false })
    paused = true
    await expect(withdrawTable(restored, burn, withdrawal.payoutSats, lot)).rejects.toThrow('paused')
    expect(submit).not.toHaveBeenCalled()
    paused = false
    // A fully signed submission may already be indexed before finalize. Withhold the
    // checkpoint signature until finalize to exercise the two-step path deterministically.
    submit.mockImplementationOnce((signed, checkpoints) => submitTx(signed, checkpoints.map(raw => {
      const checkpoint = Transaction.fromPSBT(base64.decode(raw))
      checkpoint.updateInput(0, { tapScriptSig: undefined }, true)
      return base64.encode(checkpoint.toPSBT())
    })))
    finalize.mockImplementation(async () => { throw new Error('Interrupted funding finalization') })
    await expect(withdrawTable(restored, burn, withdrawal.payoutSats, lot)).rejects.toThrow('Interrupted funding finalization')
    finalize.mockImplementation(finalizeTx)
    const saved = (await readTable(restored)).liquidityOrder
    expect(saved).toMatchObject({ queued: true, kind: 'withdraw', confirmed: false, amount: String(burn), minimum: String(withdrawal.payoutSats) })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledTimes(1)
    // Another tab is still showing the previous deposit when this wallet
    // already has a partially submitted withdrawal. It cannot finalize it.
    const before = [...storage]
    await expect(resumeLiquidity(restored, queued.revision)).rejects.toThrow('transfer changed')
    await expect(checkLiquidity(restored, queued.revision)).rejects.toThrow('transfer changed')
    expect([...storage]).toEqual(before)
    // Simulate a tab without Web Locks replacing the journal *inside* the
    // ownership lookup. This is later than the vault connection and lock.
    const withdrawalJournal = storage.get(requestKey)!
    const getAddress = restored.getAddress.bind(restored)
    const address = vi.spyOn(restored, 'getAddress').mockImplementationOnce(async () => {
      storage.set(requestKey, depositJournal)
      return getAddress()
    })
    try {
      await expect(resumeLiquidity(restored, saved!.revision)).rejects.toThrow('transfer changed')
      expect(address).toHaveBeenCalled()
      expect(storage.get(requestKey)).toBe(depositJournal)
    } finally {
      address.mockRestore()
      storage.set(requestKey, withdrawalJournal)
    }
    // Change the record after submit was accepted, while rechecking the
    // old input immediately before checkpoint finalization.
    let replaced = false
    const lateIndex = vi.spyOn(restored.indexerProvider, 'getVtxos').mockImplementation(async query => {
      const result = await readOutputs(query)
      if (query?.outpoints?.some(point => point.txid === lot.txid && point.vout === lot.vout)) {
        replaced = true
        storage.set(requestKey, depositJournal)
      }
      return result
    })
    try {
      await expect(resumeLiquidity(restored, saved!.revision)).rejects.toThrow('transfer changed')
      expect(replaced).toBe(true)
      expect(storage.get(requestKey)).toBe(depositJournal)
    } finally {
      lateIndex.mockRestore()
      storage.set(requestKey, withdrawalJournal)
    }
    await expect(checkLiquidity(restored, saved!.revision)).resolves.toBeUndefined()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledTimes(1)
    await expect(resumeLiquidity(restored, saved!.revision)).resolves.toBeUndefined()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledTimes(2)
    const confirmed = (await readTable(restored)).liquidityOrder!
    expect(confirmed).toMatchObject({ orderTxid: saved!.orderTxid, confirmed: true })
    expect(confirmed.revision).not.toBe(saved!.revision)
    const order = await waitForIndexedResult('resumed withdrawal', () => readLiquidityOrder(house, descriptor, saved!.orderTxid))
    const secondWager = await stageWager()
    const second = await accept()
    expect(second.state).toMatchObject({ phase: 'funded', navSats: withdrawal.nextNavSats, supply: withdrawal.nextSupply })
    const paid = await output(second.coin.txid, 1)
    expect(paid).toMatchObject({
      value: order.coin.value + Number(withdrawal.payoutSats),
      assets: [{ assetId: descriptor.shareAssetId, amount: deposit.mintedShares - burn }],
    })
    await expect(checkLiquidity(restored, confirmed.revision)).resolves.toBeUndefined()
    const collect = (await readTable(restored)).liquidityOrder!
    expect(collect).toMatchObject({ orderTxid: confirmed.orderTxid, cashRelease: true })
    // An old funding button must never sign a newly available cash release.
    const beforeCollect = [...storage]
    await expect(resumeLiquidity(restored, saved!.revision)).rejects.toThrow('transfer changed')
    await expect(resumeLiquidity(restored, confirmed.revision)).rejects.toThrow('transfer changed')
    expect([...storage]).toEqual(beforeCollect)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledTimes(2)
    await expect(resumeLiquidity(restored, collect.revision)).resolves.toMatchObject({ txid: second.coin.txid, refunded: false })
    expect(submit).toHaveBeenCalledTimes(2)
    expect(finalize.mock.calls.length).toBeLessThanOrEqual(3)
    const cash = Transaction.fromPSBT(base64.decode(submit.mock.calls[1][0]))
    expect(await output(cash.id, 0)).toMatchObject({ script: paid.script, value: 330, assets: paid.assets })
    expect(await output(cash.id, 1)).toMatchObject({ script: paid.script, value: paid.value - 330 })
    expect(await readTable(restored)).toMatchObject({ liquidityPending: false })
    const settled = await settle(second.state.batch!.round, secondWager)
    const report = await readPoolActivity(house, descriptor, poolGameSnapshot(settled), { requireCurrent: true })
    expect(report).toMatchObject({ depositsSats: '10000', withdrawalsSats: String(withdrawal.payoutSats),
      feesSats: String(deposit.feeSats + withdrawal.feeSats), stakedSats: '1000', lockedStakeSats: '0' })

    const heldWager = await stageWager()
    const funded = await accept()
    expect(await readTable(restored)).toMatchObject({ busy: true, liquidityPending: false })
    const estimate = quoteVaultDeposit(funded.state.navSats, funded.state.supply, 2_500n, descriptor.beacon.depositFeeBps)
    const expiring = await depositTable(restored, 2_500, estimate.mintedShares)
    if (typeof expiring === 'string') throw new Error('Deposit against a funded vault must enqueue')
    const pending = await waitForIndexedResult('expiring deposit', () => readLiquidityOrder(house, descriptor, expiring.orderTxid))
    expect((await readTable(restored)).liquidityOrder).toMatchObject({ orderTxid: expiring.orderTxid, confirmed: true })
    submit.mockClear()
    finalize.mockClear()
    await expect(resumeLiquidity(restored, expiring.revision)).resolves.toBeUndefined()
    const untilRefund = (expiring.expires + 1) * 1000 - Date.now()
    if (untilRefund > 0) await sleep(untilRefund)
    await expect(checkLiquidity(restored, expiring.revision)).resolves.toBeUndefined()
    expect(submit).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    // A successful submission can precede the indexed spend. Observe the
    // original refund until visible, without ever issuing a second send.
    const refund = await resumeLiquidity(restored, expiring.revision) ??
      await waitForIndexedResult('LP refund', () => checkLiquidity(restored, expiring.revision))
    expect(refund).toMatchObject({ refunded: true })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(await output(refund!.txid, 0)).toMatchObject({
      value: pending.coin.value, script: '5120' + hex.encode(pending.order.payout),
    })
    expect((await head(funded.coin.txid)).state).toEqual(funded.state)
    expect(await readTable(restored)).toMatchObject({ busy: true, liquidityPending: false })
    const settledHead = await settle(funded.state.batch!.round, heldWager)

    // Both tabs can see the same indexed coins. The held wager has a signed
    // journal, while the operator still sees its source output as spendable.
    const options = { withRecoverable: false, requireSynced: true, genericallySpendableOnly: true }
    const samePoint = (a: { txid: string; vout: number }, b: { txid: string; vout: number }) =>
      a.txid === b.txid && a.vout === b.vout
    const playerCoins = activePlayer.getSpendableVtxos.bind(activePlayer)
    const rivalCoins = rival.getSpendableVtxos.bind(rival)
    const firstCoin = await waitForIndexedResult('existing player coin', async () =>
      (await playerCoins(options)).find(coin => !coin.assets?.length && coin.value >= 2_000))
    const spareSats = 2_000
    await restored.send({ recipients: [{ address: await activePlayer.getAddress(), amount: spareSats }] })
    const spare = await waitForIndexedResult('separate player coin in both tabs', async () => {
      const [first, second] = await Promise.all([playerCoins(options), rivalCoins(options)])
      if (!second.some(coin => samePoint(coin, firstCoin))) return
      return first.find(coin => !coin.assets?.length && coin.value === spareSats && !samePoint(coin, firstCoin) &&
        second.some(other => samePoint(other, coin)))
    })
    await Promise.all([readTable(activePlayer), readTable(rival)])
    vi.spyOn(activePlayer, 'getSpendableVtxos').mockImplementation(async (...args) =>
      (await playerCoins(...args)).filter(coin => samePoint(coin, firstCoin)))
    let rivalInput = firstCoin
    vi.spyOn(rival, 'getSpendableVtxos').mockImplementation(async (...args) =>
      (await rivalCoins(...args)).filter(coin => samePoint(coin, rivalInput)))

    const publicKey = hex.encode(await playerKey.xOnlyPublicKey())
    const wagerKey = `coinflip:beacon-order:v1:regtest:${publicKey}`
    const liquidityKey = `coinflip:beacon-liquidity:v1:regtest:${descriptor.controlAssetId}:${publicKey}`
    const releaseWager = Promise.withResolvers<void>()
    const interrupted = new Error('Interrupted before forwarding the wager')
    const wagerSubmit = vi.spyOn(activePlayer.arkProvider, 'submitTx').mockImplementation(async () => {
      await releaseWager.promise
      throw interrupted
    })
    const rivalTransport = rival.arkProvider.submitTx.bind(rival.arkProvider)
    const depositSubmit = vi.spyOn(rival.arkProvider, 'submitTx').mockImplementation(async () => {
      throw new Error('Conflicting deposit reached the transport')
    })
    const rivalDeposit = quoteVaultDeposit(settledHead.state.navSats, settledHead.state.supply, 1_000n, descriptor.beacon.depositFeeBps)
    const wager = playTable(activePlayer, 500, 'heads', () => {}).then(() => undefined, error => error)
    try {
      await waitForIndexedResult('held wager at submit', async () => wagerSubmit.mock.calls.length ? true : undefined)
      const before = storage.get(wagerKey)!
      const { stage } = JSON.parse(before) as { stage: PoolBootstrapStage }
      expect(stage).toMatchObject({
        submitted: true,
        inputOutpoints: [{ txid: firstCoin.txid, vout: firstCoin.vout }],
      })
      expect(stage.confirmed).not.toBe(true)

      await expect(depositTable(rival, 1_000, rivalDeposit.mintedShares)).rejects.toThrow()
      expect(depositSubmit).not.toHaveBeenCalled()
      expect(storage.get(wagerKey)).toBe(before)
      expect(storage.has(liquidityKey)).toBe(false)

      rivalInput = spare
      depositSubmit.mockImplementation(rivalTransport)
      const independent = await depositTable(rival, 1_000, rivalDeposit.mintedShares)
      expect(independent).toMatchObject({ queued: true, kind: 'deposit', confirmed: true, amount: '1000' })
      expect(depositSubmit).toHaveBeenCalledTimes(1)
      const [, checkpoints] = depositSubmit.mock.calls[0]
      expect(checkpoints).toHaveLength(1)
      const input = Transaction.fromPSBT(base64.decode(checkpoints[0])).getInput(0)
      expect({ txid: hex.encode(input.txid!), vout: input.index }).toEqual({ txid: spare.txid, vout: spare.vout })
      expect(storage.get(wagerKey)).toBe(before)
      expect(wagerSubmit).toHaveBeenCalledTimes(1)
    } finally {
      releaseWager.resolve()
      await wager
    }
    expect(await wager).toBe(interrupted)
  } finally {
    keeper?.dispose()
    playerClient?.dispose()
    await Promise.all([founder?.dispose(), member?.dispose(), memberTab?.dispose(), player?.dispose(), playerTab?.dispose()])
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
}, 180_000)
