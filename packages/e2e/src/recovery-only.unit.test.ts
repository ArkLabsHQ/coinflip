import { arkade, asset, CSVMultisigTapscript, Extension, Transaction, UnknownPacket,
  type IndexerProvider, type OperatorInfo, type VirtualCoin, type Wallet } from '@arkade-os/sdk'
import { encodeBeaconBatch } from '@arkade-os/spellbook/beacon-order'
import { base64, hex } from '@scure/base'
import {
  beaconOrderContract, buildBeaconAdmission, discoverBeaconOrders, encodeTicket, executeBeaconStep, stageBeaconOrder,
  verifyFlipReceipt,
} from 'arkade-coinflip/dist/beacon-vault.js'
import { timeOfRound } from 'arkade-coinflip/dist/beacon/index.js'
import { createPoolFreshInput, readPoolFreshInput } from 'arkade-coinflip/dist/fresh-pool-input.js'
import {
  buildPoolRedemption, buildPoolSubscription, createPoolGameVault, poolStatePackets, readPoolGamePosition, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'

const publicKey = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const recipient = hex.decode('5120' + publicKey)
const published = {
  round: 34739869,
  signature: 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438',
}
const now = timeOfRound(published.round) + 5
const recoveryOnly = /recovery only/i
const stake = 500
const descriptor: PoolGameDescriptor = {
  version: 1, name: 'Original vault', network: 'mutinynet', operatorUrl: 'https://operator.invalid',
  controlAssetId: asset.AssetId.create('01'.repeat(32), 0).toString(),
  shareAssetId: asset.AssetId.create('01'.repeat(32), 1).toString(),
  operatorPubkey: publicKey, operatorPayoutPkScript: hex.encode(recipient),
  bootstrapTxid: '02'.repeat(32), checkpointPsbts: ['', ''],
  operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
  beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 },
}

async function fixture(table = descriptor) {
  const transactions = new Map<string, Transaction>()
  const coins: VirtualCoin[] = []
  const indexer = {
    getVtxos: jest.fn(async (query?: Parameters<IndexerProvider['getVtxos']>[0]) => ({
      vtxos: coins.filter(coin => query?.scripts?.includes(coin.script) ||
        query?.outpoints?.some(point => point.txid === coin.txid && point.vout === coin.vout)),
    })),
    getVirtualTxs: jest.fn(async (ids: string[]) => ({
      txs: ids.flatMap(id => {
        const tx = transactions.get(id)
        return tx ? [base64.encode(tx.toPSBT())] : []
      }),
    })),
  }
  const submitTx = jest.fn(async (psbt: string, checkpoints: string[]) => ({
    arkTxid: Transaction.fromPSBT(base64.decode(psbt)).id, finalArkTx: psbt, signedCheckpointTxs: checkpoints,
  }))
  const finalizeTx = jest.fn(async () => {})
  const checkpoint = CSVMultisigTapscript.encode({ pubkeys: [hex.decode(publicKey)], timelock: { type: 'seconds', value: 1536n } })
  const getInfo = async () => ({ network: table.network, signerPubkey: publicKey, forfeitPubkey: publicKey,
    unilateralExitDelay: 1536n, checkpointTapscript: hex.encode(checkpoint.script) }) as OperatorInfo
  const client = await arkade.Arkade.connect({ arkade: { getInfo, submitTx, finalizeTx }, indexer })
  const vault = createPoolGameVault(client, table)
  const orderScript = beaconOrderContract(client, table).pkScript
  const control = asset.AssetId.fromString(table.controlAssetId)
  function record(tx: Transaction, assets?: VirtualCoin['assets']) {
    const output = tx.getOutput(0)
    coins.push({ txid: tx.id, vout: 0, script: hex.encode(output.script!), value: Number(output.amount),
      status: { confirmed: true }, createdAt: new Date(now * 1000), expiresAt: new Date((now + 86_400) * 1000),
      isUnrolled: false, assets })
    transactions.set(tx.id, tx)
    return tx.id
  }
  function order(expires: number, tag: number) {
    const ticket = encodeTicket(recipient, stake, 'heads', expires, new Uint8Array(16).fill(tag))
    const tx = new Transaction({ version: 3 })
    tx.addInput({ txid: new Uint8Array(32).fill(tag), index: 0 })
    tx.addOutput({ script: orderScript, amount: BigInt(stake) })
    tx.addOutput(Extension.create([new UnknownPacket(44, ticket)]).txOut())
    return { id: record(tx), ticket }
  }
  function head(admitted?: ReturnType<typeof order>) {
    const tx = new Transaction({ version: 3 })
    tx.addInput({ txid: 'ee'.repeat(32), index: 0 })
    const packets = poolStatePackets({ phase: admitted ? 'funded' : 'idle', supply: 100_000n })
    if (admitted) {
      const admissionCheckpoint = new Transaction({ version: 3 })
      admissionCheckpoint.addInput({ txid: admitted.id, index: 0, witnessUtxo: { script: orderScript, amount: BigInt(stake) } })
      admissionCheckpoint.addOutput({ script: orderScript, amount: BigInt(stake) })
      transactions.set(admissionCheckpoint.id, admissionCheckpoint)
      tx.addInput({ txid: admissionCheckpoint.id, index: 0 })
      const round = Buffer.alloc(4)
      round.writeUInt32LE(published.round)
      packets.push(new UnknownPacket(36, encodeBeaconBatch([admitted.ticket], 6)), new UnknownPacket(37, round))
    }
    tx.addOutput({ script: vault.pkScript, amount: BigInt(100_330 + (admitted ? stake : 0)) })
    tx.addOutput(Extension.create([asset.Packet.create([
      asset.AssetGroup.create(control, null, [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], []),
    ]), ...packets]).txOut())
    return record(tx, [{ assetId: table.controlAssetId, amount: 1n }])
  }
  function member(shares: bigint) {
    const gate = createPoolFreshInput(client, table)
    const tx = new Transaction({ version: 3 })
    tx.addInput({ txid: (shares ? 'ab' : 'ac').repeat(32), index: 0 })
    tx.addOutput({ script: gate.pkScript, amount: 1330n })
    const owner = hex.decode(publicKey)
    const packets = [new UnknownPacket(42, owner), new UnknownPacket(43, Uint8Array.of(1, ...owner))]
    const shareAsset = asset.AssetId.fromString(table.shareAssetId)
    tx.addOutput(Extension.create(shares ? [asset.Packet.create([
      asset.AssetGroup.create(shareAsset, null, [asset.AssetInput.create(0, shares)], [asset.AssetOutput.create(0, shares)], []),
    ]), ...packets] : packets).txOut())
    const txid = record(tx, shares ? [{ assetId: table.shareAssetId, amount: shares }] : undefined)
    return readPoolFreshInput(gate, table, { txid, vout: 0 }, indexer)
  }
  const submitted = () => {
    expect(submitTx).toHaveBeenCalledTimes(1)
    const [psbt, checkpoints] = submitTx.mock.calls[0]
    return { tx: Transaction.fromPSBT(base64.decode(psbt)),
      inputs: checkpoints.map(value => hex.encode(Transaction.fromPSBT(base64.decode(value)).getInput(0).txid!)) }
  }
  return { client, vault, indexer, submitTx, order, head, member, submitted }
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(now * 1000)
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
})
afterEach(() => { jest.restoreAllMocks() })

it('rejects new wager funding before reading the index or wallet', async () => {
  const f = await fixture()
  const wallet = { getSpendableVtxos: jest.fn(), reserveVtxos: jest.fn() }
  const save = jest.fn()
  await expect(stageBeaconOrder(wallet as unknown as Wallet, f.client, descriptor, stake, 'heads', save))
    .rejects.toThrow(recoveryOnly)
  expect(f.indexer.getVtxos).not.toHaveBeenCalled()
  expect(wallet.getSpendableVtxos).not.toHaveBeenCalled()
  expect(wallet.reserveVtxos).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(f.submitTx).not.toHaveBeenCalled()
})

it('rejects direct construction of new admissions to an unguarded MutinyNet vault', async () => {
  const f = await fixture()
  f.head()
  f.order(now + 45, 1)
  const position = (await readPoolGamePosition(f.vault, descriptor, f.indexer))!
  const orders = await discoverBeaconOrders(f.client, descriptor)
  expect(orders).toHaveLength(1)
  expect(() => buildBeaconAdmission(f.client, descriptor, position, orders, published.round + 4)).toThrow(recoveryOnly)
  expect(f.submitTx).not.toHaveBeenCalled()
})

it('preserves LP redemption while rejecting new subscriptions to an unguarded MutinyNet vault', async () => {
  const f = await fixture()
  f.head()
  const position = (await readPoolGamePosition(f.vault, descriptor, f.indexer))!
  const [plain, lp] = await Promise.all([f.member(0n), f.member(100_000n)])
  const redemption = buildPoolRedemption(f.vault, descriptor, position, lp, 100_000n)
  const { arkTx } = await redemption.builder.build()
  expect(redemption).toMatchObject({ payoutSats: 100_000n, nextSupply: 0n })
  expect(arkTx.getOutput(0)).toMatchObject({ amount: 101_330n, script: recipient })
  expect(() => buildPoolSubscription(f.vault, descriptor, position, plain, 1000n)).toThrow(recoveryOnly)
  expect(f.submitTx).not.toHaveBeenCalled()
})

it('refunds an expired ticket and skips admission despite a forged network and recoveryOnly:false', async () => {
  const f = await fixture()
  f.head()
  f.order(now + 45, 1)
  const expired = f.order(now - 1, 2)
  const result = await executeBeaconStep(f.client, { ...descriptor, network: 'regtest' }, { recoveryOnly: false })
  const { tx, inputs } = f.submitted()
  expect(result).toEqual({ action: 'refunded', txid: tx.id })
  expect(inputs).toEqual([expired.id])
  expect(tx.getOutput(0)).toMatchObject({ amount: BigInt(stake), script: recipient })
})

it.each([
  ['checked MutinyNet', { ...descriptor, beacon: { ...descriptor.beacon, admissionProof: 1 as const } }],
  ['regtest', { ...descriptor, network: 'regtest' }],
])('admits live tickets to an eligible %s vault', async (_name, table) => {
  const f = await fixture(table)
  const head = f.head()
  const live = f.order(now + 45, 1)
  const result = await executeBeaconStep(f.client, table)
  const { tx, inputs } = f.submitted()
  expect(result).toEqual({ action: 'admitted', txid: tx.id })
  expect(inputs).toEqual([head, live.id])
})

it('settles an already funded MutinyNet wager and retains its exact verified receipt', async () => {
  const f = await fixture()
  const original = f.order(now + 45, 1)
  const head = f.head(original)
  const fetch = jest.fn(async () => Response.json(published))
  const result = await executeBeaconStep(f.client, descriptor, { recoveryOnly: true, relays: ['https://relay.invalid'], fetch })
  const { tx, inputs } = f.submitted()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(inputs).toEqual([head])
  expect(result).toMatchObject({ action: 'settled', txid: tx.id, receipts: [{
    orderTxid: original.id, round: published.round, signature: published.signature, stakeSats: stake, txid: tx.id,
  }] })
  expect(result.receipts).toHaveLength(1)
  expect(verifyFlipReceipt(result.receipts![0])).toBe(true)
})
