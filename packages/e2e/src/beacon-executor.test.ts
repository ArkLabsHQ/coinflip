import { base64, hex } from '@scure/base'
import { arkade, Extension, isVtxoSpent, RestIndexerProvider, RestOperatorProvider, SingleKey, Transaction } from '@arkade-os/sdk'
import { registerBeaconRenewals } from 'arkade-coinflip/dist/beacon-executor.js'
import { beaconOrderContract, buildBeaconAdmission, discoverBeaconOrders, followBeaconRenewals, stageBeaconOrder } from 'arkade-coinflip/dist/beacon-vault.js'
import { stageLiquidityOrder, readLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import { futureRound } from 'arkade-coinflip/dist/beacon/index.js'
import {
  bootstrapPool, createPoolFreshInput, createPoolGameVault, readPoolGamePosition, readPoolFreshInput,
  type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { stagePoolTestInput } from './test-helpers/pool-fresh'

const { ark: arkUrl, executor: publicUrl, executorAdmin: adminUrl } = regtest

it.each(['idle', 'funded', 'atomic'] as const)('renews %s Arcade vault state, an order and member shares through Executor', async phase => {
  for (const endpoint of [publicUrl, adminUrl]) {
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(endpoint).hostname)
  }
  const identity = SingleKey.fromRandomBytes()
  const wallet = await createTestWallet(identity)
  const operator = new RestOperatorProvider(arkUrl)
  const indexer = new RestIndexerProvider(arkUrl)
  const client = await arkade.Arkade.connect({ arkade: operator, indexer, identity })
  const delegationIds: string[] = []
  try {
    await fundWallet(wallet, 300_000)
    let journal: PoolBootstrapJournal | undefined
    const { descriptor } = await bootstrapPool(wallet, {
      name: 'Executor integration', initialNavSats: '100000', network: 'regtest', operatorUrl: arkUrl,
      minHouseEdgeBps: 100, maxStakeBps: 1000, beacon: { games: 2, depositFeeBps: 20, withdrawalFeeBps: 30,
        ...(phase === 'atomic' && { admissionProof: 1 as const, atomicLiquidity: 1 as const }) },
    }, { load: async () => journal, save: async value => { journal = structuredClone(value) } })
    const vault = createPoolGameVault(client, descriptor)
    const order = beaconOrderContract(client, descriptor)
    const member = createPoolFreshInput(client, descriptor)
    const orderTxid = await stageBeaconOrder(wallet, client, descriptor, 500, 2, async () => {}, 120)
    const shares = await eventually(async () => (await wallet.getSpendableVtxos({ requireSynced: true }))
      .find(coin => coin.assets?.some(asset => asset.assetId === descriptor.shareAssetId)))
    const staged = await stagePoolTestInput(client, descriptor, shares)
    const initialOrder = (await order.getUtxos()).find(coin => coin.txid === orderTxid)!
    expect(initialOrder).toBeDefined()
    const orderTicket = await packet(orderTxid, 44)
    expect(hex.decode(orderTicket)[36]).toBe(2)
    const owner = await packet(staged.coin.txid, 42)
    const payout = await packet(staged.coin.txid, 43)
    let initialVault = (await readPoolGamePosition(vault, descriptor, indexer))!
    const pendingId = phase === 'atomic' ? await stageLiquidityOrder(wallet, client, descriptor, 'deposit', 1000n, 1n, async () => {}) : undefined
    const pending = pendingId && await eventually(() => readLiquidityOrder(client, descriptor, pendingId))
    if (phase !== 'idle') {
      const admittedTxid = await stageBeaconOrder(wallet, client, descriptor, 1000, 80, async () => {}, 120)
      const accepted = (await discoverBeaconOrders(client, descriptor)).find(value => value.coin.txid === admittedTxid)!
      const round = futureRound(Math.floor(Date.now() / 1000), 6)
      const admission = await buildBeaconAdmission(client, descriptor, initialVault, [accepted], round).send()
      initialVault = await eventually(async () => {
        const head = await readPoolGamePosition(vault, descriptor, indexer)
        return head?.coin.txid === admission.txid ? head : undefined
      })
    }
    expect(initialVault.state.phase).toBe(phase === 'idle' ? 'idle' : 'funded')
    const registered = await registerBeaconRenewals(client, descriptor, { publicUrl, adminUrl })
    delegationIds.push(...Object.values(registered).map(delegation => delegation.id))

    const nextVault = await eventually(async () => {
      const current = await readPoolGamePosition(vault, descriptor, indexer)
      return current && current.coin.txid !== initialVault.coin.txid ? current : undefined
    })
    expect(nextVault.state).toEqual(initialVault.state)
    expect(nextVault.coin.value).toBe(initialVault.coin.value)
    expect(nextVault.coin.assets).toEqual(initialVault.coin.assets)

    if (pending && pendingId) {
      expect(registered.liquidity?.id).toBeTruthy()
      const renewed = await eventually(async () => {
        const filled = await readLiquidityOrder(client, descriptor, pendingId)
        return filled && filled.coin.txid !== pendingId ? filled : undefined
      })
      expect(renewed.order).toEqual(pending.order)
      expect(renewed.coin.value).toBe(pending.coin.value)
      expect(await packet(renewed.coin.txid, 46)).toBe(await packet(pendingId, 46))
    }
    const nextOrder = await eventually(async () => (await order.getUtxos()).find(coin => coin.txid !== orderTxid))
    expect(nextOrder.value).toBe(initialOrder.value)
    expect(await packet(nextOrder.txid, 44)).toBe(orderTicket)
    const recovered = await followBeaconRenewals(client, { txid: orderTxid, vout: 0 }, order.pkScript, [44])
    expect(recovered.txid).toBe(nextOrder.txid)
    expect(recovered.vout).toBe(nextOrder.vout)

    const nextMemberCoin = await eventually(async () => (await member.getUtxos()).find(coin => coin.txid !== staged.coin.txid))
    const nextMember = await readPoolFreshInput(member, descriptor, nextMemberCoin, indexer)
    expect(nextMember.value).toBe(staged.coin.value)
    expect(nextMember.assets).toEqual(staged.coin.assets)
    expect(await packet(nextMember.txid, 42)).toBe(owner)
    expect(await packet(nextMember.txid, 43)).toBe(payout)

    for (const previous of [initialVault.coin, initialOrder, staged.coin]) {
      const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: previous.txid, vout: previous.vout }], spendableOnly: false })
      expect(vtxos.some(coin => isVtxoSpent(coin) && !!coin.settledBy)).toBe(true)
    }

    async function packet(txid: string, type: number) {
      const { txs } = await indexer.getVirtualTxs([txid])
      const source = txs.map(tx => Transaction.fromPSBT(base64.decode(tx))).find(tx => tx.id === txid)
      const entry = source && Extension.fromTx(source).getPacketByType(type)
      if (!entry) throw new Error(`Missing renewed packet ${type} for ${txid}`)
      return hex.encode(entry.serialize())
    }
  } finally {
    for (const id of delegationIds) {
      await fetch(`${adminUrl}/v1/admin/delegation/${id}/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        signal: AbortSignal.timeout(5000),
      })
    }
    client.dispose()
    await wallet.dispose()
  }
}, 180_000)

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + 85_000
  for (;;) {
    const found = await read()
    if (found) return found
    if (Date.now() >= until) throw new Error('Executor renewal did not land')
    await sleep(500)
  }
}
