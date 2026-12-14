import { Transaction, type IndexerProvider, type VirtualCoin } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import Database from 'better-sqlite3'
import { KeeperFinalizer } from 'arkade-coinflip-server/dist/beacon/finalizer.js'
import { finalizations } from './test-helpers/keeper-store'

const script = hex.decode('5120' + '99'.repeat(32))
function spend(txid: string) {
  const tx = new Transaction({ version: 3 })
  tx.addInput({ txid, index: 0, witnessUtxo: { script, amount: 500n } })
  tx.addOutput({ script, amount: 500n })
  return tx
}

function row(sequence: number) {
  const source = sequence.toString(16).padStart(64, '0')
  const cp = spend(source), ark = spend(cp.id)
  const coin = { vout: 0, script: hex.encode(script), value: 500 }
  return {
    intent: { txid: ark.id, arkTx: base64.encode(ark.toPSBT()), checkpoints: [base64.encode(cp.toPSBT())] },
    input: { ...coin, txid: source, isSpent: true, spentBy: cp.id, arkTxId: ark.id } as VirtualCoin,
    output: { ...coin, txid: ark.id } as VirtualCoin,
  }
}

function fixture() {
  const db = new Database(':memory:')
  const store = finalizations(db)
  const coins = new Map<string, VirtualCoin>()
  const operator = { getInfo: jest.fn(), submitTx: jest.fn(), finalizeTx: jest.fn() }
  const index = {
    getVtxos: jest.fn(async (options?: Parameters<IndexerProvider['getVtxos']>[0]) => {
      const coin = coins.get(options!.outpoints![0].txid)
      return { vtxos: coin ? [coin] : [] }
    }),
    getVirtualTxs: jest.fn(),
  }
  return { db, store, coins, operator, index }
}

it('reports only acknowledged publishes and isolates each operator call from the time between them', async () => {
  const { db, store, operator, index } = fixture()
  const keeper = new KeeperFinalizer(operator, index, store)
  const report = jest.fn(() => { throw new Error('timings unavailable') })
  const provider = keeper.providerFor('keeper', report)
  jest.useFakeTimers()
  try {
    const first = row(1).intent
    const second = row(2).intent
    operator.submitTx.mockImplementation(async (psbt: string, checkpoints: string[]) => {
      jest.advanceTimersByTime(73)
      return { arkTxid: Transaction.fromPSBT(base64.decode(psbt)).id, signedCheckpointTxs: checkpoints }
    })
    operator.finalizeTx.mockRejectedValueOnce(new Error('finalize failed')).mockImplementation(async () => {
      jest.advanceTimersByTime(113)
    })
    await provider.submitTx(first.arkTx, first.checkpoints)
    expect(report).not.toHaveBeenCalled()
    await expect(provider.finalizeTx(first.txid, first.checkpoints)).rejects.toThrow('finalize failed')
    expect(report).not.toHaveBeenCalled()

    await provider.submitTx(second.arkTx, second.checkpoints)
    jest.advanceTimersByTime(41)
    expect(report).not.toHaveBeenCalled()
    await expect(provider.finalizeTx(second.txid, second.checkpoints)).resolves.toBeUndefined()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith({
      txid: second.txid, submitMs: 73, betweenMs: 41, finalizeMs: 113, totalMs: 227,
    })

    // The operator's check uses its own provider and never reports a game timing.
    const check = row(3).intent
    await keeper.provider.submitTx(check.arkTx, check.checkpoints)
    await keeper.provider.finalizeTx(check.txid, check.checkpoints)
    expect(report).toHaveBeenCalledTimes(1)
  } finally { jest.useRealTimers(); db.close() }
})

it('revisits a temporarily missing accepted input while new rows fill every scan', async () => {
  const { db, store, coins, operator, index } = fixture()
  try {
    const keeper = new KeeperFinalizer(operator, index, store)
    const target = row(1)
    await store.prepare(target.intent)
    let next = 2
    for (let scan = 0; scan < 6; scan++) {
      for (let i = 0; i < 8; i++) await store.prepare(row(next++).intent)
      await keeper.recover()
      if (scan === 0) {
        expect((await store.page(0, 1))[0].intent.txid).toBe(target.intent.txid)
        coins.set(target.input.txid, target.input)
        coins.set(target.output.txid, target.output)
      }
    }
    expect((await store.page(0, 1))[0].intent.txid).not.toBe(target.intent.txid)
    expect(index.getVtxos.mock.calls.length).toBeLessThanOrEqual(6 * 4 + 1)
    expect(operator.submitTx).not.toHaveBeenCalled()
    expect(operator.finalizeTx).not.toHaveBeenCalled()
  } finally { db.close() }
})

it.each(['keeper', 'wager', 'liquidity'] as const)('keeps scanning both other queues when %s reads never finish', async stalled => {
  const { db, store, coins, operator, index } = fixture()
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const keeper = new KeeperFinalizer(operator, index, store)
  const blocked = new Set<string>()
  const read = index.getVtxos.getMockImplementation()!
  index.getVtxos.mockImplementation(async options => {
    if (blocked.has(options!.outpoints![0].txid)) await wait
    return read(options)
  })
  const scopes = ['keeper', 'wager', 'liquidity'] as const
  const limit = stalled === 'keeper' ? 4 : 2
  try {
    for (let i = 1; i <= limit + 1; i++) {
      const current = row(i)
      blocked.add(current.input.txid)
      await store.scoped(stalled).prepare(current.intent)
    }
    const first = keeper.recover()
    await new Promise(resolve => setImmediate(resolve))
    expect(index.getVtxos).toHaveBeenCalledTimes(limit)
    const healthy = scopes.filter(scope => scope !== stalled)
    for (let i = 0; i < healthy.length; i++) {
      const current = row(10 + i)
      coins.set(current.input.txid, current.input)
      coins.set(current.output.txid, current.output)
      await store.scoped(healthy[i]).prepare(current.intent)
    }
    await keeper.recover()
    for (const scope of healthy) expect(await store.scoped(scope).page(0, 1)).toHaveLength(0)
    expect(index.getVtxos).toHaveBeenCalledTimes(limit + 4)
    release()
    await first
    await keeper.recover()
    expect(index.getVtxos.mock.calls.at(-1)?.[0]?.outpoints?.[0].txid).toBe(row(limit + 1).input.txid)
    expect(operator.submitTx).not.toHaveBeenCalled()
    expect(operator.finalizeTx).not.toHaveBeenCalled()
  } finally { release(); await keeper.drain(); db.close() }
})

it('preserves the original journal owner across a manual refund and a later scheduled retry', async () => {
  const { db, store, operator, index } = fixture()
  const keeper = new KeeperFinalizer(operator, index, store)
  try {
    const { intent } = row(1)
    await store.prepare(intent)
    operator.submitTx.mockRejectedValueOnce(new Error('no reply'))
    const retry = () => keeper.providerFor('wager').submitTx(intent.arkTx, intent.checkpoints)
    await expect(retry()).rejects.toThrow('no reply')
    expect(await store.scoped('wager').page(0, 2)).toHaveLength(0)
    expect((await store.page(0, 2))[0].intent).toEqual(intent)
    await store.accept(intent, intent.checkpoints)
    await expect(retry()).rejects.toThrow('already accepted')
    expect(operator.submitTx).toHaveBeenCalledTimes(1)
  } finally { db.close() }
})
