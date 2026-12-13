import { Transaction, type VirtualCoin } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { indexedPoolSpend, PoolSpendConflict } from 'arkade-coinflip/dist/pool-transactions.js'
import { BeaconOrderRetries } from 'arkade-coinflip/dist/beacon-recovery.js'
import { KeeperSpendMonitor } from 'arkade-coinflip/dist/beacon-submit.js'

const monitor = new KeeperSpendMonitor()
const sendKeeperSpend = monitor.send.bind(monitor)
const script = hex.decode('5120' + '99'.repeat(32))
function spend(ids: string[], amount: bigint) {
  const tx = new Transaction({ version: 3 })
  for (const txid of ids) tx.addInput({ txid, index: 0, witnessUtxo: { script, amount: 500n } })
  tx.addOutput({ script, amount })
  return tx
}

function fixture(firstInput = '11') {
  const sources = [firstInput.repeat(32), '22'.repeat(32)]
  const checkpoints = sources.map(id => spend([id], 500n))
  const arkTx = spend(checkpoints.map(tx => tx.id), 1000n)
  const inputs = sources.map((txid, i) => ({
    txid, vout: 0, script: hex.encode(script), value: 500, isSpent: true,
    spentBy: checkpoints[i].id, arkTxId: arkTx.id,
  } as VirtualCoin))
  const output = { txid: arkTx.id, vout: 0, script: hex.encode(script), value: 1000 } as VirtualCoin
  const getVtxos = jest.fn(async ({ outpoints }: any) => ({ vtxos: outpoints.length === 2 ? inputs : [output] }))
  const getVirtualTxs = jest.fn(async (_ids: string[]) => ({ txs: [base64.encode(arkTx.toPSBT())] }))
  const built = { arkTx, checkpoints }
  const reply = { txid: arkTx.id, signedArkTx: base64.encode(arkTx.toPSBT()), signedCheckpointTxs: [] as string[] }
  let finish!: (value: typeof reply) => void, fail!: (error: Error) => void
  const held = new Promise<typeof reply>((resolve, reject) => { finish = resolve; fail = reject })
  const builder = { send: jest.fn(() => held), build: jest.fn(async () => built) }
  return { builder, built, inputs, output, indexer: { getVtxos, getVirtualTxs }, reply, finish, fail }
}

it('requires the complete checkpoint set, exact input spends, successor amount, script and transaction', async () => {
  const { indexer, inputs, output, built } = fixture()
  const check = () => indexedPoolSpend(indexer, built)
  expect((await check())?.id).toBe(built.arkTx.id)
  for (const vtxos of [[inputs[0]], [...inputs, inputs[0]], [inputs[0], { ...inputs[1], isSpent: false, spentBy: '', arkTxId: '' }]]) {
    indexer.getVtxos.mockResolvedValueOnce({ vtxos })
    expect(await check()).toBeUndefined()
  }
  for (const successor of [{ ...output, value: 999 }, { ...output, script: '51' }]) {
    indexer.getVtxos.mockResolvedValueOnce({ vtxos: inputs }).mockResolvedValueOnce({ vtxos: [successor] })
    expect(await check()).toBeUndefined()
  }
  indexer.getVirtualTxs.mockResolvedValueOnce({ txs: [base64.encode(built.checkpoints[0].toPSBT())] })
  await expect(check()).rejects.toThrow('mismatched')
  await expect(indexedPoolSpend(indexer, { ...built, checkpoints: built.checkpoints.slice().reverse() })).rejects.toThrow('checkpoint')
  inputs[1].value++
  await expect(check()).rejects.toThrow('indexed source')
})

describe('Lost keeper submission reply', () => {
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  it('does no extra work for a normal response and never retries a rejection', async () => {
    for (const rejected of [false, true]) {
      const { builder, indexer, reply, finish, fail } = fixture()
      const result = sendKeeperSpend(builder, indexer)
      if (rejected) {
        fail(new Error('operator rejection'))
        await expect(result).rejects.toThrow('operator rejection')
      } else {
        finish(reply)
        expect(await result).toBe(reply)
      }
      await jest.advanceTimersByTimeAsync(5000)
      expect(builder.build).not.toHaveBeenCalled()
      expect(builder.send).toHaveBeenCalledTimes(1)
      expect(indexer.getVtxos).not.toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    }
  })

  it('keeps waiting through an offline index and missing inputs, then recovers once', async () => {
    const { builder, indexer, reply, fail } = fixture()
    indexer.getVtxos.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ vtxos: [] })
    const done = jest.fn()
    const result = sendKeeperSpend(builder, indexer).then(done)
    await jest.advanceTimersByTimeAsync(13999)
    expect(done).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    await result
    expect(done.mock.calls[0][0].txid).toBe(reply.txid)
    expect(done.mock.calls[0][0].indexed.id).toBe(reply.txid)
    expect(base64.encode(done.mock.calls[0][0].indexed.toPSBT())).toBe(reply.signedArkTx)
    fail(new Error('late disconnect'))
    await jest.advanceTimersByTimeAsync(20000)
    expect(jest.getTimerCount()).toBe(0)
    expect(done).toHaveBeenCalledTimes(1)
    expect(builder.send).toHaveBeenCalledTimes(1)
    expect(builder.build).toHaveBeenCalledTimes(1)
  })

  it('suspends probes on keeper shutdown and resumes the same submission', async () => {
    const { builder, indexer, finish, reply } = fixture()
    const keeper = new KeeperSpendMonitor()
    const result = keeper.send(builder, indexer)
    keeper.setPaused(true)
    await jest.advanceTimersByTimeAsync(60000)
    expect(indexer.getVtxos).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
    keeper.setPaused(false)
    await jest.advanceTimersByTimeAsync(2000)
    expect((await result).txid).toBe(reply.txid)
    finish(reply)
    expect(builder.send).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('drains every outstanding submission and permanently fences new sends', async () => {
    const keeper = new KeeperSpendMonitor()
    const success = fixture()
    const rejection = fixture('33')
    const blocked = fixture('44')
    const paid = keeper.send(success.builder, success.indexer)
    const rejected = expect(keeper.send(rejection.builder, rejection.indexer)).rejects.toThrow('operator rejection')
    const complete = jest.fn()
    const draining = keeper.drain().then(complete)
    const trySend = async () => keeper.send(blocked.builder, blocked.indexer)

    await expect(trySend()).rejects.toThrow('Keeper is shutting down')
    keeper.setPaused(true)
    await jest.advanceTimersByTimeAsync(2000)
    expect(success.indexer.getVtxos).not.toHaveBeenCalled()
    expect(rejection.indexer.getVtxos).not.toHaveBeenCalled()
    keeper.setPaused(false)
    await expect(trySend()).rejects.toThrow('Keeper is shutting down')
    expect(blocked.builder.send).not.toHaveBeenCalled()

    success.finish(success.reply)
    await expect(paid).resolves.toBe(success.reply)
    await jest.advanceTimersByTimeAsync(0)
    expect(complete).not.toHaveBeenCalled()
    rejection.fail(new Error('operator rejection'))
    await rejected
    await draining

    expect(complete).toHaveBeenCalledTimes(1)
    expect(success.builder.send).toHaveBeenCalledTimes(1)
    expect(rejection.builder.send).toHaveBeenCalledTimes(1)
    await expect(trySend()).rejects.toThrow('Keeper is shutting down')
    expect(blocked.builder.send).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('drains a lost submission reply after observing the exact indexed spend', async () => {
    const { builder, built, indexer, fail } = fixture()
    const keeper = new KeeperSpendMonitor()
    const submitted = keeper.send(builder, indexer)
    const complete = jest.fn()
    const draining = keeper.drain().then(complete)

    await jest.advanceTimersByTimeAsync(1999)
    expect(complete).not.toHaveBeenCalled()
    expect(indexer.getVtxos).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    const result = await submitted
    await draining

    expect(result).toMatchObject({ txid: built.arkTx.id, indexed: { id: built.arkTx.id } })
    expect(complete).toHaveBeenCalledTimes(1)
    fail(new Error('late disconnect'))
    await jest.advanceTimersByTimeAsync(20000)
    expect(builder.send).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('recovers the exact spend through a second read if both replies are stalled', async () => {
    const { builder, indexer, inputs, reply, fail } = fixture()
    let release!: () => void
    indexer.getVtxos.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ vtxos: inputs }) }))
    const result = sendKeeperSpend(builder, indexer)
    await jest.advanceTimersByTimeAsync(5999)
    expect(indexer.getVtxos).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect((await result).txid).toBe(reply.txid)
    expect(indexer.getVtxos).toHaveBeenCalledTimes(3)
    expect(indexer.getVirtualTxs).toHaveBeenCalledTimes(1)
    release()
    fail(new Error('late disconnect'))
    await jest.advanceTimersByTimeAsync(60000)
    expect(indexer.getVtxos).toHaveBeenCalledTimes(3)
    expect(indexer.getVirtualTxs).toHaveBeenCalledTimes(1)
    expect(builder.send).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('caps concurrent probes when the operator reply and every read are held', async () => {
    const { builder, indexer, reply, finish } = fixture()
    const release: Array<() => void> = []
    indexer.getVtxos.mockImplementation(() => new Promise(resolve => { release.push(() => resolve({ vtxos: [] })) }))
    const result = sendKeeperSpend(builder, indexer)
    await jest.advanceTimersByTimeAsync(60000)
    expect(indexer.getVtxos).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
    expect(builder.send).toHaveBeenCalledTimes(1)
    finish(reply)
    expect(await result).toBe(reply)
    for (const resolve of release) resolve()
    await jest.advanceTimersByTimeAsync(20000)
    expect(indexer.getVtxos).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('releases two stale admission reads after renewal without losing the still-unspent ticket', async () => {
    const workers = [new BeaconOrderRetries(), new BeaconOrderRetries()]
    const old = workers.map(() => fixture())
    const ticket = old[0].inputs[1].txid
    const attempts = workers.map((worker, i) => {
      const { builder, inputs, indexer } = old[i]
      Object.assign(inputs[0], { settledBy: 'aa'.repeat(32), spentBy: '', arkTxId: '' })
      Object.assign(inputs[1], { isSpent: false, spentBy: '', arkTxId: '' })
      return expect(worker.admit([ticket], () => worker.spends.send(builder, indexer))).rejects.toBeInstanceOf(PoolSpendConflict)
    })
    expect(workers.every(worker => !worker.ready('admit', ticket))).toBe(true)
    await jest.advanceTimersByTimeAsync(2000)
    await Promise.all(attempts)
    expect(workers.every(worker => worker.ready('admit', ticket))).toBe(true)
    const fresh = fixture('33')
    expect(fresh.inputs[1].txid).toBe(ticket)
    const next = workers[0].admit([ticket], () => workers[0].spends.send(fresh.builder, fresh.indexer))
    for (const previous of old) previous.fail(new Error('late rejection on superseded head'))
    fresh.finish(fresh.reply)
    await expect(next).resolves.toEqual(fresh.reply)
    expect(workers[0].ready('admit', ticket)).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('distinguishes a proven competing spend from a partial conflict and never reports our payout', async () => {
    const { inputs, builder, indexer, built, finish, reply } = fixture()
    const other = spend([built.checkpoints[1].id], 500n)
    inputs[1].arkTxId = other.id
    const conflict = jest.fn()
    const result = sendKeeperSpend(builder, indexer).catch(conflict)
    await jest.advanceTimersByTimeAsync(2000)
    expect(conflict).not.toHaveBeenCalled()
    indexer.getVirtualTxs.mockImplementation(async ids => ({
      txs: [base64.encode((ids[0] === other.id ? other : built.checkpoints[1]).toPSBT())],
    }))
    await jest.advanceTimersByTimeAsync(4000)
    await result
    expect(conflict).toHaveBeenCalledWith(expect.any(PoolSpendConflict))
    finish(reply)
    expect(builder.send).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })
})
