import { arkade, asset, CSVMultisigTapscript, EmulatorPacket, Extension, P2A, Transaction, UnknownPacket,
  type IndexerProvider, type OperatorInfo, type VirtualCoin } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { encodeTicket, recoverBeaconReceipt, timeOfBeaconRound } from 'arkade-coinflip/dist/beacon-vault'
import { liquidityOrderContract } from 'arkade-coinflip/dist/liquidity-input'
import { carryStatePackets, createPoolGameVault, elasticDescriptors, poolStatePackets,
  type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault'

const pk = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const recipient = hex.decode('5120' + pk)
const control = (slot: number) => asset.AssetId.create('01'.repeat(32), slot)
const round = 2_112_345, expires = timeOfBeaconRound(round, 'evmnet')
const ticket = encodeTicket(recipient, 500, 'heads', expires, new Uint8Array(16))
const table: PoolGameDescriptor = {
  version: 1, name: 'Carry test', network: 'regtest', operatorUrl: 'https://operator.invalid',
  controlAssetId: control(5).toString(), shareAssetId: control(1).toString(), operatorPubkey: pk,
  operatorPayoutPkScript: hex.encode(recipient), bootstrapTxid: '02'.repeat(32), checkpointPsbts: ['', ''],
  operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
  beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75, admissionProof: 1, atomicLiquidity: 1,
    drand: 'evmnet', directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1, partialFill: 1 },
}

async function fixture() {
  const txs = new Map<string, Transaction>(), coins: VirtualCoin[] = []
  const indexer = {
    getVtxos: async (q?: Parameters<IndexerProvider['getVtxos']>[0]) => ({
      vtxos: coins.filter(c => q?.scripts?.includes(c.script) ||
        q?.outpoints?.some(o => c.txid === o.txid && c.vout === o.vout)),
    }),
    getVirtualTxs: async (ids: string[]) => ({ txs: ids.filter(id => txs.has(id)).map(id => base64.encode(txs.get(id)!.toPSBT())) }),
  }
  const checkpoint = CSVMultisigTapscript.encode({ pubkeys: [hex.decode(pk)], timelock: { type: 'seconds', value: 1536n } })
  const getInfo = async () => ({ network: 'regtest', signerPubkey: pk, forfeitPubkey: pk,
    unilateralExitDelay: 1536n, checkpointTapscript: hex.encode(checkpoint.script) }) as OperatorInfo
  const client = await arkade.Arkade.connect({ arkade: { getInfo }, indexer })
  const [bank, ...games] = elasticDescriptors(table).map(d => createPoolGameVault(client, d))
  const contracts = [bank, liquidityOrderContract(client, table), ...games], game = contracts[5]
  function coin(txid: string, vout: number, script: Uint8Array, value: number, slot?: number) {
    const row: VirtualCoin = { txid, vout, script: hex.encode(script), value, status: { confirmed: true },
      isUnrolled: false, createdAt: new Date((expires - 2) * 1000),
      assets: slot === undefined ? [] : [{ assetId: control(slot).toString(), amount: 1n }] }
    coins.push(row)
    return row
  }
  function spend(tx: Transaction, input: VirtualCoin, index = input.vout) {
    const cp = new Transaction({ version: 3 })
    const witnessUtxo = { amount: BigInt(input.value), script: hex.decode(input.script) }
    cp.addInput({ txid: input.txid, index, witnessUtxo })
    cp.addOutput(witnessUtxo)
    txs.set(cp.id, cp)
    tx.addInput({ txid: cp.id, index: 0, witnessUtxo })
    Object.assign(input, { isSpent: true, spentBy: cp.id })
  }
  function record(tx: Transaction, vout: number, from: VirtualCoin[]) {
    tx.addOutput(P2A)
    txs.set(tx.id, tx)
    for (const previous of from) previous.arkTxId = tx.id
    return coin(tx.id, vout, game.pkScript, 10_830, 5)
  }
  const group = (slot: number, i = slot, change = 1n) => asset.AssetGroup.create(control(slot), null,
    [asset.AssetInput.create(i, slot === 1 ? 2n : 1n)], [asset.AssetOutput.create(i, change)], [])
  const admission = new Transaction({ version: 3 })
  const inputs = [coin('aa'.repeat(32), 1, game.pkScript, 10_330, 5), coin('bb'.repeat(32), 0, recipient, 500)]
  inputs.forEach(c => spend(admission, c))
  admission.addOutput({ script: game.pkScript, amount: 10_830n })
  const number = Buffer.alloc(4)
  number.writeUInt32LE(round)
  admission.addOutput(Extension.create([
    asset.Packet.create([group(5, 0)]), ...poolStatePackets({ phase: 'funded', supply: 10_000n }),
    new UnknownPacket(36, ticket), new UnknownPacket(37, number), new UnknownPacket(44, ticket),
    EmulatorPacket.create([{ vin: 0, script: game.unlock.direct({ arkadeScript: [round] }).fn.arkadeScript! }]),
  ]).txOut())
  const start = record(admission, 0, inputs)
  function carry(previous: VirtualCoin, fault?: 'checkpoint' | 'round' | 'leaf' | 'share burn') {
    const tx = new Transaction({ version: 3 })
    const leaves = contracts.map((vault, vin) => {
      if (vin === 5) spend(tx, previous, fault === 'checkpoint' ? 1 : previous.vout)
      else tx.addInput({ txid: new Uint8Array(32).fill(vin + 1), index: 0 })
      tx.addOutput({ amount: vin === 5 ? 10_830n : 330n, script: vin === 1 ? recipient : vault.pkScript })
      const leaf = vin === 0 ? vault.unlock.liquidity() : vin === 1 ? vault.unlock.fill() : vault.unlock.carry()
      return { vin, script: vin === 4 && fault === 'leaf' ? game.unlock.carry().fn.arkadeScript! : leaf.fn.arkadeScript! }
    })
    const states = games.map((_, i) => i === 3 ? { phase: 'funded' as const, navSats: 10_000n, supply: 10_000n,
      batch: { ticketsHex: hex.encode(ticket), round: fault === 'round' ? round + 1 : round } }
      : { phase: 'idle' as const, navSats: 0n, supply: 10_000n })
    const groups = contracts.map((_, i) => group(i, i, i === 1 && fault === 'share burn' ? 2n : 1n))
    tx.addOutput(Extension.create([asset.Packet.create(groups), EmulatorPacket.create(leaves),
      ...carryStatePackets(9_999n, 1, states)]).txOut())
    const next = record(tx, 5, [previous])
    coin(tx.id, 0, bank.pkScript, 330, 0)
    return next
  }
  function renew(previous: VirtualCoin, fault?: 'renewal' | 'proof output') {
    const tx = new Transaction({ version: 3 }), batch = 'da'.repeat(32)
    const vout = fault === 'proof output' ? 1 : 0
    tx.addInput({ txid: 'ba'.repeat(32), index: 0 })
    if (vout) tx.addOutput({ amount: 330n, script: recipient })
    tx.addOutput({ amount: BigInt(previous.value), script: game.pkScript })
    const proof = asset.AssetGroup.create(control(5), null, [asset.AssetInput.createProof('ce'.repeat(32), 0, 0n)],
      [asset.AssetOutput.create(vout, 1n)], [])
    const packets = Extension.fromTx(txs.get(previous.txid)!).getPackets().filter(p => p.type() >= 32).map(p => {
      if (fault !== 'renewal' || p.type() !== 47) return p
      const changed = Uint8Array.from(p.serialize())
      changed[0]++
      return new UnknownPacket(47, changed)
    })
    tx.addOutput(Extension.create([asset.Packet.create([proof]), ...packets]).txOut())
    Object.assign(previous, { isSpent: true, settledBy: batch, isPreconfirmed: true })
    return Object.assign(record(tx, vout, []), { commitmentTxIds: [batch], isPreconfirmed: false })
  }
  const observe = jest.fn()
  const recover = () => recoverBeaconReceipt(client, table, admission.id, undefined, observe)
  return { client, carry, renew, start, recover, observe, coins }
}

it('follows a shared withdrawal through a proof renewal and a second carry without selecting the treasury', async () => {
  const f = await fixture()
  try {
    const next = f.renew(f.carry(f.start))
    await expect(f.recover()).resolves.toBeUndefined()
    expect(f.observe).toHaveBeenLastCalledWith(expect.objectContaining({ headTxid: next.txid }))
    const last = f.carry(next)
    await expect(f.recover()).resolves.toBeUndefined()
    expect(f.observe).toHaveBeenLastCalledWith(expect.objectContaining({
      admissionTxid: f.start.txid, headTxid: last.txid, headVout: 5, settlementTxid: null,
    }))
    f.coins.splice(f.coins.indexOf(last), 1)
    f.observe.mockClear()
    await expect(f.recover()).resolves.toBeUndefined()
    expect(f.observe).not.toHaveBeenCalled()
  } finally { await f.client.dispose() }
})

it.each(['checkpoint', 'round', 'leaf', 'share burn', 'renewal', 'proof output'] as const)('rejects a carry with a mismatched %s', async fault => {
  const f = await fixture()
  try {
    if (fault === 'renewal' || fault === 'proof output') f.renew(f.carry(f.start), fault)
    else f.carry(f.start, fault)
    await expect(f.recover()).rejects.toThrow(/carry|renewal/i)
    expect(f.observe).not.toHaveBeenCalled()
  } finally { await f.client.dispose() }
})
