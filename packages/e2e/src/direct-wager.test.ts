import { ArkAddress, arkade, isVtxoSpent, SingleKey, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { EvmnetProofUnavailableError } from '@arkade-os/spellbook/evmnet'
import { readArcadeRound } from 'arkade-coinflip/dist/beacon-receipt.js'
import {
  createBeaconReceiptReader, discoverBeaconOrders, executeBeaconStep, timeOfBeaconRound,
  verifyFlipReceipt, verifyIndexedBeaconReceipt,
} from 'arkade-coinflip/dist/beacon-vault.js'
import { directRequest, relayDirectWager } from 'arkade-coinflip/dist/direct-relay.js'
import { stageDirectWager, type DirectStage } from 'arkade-coinflip/dist/direct-wager.js'
import { readPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'

it('survives an abandoned wager and funds two independent Direct games before either settles', async () => {
  const wallets: Wallet[] = []
  const clients: arkade.Arkade[] = []
  try {
    for (let i = 0; i < 3; i++) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      clients.push(await arkade.Arkade.connect({
        arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network,
      }))
    }

    const [founder, disconnected, player] = wallets
    const [keeper, disconnectedClient, playerClient] = clients
    const indexer = founder.indexerProvider
    await fundWallet(founder, 175_000)
    const [disconnectedAddress, playerAddress] = await Promise.all([disconnected.getAddress(), player.getAddress()])
    await founder.send({ recipients: [
      { address: disconnectedAddress, amount: 30_000 }, { address: playerAddress, amount: 30_000 },
    ] })
    await Promise.all([disconnected, player].map(wallet => waitForIndexedResult('funded test player', async () => {
      const { available } = await wallet.getBalance()
      return available === 30_000 ? true : undefined
    })))
    async function openDirect(name: string) {
      let journal: PoolBootstrapJournal | undefined
      const { descriptor, snapshot } = await bootstrapPool(founder, {
        name, network: 'regtest', operatorUrl: regtest.ark, initialNavSats: '50000',
        minHouseEdgeBps: 100, maxStakeBps: 2000,
        beacon: {
          games: 2, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, drand: 'evmnet',
          depositFeeBps: 50, withdrawalFeeBps: 75,
        },
      }, { load: async () => journal, save: async saved => { journal = structuredClone(saved) } })
      const vault = createPoolGameVault(keeper, descriptor)
      const readHead = () => readPoolGamePosition(vault, descriptor, indexer)
      const idle = await waitForVaultHead(readHead, snapshot.outpoint)
      expect(idle.state).toMatchObject({ phase: 'idle', navSats: 50_000n })
      return { descriptor, readHead, idle }
    }
    const lane = await openDirect('Direct wager regtest')
    const { descriptor, readHead, idle } = lane

    const balance = async (wallet: Wallet) => {
      const address = ArkAddress.decode(await wallet.getAddress())
      const result = await indexer.getVtxos({ scripts: [hex.encode(address.pkScript)], spendableOnly: true })
      return result.vtxos.reduce((sum, coin) => sum + coin.value, 0)
    }
    const disconnectedBalance = await balance(disconnected)
    const playerBalance = await balance(player)
    const stake = 1_000
    const abandoned = await stageDirectWager(disconnected, disconnectedClient, descriptor, stake, 'heads', async () => {})
    const missingCheckpoint = directRequest(abandoned)
    Reflect.deleteProperty(missingCheckpoint.inputs[0], 'checkpointSignature')
    const invalidCheckpoint = directRequest(abandoned)
    const original = invalidCheckpoint.inputs[0].checkpointSignature
    invalidCheckpoint.inputs[0].checkpointSignature = (original[0] === '0' ? '1' : '0') + original.slice(1)
    const submitted = jest.fn()
    await expect(relayDirectWager(founder, keeper, descriptor, missingCheckpoint, submitted)).rejects.toThrow()
    await expect(relayDirectWager(founder, keeper, descriptor, invalidCheckpoint, submitted)).rejects.toThrow()
    expect(submitted).not.toHaveBeenCalled()

    const storedOutputs = await indexer.getVtxos({
      outpoints: [{ txid: abandoned.arkTxid, vout: 0 }, ...abandoned.inputOutpoints], spendableOnly: false,
    })
    expect(storedOutputs.vtxos).toHaveLength(abandoned.inputOutpoints.length)
    expect(storedOutputs.vtxos.every(coin => !isVtxoSpent(coin))).toBe(true)
    expect((await waitForVaultHead(readHead, idle.coin)).state).toEqual(idle.state)
    expect(await balance(disconnected)).toBe(disconnectedBalance)

    const admit = async ({ descriptor, readHead, idle }: typeof lane, stage: DirectStage,
      player: Wallet, playerClient: arkade.Arkade, preWagerBalance: number) => {
      expect(await relayDirectWager(founder, keeper, descriptor, directRequest(stage))).toBe(stage.arkTxid)
      const funded = await waitForVaultHead(readHead, { txid: stage.arkTxid, vout: 0 })
      expect(funded.state).toMatchObject({
        phase: 'funded', supply: idle.state.supply, batch: { round: stage.direct.round },
      })
      expect(BigInt(funded.coin.value)).toBe(funded.state.navSats + 330n + BigInt(stake))
      const spent = await indexer.getVtxos({ outpoints: stage.inputOutpoints, spendableOnly: false })
      expect(spent.vtxos).toHaveLength(stage.inputOutpoints.length)
      expect(spent.vtxos.every(coin => coin.arkTxId === stage.arkTxid && isVtxoSpent(coin))).toBe(true)
      expect(await discoverBeaconOrders(keeper, descriptor)).toEqual([])
      expect(await balance(player)).toBe(preWagerBalance - stake)
      const pending = await readPoolActivity(keeper, descriptor, poolGameSnapshot(funded), { requireCurrent: true })
      expect(pending.lockedStakeSats).toBe(String(stake))
      return { descriptor, readHead, idle, stage, funded, player, playerClient, preWagerBalance }
    }

    const settle = async ({ descriptor, readHead, idle, stage, funded, player, playerClient, preWagerBalance }:
      Awaited<ReturnType<typeof admit>>) => {
      const readReceipt = createBeaconReceiptReader(playerClient, undefined, { watch: true })
      let getVtxos = jest.spyOn(player.indexerProvider, 'getVtxos')
      const queried = ({ txid, vout }: { txid: string; vout: number }) =>
        getVtxos.mock.calls.filter(([query]) => query?.outpoints?.some(point => point.txid === txid && point.vout === vout))
      const report = jest.fn()
      expect(await readReceipt(descriptor, stage.arkTxid, report)).toBeUndefined()
      expect(await readReceipt(descriptor, stage.arkTxid, report)).toBeUndefined()
      expect(report).toHaveBeenCalledTimes(2)
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'admitted', headTxid: stage.arkTxid }))
      expect(queried(funded.coin)).toHaveLength(2)
      expect(queried(idle.coin)).toHaveLength(1)
      getVtxos.mockRestore()

      const drawAt = timeOfBeaconRound(stage.direct.round, 'evmnet') * 1_000
      await sleep(Math.max(0, drawAt - Date.now()))
      await waitForIndexedResult('committed evmnet proof', async () => {
        try { return await readArcadeRound(stage.direct.round, { retryNotFound: true }, 'evmnet') }
        catch (error) {
          if (error instanceof EvmnetProofUnavailableError && error.round === stage.direct.round) return
          throw error
        }
      })
      const settled = await waitForIndexedResult('direct wager settlement', async () => {
        const step = await executeBeaconStep(keeper, descriptor, { expectedRound: stage.direct.round, refundOrders: false })
        return step.action === 'settled' ? step : undefined
      })
      const [receipt] = settled.receipts ?? []
      expect(receipt).toMatchObject({ orderTxid: stage.arkTxid, txid: settled.txid, stakeSats: stake, drand: 'evmnet' })
      expect(verifyFlipReceipt(receipt!)).toBe(true)
      getVtxos = jest.spyOn(player.indexerProvider, 'getVtxos')
      const replay = await waitForIndexedResult('direct wager receipt', async () => {
        const found = await readReceipt(descriptor, stage.arkTxid)
        return found && found !== 'refunded' ? found : undefined
      })
      expect(queried(idle.coin).length).toBeGreaterThan(0)
      getVtxos.mockRestore()
      expect(replay).toEqual(receipt)
      expect(await verifyIndexedBeaconReceipt(playerClient, descriptor, replay)).toMatchObject({
        orderTxid: stage.arkTxid, admissionTxid: stage.arkTxid, settlementTxid: settled.txid,
      })
      const final = await waitForVaultHead(readHead, { txid: replay.txid, vout: 0 })
      expect(final.state).toMatchObject({
        phase: 'idle', supply: idle.state.supply, navSats: funded.state.navSats + BigInt(stake - replay.payoutSats),
      })
      const expectedBalance = preWagerBalance - stake + replay.payoutSats
      await waitForIndexedResult('player change and payout', async () => (await balance(player)) === expectedBalance ? true : undefined)
      return { final, expectedBalance, payoutSats: replay.payoutSats }
    }

    const first = await settle(await admit(lane,
      await stageDirectWager(player, playerClient, descriptor, stake, 'tails', async () => {}),
      player, playerClient, playerBalance,
    ))
    await expect(relayDirectWager(founder, keeper, descriptor, directRequest(abandoned))).rejects.toThrow()
    expect((await waitForVaultHead(readHead, first.final.coin)).state).toEqual(first.final.state)
    expect(await balance(disconnected)).toBe(disconnectedBalance)

    const other = await openDirect('Direct parallel regtest')
    expect(other.descriptor.controlAssetId).not.toBe(descriptor.controlAssetId)
    expect(other.descriptor.shareAssetId).not.toBe(descriptor.shareAssetId)
    const [heads, tails] = await Promise.all([
      stageDirectWager(player, playerClient, descriptor, stake, 'heads', async () => {}),
      stageDirectWager(disconnected, disconnectedClient, other.descriptor, stake, 'tails', async () => {}),
    ])
    const [a, b] = await Promise.all([
      admit({ ...lane, idle: first.final }, heads, player, playerClient, first.expectedBalance),
      admit(other, tails, disconnected, disconnectedClient, disconnectedBalance),
    ])
    expect(a.funded.coin.txid).not.toBe(b.funded.coin.txid)
    const [second, parallel] = await Promise.all([settle(a), settle(b)])
    const otherHistory = await readPoolActivity(keeper, other.descriptor, poolGameSnapshot(parallel.final), { requireCurrent: true })
    expect(otherHistory).toMatchObject({ lockedStakeSats: '0', stakedSats: String(stake), paidSats: String(parallel.payoutSats) })
    const history = await readPoolActivity(keeper, descriptor, poolGameSnapshot(second.final), { requireCurrent: true })
    expect(history).toMatchObject({
      lockedStakeSats: '0',
      stakedSats: String(2 * stake),
      paidSats: String(first.payoutSats + second.payoutSats),
      gamePnlSats: String(2 * stake - first.payoutSats - second.payoutSats),
    })
  } finally {
    await Promise.allSettled(clients.map(client => client.dispose()))
    await Promise.allSettled(wallets.map(wallet => wallet.dispose()))
  }
}, 180_000)
