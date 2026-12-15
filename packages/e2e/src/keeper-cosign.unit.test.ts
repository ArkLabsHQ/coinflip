import {
  buildOffchainTx, CSVMultisigTapscript, MultisigTapscript, SingleKey, Transaction, verifyTapscriptSignatures,
  VtxoScript, type VirtualCoin,
} from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import Database from 'better-sqlite3'
import { KeeperFinalizer } from 'arkade-coinflip-server/dist/beacon/finalizer.js'
import { finalizations } from './test-helpers/keeper-store'

const encode = (tx: Transaction) => base64.encode(tx.toPSBT())
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt))

async function fixture(mode: 'split' | 'public' | 'one-shot' = 'split') {
  const intake = SingleKey.fromRandomBytes(), operator = SingleKey.fromRandomBytes()
  const owner = await intake.xOnlyPublicKey(), ark = await operator.xOnlyPublicKey()
  const exit = CSVMultisigTapscript.encode({ pubkeys: [ark], timelock: { type: 'seconds', value: 512n } })
  const leaves = mode === 'split' ? [[ark], [owner, ark]] : mode === 'one-shot' ? [[owner, ark]] : [[ark]]
  const trees = leaves.map(pubkeys => new VtxoScript([MultisigTapscript.encode({ pubkeys }).script]))
  const built = buildOffchainTx(trees.map((tree, vin) => ({
    txid: (vin + 1).toString().padStart(64, '0'), vout: 0, value: 1000,
    tapLeafScript: tree.leaves[0], tapTree: tree.encode(),
  })), [{ script: trees[0].pkScript, amount: 1000n * BigInt(trees.length) }], exit)
  const tx = mode === 'public' ? built.arkTx : await intake.sign(built.arkTx, [trees.length - 1])
  const cps = mode === 'one-shot' ? [await intake.sign(built.checkpoints[0])] : built.checkpoints
  const finalArkTx = encode(await operator.sign(tx.clone()))
  const signedCheckpointTxs = await Promise.all(cps.map(async cp => encode(await operator.sign(cp.clone()))))
  const response = { arkTxid: tx.id, finalArkTx, signedCheckpointTxs }
  const provider = { getInfo: jest.fn().mockResolvedValue({ version: 'v0.9.28', network: 'regtest' }),
    submitTx: jest.fn().mockResolvedValue(response), finalizeTx: jest.fn().mockResolvedValue(undefined) }
  const inputs = cps.map((cp, vin) => ({ txid: hex.encode(cp.getInput(0).txid!), vout: 0, isSpent: true,
    arkTxId: tx.id, spentBy: cp.id, value: 1000, script: hex.encode(trees[vin].pkScript) } as VirtualCoin))
  const successor = { txid: tx.id, vout: 0, value: 1000 * trees.length, script: hex.encode(trees[0].pkScript) } as VirtualCoin
  const index = { getVtxos: jest.fn().mockResolvedValue({ vtxos: inputs }),
    getVirtualTxs: jest.fn().mockResolvedValue({ txs: signedCheckpointTxs }) }
  const db = new Database(':memory:'), store = finalizations(db)
  const warn = jest.fn(), timing = jest.fn()
  const restart = () => new KeeperFinalizer(provider, index, store, warn)
  const keeper = restart(), client = keeper.providerFor('keeper', timing, mode === 'split' ? intake : undefined)
  const submit = () => client.submitTx(encode(tx), cps.map(encode))
  const verify = (values: string[]) => {
    expect(values).toHaveLength(cps.length)
    values.map(decode).forEach((cp, vin) => {
      expect(cp.id).toBe(cps[vin].id)
      verifyTapscriptSignatures(cp, 0, leaves[vin].map(key => hex.encode(key)))
    })
  }
  return { db, store, keeper, restart, intake, client, provider, index, warn, timing, tx, cps, submit, verify, response,
    indexed: () => index.getVtxos.mockResolvedValue({ vtxos: [...inputs, successor] }) }
}

it.each(['submit', 'finalize'])('recovers a treasury split after a lost %s without signing again', async lost => {
  const f = await fixture()
  const sign = jest.spyOn(f.intake, 'sign')
  try {
    if (lost === 'submit') {
      f.provider.submitTx.mockRejectedValueOnce(new Error('lost submit'))
      await expect(f.submit()).rejects.toThrow('lost submit')
    } else {
      const result = await f.submit()
      const returned = result.signedCheckpointTxs.map(decode)
      expect(returned.map(cp => cp.getInput(0).tapScriptSig?.length)).toEqual([1, 1])
      f.provider.finalizeTx.mockRejectedValueOnce(new Error('lost finalize'))
      returned[1] = await f.intake.sign(returned[1])
      await expect(f.client.finalizeTx(f.tx.id, returned.map(encode))).rejects.toThrow('lost finalize')
    }
    const [{ intent }] = await f.store.page(0, 3)
    expect(intent.checkpoints.map(cp => decode(cp).getInput(0).tapScriptSig?.length ?? 0)).toEqual([0, 1])
    expect(Boolean(intent.signed)).toBe(lost === 'finalize')
    expect(f.provider.submitTx).toHaveBeenCalledWith(encode(f.tx), f.cps.map(encode))
    sign.mockClear()
    const recovered = f.restart()
    await recovered.recover()
    expect(f.warn).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(f.provider.submitTx).toHaveBeenCalledTimes(1)
    expect(f.provider.finalizeTx).toHaveBeenCalledTimes(lost === 'submit' ? 1 : 2)
    f.verify(f.provider.finalizeTx.mock.calls.at(-1)![1])
    f.indexed()
    await recovered.recover()
    expect(await f.store.page(0, 3)).toEqual([])
  } finally { f.db.close() }
})

it.each(['one-shot', 'public'] as const)('distinguishes a %s transaction by the submitted checkpoint signatures', async mode => {
  const f = await fixture(mode)
  try {
    const result = await f.submit()
    f.verify(result.signedCheckpointTxs)
    if (mode === 'public') {
      expect(f.timing).not.toHaveBeenCalled()
      await f.client.finalizeTx(f.tx.id, result.signedCheckpointTxs)
      expect(f.timing).toHaveBeenCalledWith(expect.objectContaining({ txid: f.tx.id }))
    } else {
      expect(f.timing).toHaveBeenCalledWith(expect.objectContaining({ txid: f.tx.id, oneShot: true, finalizeMs: 0 }))
      await f.keeper.recover()
      expect(f.provider.finalizeTx).not.toHaveBeenCalled()
    }
    expect(f.warn).not.toHaveBeenCalled()
    f.indexed()
    await f.keeper.recover()
    expect(await f.store.page(0, 3)).toEqual([])
  } finally { f.db.close() }
})

it('rejects a mismatched checkpoint or identity before signing or sending', async () => {
  const f = await fixture()
  try {
    const sign = jest.spyOn(f.intake, 'sign')
    await expect(f.client.submitTx(encode(f.tx), f.cps.map(encode).reverse())).rejects.toThrow('does not match')
    const wrong = f.keeper.providerFor('keeper', undefined, SingleKey.fromRandomBytes())
    await expect(wrong.submitTx(encode(f.tx), f.cps.map(encode))).rejects.toThrow('original signer')
    expect(sign).not.toHaveBeenCalled()
    expect(f.provider.submitTx).not.toHaveBeenCalled()
    expect(await f.store.page(0, 3)).toEqual([])
  } finally { f.db.close() }
})

it.each(['checkpoint', 'ark'])('does not accept an incomplete %s signature set', async kind => {
  const f = await fixture()
  try {
    if (kind === 'checkpoint') f.response.signedCheckpointTxs[1] = encode(f.cps[1])
    else f.response.finalArkTx = encode(f.tx)
    await expect(f.submit()).rejects.toThrow('Incomplete keeper signatures')
    expect((await f.store.page(0, 3))[0].intent.signed).toBeUndefined()
    expect(f.provider.finalizeTx).not.toHaveBeenCalled()
    expect(f.timing).not.toHaveBeenCalled()
  } finally { f.db.close() }
})
