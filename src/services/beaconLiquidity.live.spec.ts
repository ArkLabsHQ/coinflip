import 'fake-indexeddb/auto'
import { createFundedPoolInputRenewal } from './fundedPoolInputRenewal'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { base64, hex } from '@scure/base'
import { arkade, ArkError, SingleKey, Transaction, type Wallet } from '@arkade-os/sdk'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip'
import { followBeaconRenewals } from 'arkade-coinflip/dist/beacon-vault.js'
import { registerBeaconRenewals } from 'arkade-coinflip/dist/beacon-executor.js'
import { readPoolLotCosts } from 'arkade-coinflip/dist/pool-activity.js'
import { bootstrapPool, poolGameSnapshot, createPoolFreshInput, createPoolGameVault, readPoolGamePosition, type PoolBootstrapJournal } from 'arkade-coinflip/dist/pool-game-vault.js'
import { expect, it, vi } from 'vitest'
import { depositTable, playTable, readTable, resumeLiquidity, withdrawTable } from './beaconTable'
import { depositVaultLiquidity, pendingVaultLiquidity, recoverVaultLiquidity, vaultLiquidityCoins, withdrawVaultLiquidity } from './beaconLiquidity'

it('preserves LP fee accounting and replays the approved native transaction after interrupted finalization', async () => {
  const envFile = process.env.REGTEST_ENV ?? fileURLToPath(new URL('../../.env.regtest.quicknet', import.meta.url))
  const config = Object.fromEntries(readFileSync(envFile, 'utf8').split(/\r?\n/).flatMap(line => {
    const matched = line.match(/^([A-Z0-9_]+)=(.*)$/)
    return matched ? [[matched[1], matched[2].trim()]] : []
  }))
  const ark = process.env.ARK_SERVER_URL ?? `http://127.0.0.1:${config.ARKD_PORT}`
  const esplora = process.env.ESPLORA_URL ?? `http://127.0.0.1:${config.MEMPOOL_WEB_PORT}/api`
  const publicUrl = process.env.EXECUTOR_URL ?? `http://127.0.0.1:${config.EXECUTOR_HTTP_PORT}`
  const adminUrl = process.env.EXECUTOR_ADMIN_URL ?? `http://127.0.0.1:${config.EXECUTOR_ADMIN_PORT}`
  const checkRenewal = process.env.BEACON_TEST_LP_RENEWAL === '1'
  for (const endpoint of [ark, esplora, ...(checkRenewal ? [publicUrl, adminUrl] : [])]) {
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(endpoint).hostname)
  }
  expect(execFileSync('docker', ['inspect', '--format', '{{ index .Config.Labels "com.docker.compose.project" }}',
    `${config.REGTEST_CONTAINER_PREFIX}arkd`], { encoding: 'utf8' }).trim()).toBe(config.REGTEST_PROJECT)
  const env = {
    REGTEST_ENV: envFile,
    REGTEST_PROJECT: config.REGTEST_PROJECT,
    REGTEST_CONTAINER_PREFIX: config.REGTEST_CONTAINER_PREFIX,
    ARK_SERVER_URL: ark,
    ESPLORA_URL: esplora,
  }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  let founder: Wallet | undefined
  let member: Wallet | undefined
  let client: arkade.Arkade | undefined
  const registrations: string[] = []
  try {
    const { createTestWallet, fundWallet } = await import('../../packages/e2e/src/helpers')
    founder = await createTestWallet(SingleKey.fromRandomBytes(), { concurrentSpending: true })
    member = await createTestWallet(SingleKey.fromRandomBytes(), { concurrentSpending: true })
    expect((await founder.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    await fundWallet(founder, 150_000)
    await fundWallet(member, 50_000)
    client = await arkade.Arkade.connect({ arkade: member.arkProvider, indexer: member.indexerProvider, network: member.network })
    let bootstrap: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Native liquidity test', initialNavSats: '100000', network: 'regtest', operatorUrl: ark,
      minHouseEdgeBps: 100, maxStakeBps: 2000, beacon: { depositFeeBps: 150, withdrawalFeeBps: 123, games: 2 },
    }, {
      load: async () => bootstrap,
      save: async value => { bootstrap = structuredClone(value) },
    })
    const vault = createPoolGameVault(client, descriptor)
    const network = globalThis.fetch
    let serving = true
    let reset = false
    let admissionPause: 'unsupported-proof' | 'recovery-only' | undefined
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/api/beacon')) return network(input, init)
      if (reset) return Promise.resolve(Response.json({ status: 'unconfigured', descriptor: null, snapshot: null, recent: [] }))
      return Promise.resolve(serving ? Response.json({ descriptor, snapshot, recent: [], admissionPause }) : new Response(null, { status: 503 }))
    })
    expect((await readTable(member)).shareAssetId).toBe(descriptor.shareAssetId)
    const progress = vi.fn()
    const noFunding = vi.spyOn(member.arkProvider, 'submitTx')
    try {
      for (const reason of ['unsupported-proof', 'recovery-only'] as const) {
        admissionPause = reason
        await expect(playTable(member, 500, 'heads', progress)).rejects.toThrow('paused')
        await expect(depositTable(member, 1000)).rejects.toThrow('paused')
        expect(await readTable(member)).toMatchObject({ admissionPause: reason, available: true, busy: false })
      }
      expect(noFunding).not.toHaveBeenCalled()
      expect(progress).not.toHaveBeenCalled()
      expect(await pendingVaultLiquidity(member, descriptor)).toBe(false)
    } finally { noFunding.mockRestore() }
    admissionPause = undefined
    const initial = { nav: BigInt(snapshot.navSats), supply: BigInt(snapshot.supply) }
    const recovery = { ...descriptor, network: 'mutinynet' }
    await expect(depositVaultLiquidity(member, client, recovery, 10_000n)).rejects.toThrow(/recovery only/i)
    expect(await pendingVaultLiquidity(member, recovery)).toBe(false)
    const deposit = quoteVaultDeposit(initial.nav, initial.supply, 10_000n, 150)
    await expect(depositVaultLiquidity(member, client, descriptor, 10_000n, deposit.mintedShares + 1n)).rejects.toThrow('minimum shares')
    expect(await pendingVaultLiquidity(member, descriptor)).toBe(false)

    const memberWallet = member
    const finalizeTx = memberWallet.arkProvider.finalizeTx.bind(memberWallet.arkProvider)
    let interrupted = ''
    const transport = vi.spyOn(memberWallet.arkProvider, 'finalizeTx').mockImplementation(async (id, checks) => {
      if (checks.length === 2 && !interrupted) {
        interrupted = id
        throw new Error('Simulated finalization interruption')
      }
      await finalizeTx(id, checks)
    })
    try {
      await expect(depositVaultLiquidity(memberWallet, client, descriptor, 10_000n, deposit.mintedShares)).rejects.toThrow('Simulated finalization interruption')
    } finally { transport.mockRestore() }
    expect(await pendingVaultLiquidity(memberWallet, descriptor)).toBe(true)
    serving = false
    const offline = await readTable(memberWallet)
    expect(offline.savedVault).toBe('offline')
    reset = true
    expect(await readTable(memberWallet)).toMatchObject({
      savedVault: 'unconfigured', admissionPause: 'recovery-only', liquidityPending: true,
      shareAssetId: descriptor.shareAssetId, liquidityRevision: offline.liquidityRevision,
    })
    reset = false
    expect(offline.liquidityPending).toBe(true)
    expect(offline.admissionPause).toBe('recovery-only')
    expect(offline.liquidityRevision).toMatch(/^[a-f0-9]{64}$/)
    await expect(resumeLiquidity(memberWallet, 'stale')).rejects.toThrow('transfer changed')
    await expect(resumeLiquidity(memberWallet, offline.liquidityRevision!)).resolves.toEqual({ txid: interrupted, refunded: false })
    expect(await pendingVaultLiquidity(memberWallet, descriptor)).toBe(false)
    const afterDeposit = await readPoolGamePosition(vault, descriptor, memberWallet.indexerProvider)
    expect(afterDeposit?.state).toMatchObject({ navSats: deposit.nextNavSats, supply: deposit.nextSupply, phase: 'idle' })
    const { shareCoins } = await vaultLiquidityCoins(memberWallet, client, descriptor)
    expect(shareCoins.map(coin => [coin.assets![0].amount, coin.value])).toEqual([[deposit.mintedShares, 330]])
    const original = { txid: shareCoins[0].txid, vout: shareCoins[0].vout, shares: deposit.mintedShares }
    const position = poolGameSnapshot(afterDeposit!)
    expect(await readPoolLotCosts(client, descriptor, position, [original])).toEqual([10_000n])
    expect(await readPoolLotCosts(client, descriptor, position, [{ ...original, shares: original.shares - 1n }])).toEqual([undefined])
    await expect(readPoolLotCosts(client, descriptor, position, [original, original])).rejects.toThrow('Duplicate deposit')

    if (!checkRenewal) {
      const service = createFundedPoolInputRenewal({
        wallet: memberWallet, shareAssetId: descriptor.shareAssetId, beacon: true,
        context: { operatorUrl: ark, publicKey: hex.encode(await memberWallet.identity.xOnlyPublicKey()), network: 'regtest' },
        minimumLifetimeSeconds: Math.ceil((shareCoins[0].expiresAt!.getTime() - Date.now()) / 1000),
        isCurrent: () => true, onState: () => undefined,
      })
      try {
        const quote = await service.prepare({ kind: 'shares', amount: deposit.mintedShares })
        expect(quote.inputs.flatMap(input => input.assets)).toEqual([{ assetId: descriptor.shareAssetId, amount: String(deposit.mintedShares) }])
        await service.confirm(quote)
        await vi.waitFor(async () => {
          const renewed = await vaultLiquidityCoins(memberWallet, client!, descriptor)
          expect(renewed.shareCoins[0].txid).not.toBe(shareCoins[0].txid)
          expect(renewed.largestShareLot).toBe(deposit.mintedShares)
        }, { timeout: 15_000, interval: 400 })
      } finally { service.dispose() }
    }

    const requested = deposit.mintedShares / 2n
    const withdrawal = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, requested, 123)
    serving = true
    admissionPause = 'recovery-only'
    const { shareLots } = await readTable(memberWallet)
    expect(shareLots).toEqual([expect.objectContaining({ shares: deposit.mintedShares, ready: true })])
    const submitTx = memberWallet.arkProvider.submitTx.bind(memberWallet.arkProvider)
    const submitted: string[] = []
    const registered = vi.spyOn(memberWallet.arkProvider, 'submitTx').mockImplementation(async (psbt, checks) => {
      if (checks.length === 2) {
        submitted.push(psbt)
        if (submitted.length === 1) throw new ArkError(4, 'vtxo(s) already registered', 'VTXO_ALREADY_REGISTERED')
      }
      return submitTx(psbt, checks)
    })
    try { await withdrawTable(memberWallet, requested, withdrawal.payoutSats, shareLots[0]) }
    finally { registered.mockRestore() }
    expect(submitted).toHaveLength(2)
    expect(submitted[0]).toBe(submitted[1])
    const afterWithdrawal = await readPoolGamePosition(vault, descriptor, memberWallet.indexerProvider)
    expect(afterWithdrawal?.state).toMatchObject({ navSats: withdrawal.nextNavSats, supply: withdrawal.nextSupply, phase: 'idle' })
    const remaining = await vaultLiquidityCoins(memberWallet, client, descriptor)
    expect(remaining.largestShareLot).toBe(deposit.mintedShares - requested)
    const change = remaining.shareCoins[0]
    expect(await readPoolLotCosts(client, descriptor, poolGameSnapshot(afterWithdrawal!), [
      { txid: change.txid, vout: change.vout, shares: remaining.largestShareLot },
    ])).toEqual([undefined])

    const competing = vi.spyOn(memberWallet.arkProvider, 'submitTx').mockImplementation(async (psbt, checks) => {
      if (checks.length === 2) throw new Error('Simulated delay before vault submission')
      return submitTx(psbt, checks)
    })
    try {
      await expect(depositVaultLiquidity(memberWallet, client, descriptor, 2_500n)).rejects.toThrow('Simulated delay before vault submission')
    } finally { competing.mockRestore() }
    await depositVaultLiquidity(founder, client, descriptor, 3_000n)
    expect(await recoverVaultLiquidity(memberWallet, client, descriptor)).toMatchObject({ refunded: true })
    expect(await pendingVaultLiquidity(memberWallet, descriptor)).toBe(false)
    expect((await readPoolGamePosition(vault, descriptor, memberWallet.indexerProvider))?.state.navSats).toBe(withdrawal.nextNavSats + 3_000n)
    if (!checkRenewal) {
      await withdrawVaultLiquidity(memberWallet, client, descriptor, deposit.mintedShares - requested)
      const lots = (await vaultLiquidityCoins(founder, client, descriptor)).shareCoins
      expect(lots).toHaveLength(2)
      const smaller = lots[1]
      await expect(withdrawVaultLiquidity(founder, client, descriptor, smaller.assets![0].amount, undefined,
        { txid: smaller.txid, vout: smaller.vout + 1 })).rejects.toThrow('selected share lot')
      expect(await pendingVaultLiquidity(founder, descriptor)).toBe(false)
      await withdrawVaultLiquidity(founder, client, descriptor, smaller.assets![0].amount, undefined, smaller)
      const last = await readPoolGamePosition(vault, descriptor, founder.indexerProvider)
      expect(last!.state.supply).toBe(lots[0].assets![0].amount)
      const txid = await withdrawVaultLiquidity(founder, client, descriptor, last!.state.supply, last!.state.navSats)
      const retired = Transaction.fromPSBT(base64.decode((await founder.indexerProvider.getVirtualTxs([txid])).txs[0]))
      expect(retired.getOutput(0).amount).toBe(last!.state.navSats + BigInt(lots[0].value))
      expect(retired.getOutput(1).amount).toBe(330n)
      expect(hex.encode(retired.getOutput(1).script!)).toBe(descriptor.operatorPayoutPkScript)
      expect(await readPoolGamePosition(vault, descriptor, founder.indexerProvider)).toBeUndefined()
      expect((await vaultLiquidityCoins(founder, client, descriptor)).largestShareLot).toBe(0n)
      return
    }

    const delayed = vi.spyOn(memberWallet.arkProvider, 'submitTx').mockImplementation(async (psbt, checks) => {
      if (checks.length === 2) throw new Error('Simulated delay before vault submission')
      return submitTx(psbt, checks)
    })
    try {
      await expect(withdrawVaultLiquidity(memberWallet, client, descriptor, 1_000_000_000n)).rejects.toThrow('Simulated delay before vault submission')
    } finally { delayed.mockRestore() }
    await depositVaultLiquidity(founder, client, descriptor, 3_000n)
    const refundPost = vi.spyOn(memberWallet.arkProvider, 'submitTx').mockRejectedValueOnce(new Error('Simulated delay before refund submission'))
    try {
      await expect(recoverVaultLiquidity(memberWallet, client, descriptor)).rejects.toThrow('Simulated delay before refund submission')
    } finally { refundPost.mockRestore() }
    const journals = [...values].filter(([key]) => key.startsWith('coinflip:beacon-liquidity:'))
    expect(journals).toHaveLength(1)
    const saved = JSON.parse(journals[0][1]) as { stage: { arkTxid: string }; refund: { arkTxid: string } }
    const origin = { txid: saved.stage.arkTxid, vout: 0 }
    const gate = createPoolFreshInput(client, descriptor)
    const next = await registerBeaconRenewals(client, descriptor, { publicUrl, adminUrl })
    registrations.push(...Object.values(next).map(value => value.id))
    const end = Date.now() + 80_000
    let renewed
    while (Date.now() < end) {
      const current = await followBeaconRenewals(client, origin, gate.pkScript, [42, 43])
      if (current.txid !== origin.txid) {
        renewed = current
        break
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    if (!renewed) throw new Error('Executor did not renew the staged LP share coin')
    for (const id of registrations.slice().reverse()) await cancelDelegation(adminUrl, id)
    registrations.length = 0
    const outcome = await recoverVaultLiquidity(memberWallet, client, descriptor)
    expect(outcome).toMatchObject({ refunded: true })
    expect(outcome!.txid).not.toBe(saved.refund.arkTxid)
    const indexer = memberWallet.indexerProvider
    const [encoded] = (await indexer.getVirtualTxs([outcome!.txid])).txs
    const refund = Transaction.fromPSBT(base64.decode(encoded)), checkpointId = hex.encode(refund.getInput(0).txid!)
    const [encodedCheckpoint] = (await indexer.getVirtualTxs([checkpointId])).txs
    const checkpoint = Transaction.fromPSBT(base64.decode(encodedCheckpoint)).getInput(0)
    const spent = await followBeaconRenewals(client, origin, gate.pkScript, [42, 43])
    expect([hex.encode(checkpoint.txid!), checkpoint.index]).toEqual([spent.txid, spent.vout])
    expect(spent.txid).not.toBe(origin.txid)
    const refundCoin = (await indexer.getVtxos({ outpoints: [{ txid: outcome!.txid, vout: 0 }], spendableOnly: false })).vtxos[0]
    expect(refundCoin.value).toBe(renewed.value)
    expect(refundCoin.assets).toEqual(renewed.assets)
    expect(await pendingVaultLiquidity(memberWallet, descriptor)).toBe(false)
  } finally {
    await Promise.allSettled(registrations.map(id => cancelDelegation(adminUrl, id)))
    client?.dispose()
    await Promise.all([founder?.dispose(), member?.dispose()])
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
}, 180_000)

async function cancelDelegation(adminUrl: string, id: string): Promise<void> {
  const response = await fetch(`${adminUrl}/v1/admin/delegation/${id}/cancel`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error('Could not cancel the test renewal')
}
