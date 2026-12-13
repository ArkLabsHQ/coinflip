import { ArkError, Transaction } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { QUICKNET } from '@arkade-os/spellbook/quicknet'
import { BeaconOrderRetries, matchesRejectedAdmission, quicknetCheckAt, rejectedAdmission, rejectedSettlement, unsupportedQuicknet } from 'arkade-coinflip/dist/beacon-recovery.js'

const rejection = 'input 0: failed to execute arkade script: script=1 opcode=OP_CHECKSIGFROMSTACK position=425: unsupported pubkey scheme'
const orders = [1, 2, 3].map(n => ({ coin: { txid: String(n).padStart(64, '0') } }))

function transaction(amount = 500n) {
  const script = hex.decode('5120' + '99'.repeat(32))
  const tx = new Transaction({ version: 3 })
  tx.addInput({ txid: orders[0].coin.txid, index: 0, witnessUtxo: { script, amount: 1000n } })
  tx.addOutput({ script, amount })
  return tx
}

it('matches only the actual rejected candidate and never forwards operator bytes', async () => {
  const arkTx = transaction()
  const builder = { build: jest.fn(async () => ({ arkTx, checkpoints: [] })) }
  const metadata = (tx: string) => new ArkError(1, rejection, 'INVALID_ARK_PSBT', { tx })
  const first = base64.encode(arkTx.toPSBT()), other = base64.encode(transaction(501n).toPSBT())
  const candidateTxid = arkTx.id
  expect(await rejectedSettlement(builder, new Error('ordinary failure'))).toBeUndefined()
  expect(builder.build).not.toHaveBeenCalled()
  expect(await matchesRejectedAdmission(builder, metadata(first))).toBe(true)
  expect(await matchesRejectedAdmission(builder, metadata(other))).toBe(false)
  expect(await matchesRejectedAdmission(builder, metadata('not a transaction'))).toBe(false)
  expect(await rejectedSettlement(builder, metadata(first))).toEqual({ candidateTxid, operatorEvidence: 'matched', emulationContext: 'unavailable' })
  expect(await rejectedSettlement(builder, metadata(other))).toEqual({ candidateTxid, operatorEvidence: 'mismatch' })
  for (const error of [metadata('bad'), metadata('x'.repeat(262145)), new Error('INVALID_ARK_PSBT (1): ' + rejection)]) {
    expect(await rejectedSettlement(builder, error)).toEqual({ candidateTxid, operatorEvidence: 'unavailable' })
  }
  expect(unsupportedQuicknet(new Error(rejection))).toBe(false)
})

it('binds the error to the exact Quicknet key, function, opcode and byte position', () => {
  const script = hex.decode('ab4c6113' + QUICKNET.publicKey + '7b58d7d9a87b7b7b7ccc')
  const pos = script.length - 1
  const cause = (message: string) => new ArkError(1, message, 'INVALID_ARK_PSBT')
  const detail = rejection.replace('425', String(pos))
  expect(rejectedAdmission(cause(detail), script)).toBe(true)
  expect(quicknetCheckAt(script, pos, 'settle')).toBe(false)
  for (const invalid of [rejection, detail.replace('script=1', 'script=0'), detail.replace('input 0', 'input 2'),
    detail.replace('position=' + pos, 'position=' + (pos - 1)), detail + ' ' + detail]) {
    expect(rejectedAdmission(cause(invalid), script)).toBe(false)
  }
  for (const offset of [2, 3, 10, pos]) {
    const changed = script.slice()
    changed[offset] ^= 1
    expect(rejectedAdmission(cause(detail), changed)).toBe(false)
  }
})

it('only defers the rejected input in the affected operation and keeper', () => {
  const retries = new BeaconOrderRetries(), other = new BeaconOrderRetries()
  const [a, b, c] = orders.map(order => order.coin.txid)
  const now = jest.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    expect(retries.failedAdmission(new ArkError(1, 'input 2: failed to execute arkade script: bad order', 'INVALID_ARK_PSBT'), orders)).toBe(true)
    retries.failedRefund(a)
    expect([a, b, c].map(id => retries.ready('admit', id))).toEqual([true, false, true])
    expect([a, b, c].map(id => retries.ready('refund', id))).toEqual([false, true, true])
    expect(other.ready('admit', b)).toBe(true)
    expect(other.ready('refund', a)).toBe(true)
    now.mockReturnValue(7000)
    expect(retries.ready('admit', b)).toBe(true)
    expect(retries.ready('refund', a)).toBe(false)
    now.mockReturnValue(16000)
    expect(retries.ready('refund', a)).toBe(true)
  } finally { now.mockRestore() }
})

it('keeps unresolved admission inputs unavailable to both operations and leaves other players independent', async () => {
  const retries = new BeaconOrderRetries()
  const [a, b, c] = orders.map(item => item.coin.txid)
  let complete!: (result: string) => void
  const send = jest.fn(() => new Promise<string>(resolve => { complete = resolve }))
  const attempt = retries.admit([a, b], send)
  expect(retries.ready('refund', a)).toBe(false)
  expect(retries.ready('admit', b)).toBe(false)
  expect(await retries.refund(a, send)).toBeUndefined()
  expect(await retries.admit([b, c], send)).toBeUndefined()
  expect(send).toHaveBeenCalledTimes(1)
  expect(await retries.refund(c, async () => 'paid')).toBe('paid')
  complete('admitted')
  expect(await attempt).toBe('admitted')
  expect(retries.ready('refund', a)).toBe(false)
})

it('ends only the wait for a stalled refund, protects its input and handles a late failure once', async () => {
  jest.useFakeTimers()
  try {
    const onLateError = jest.fn()
    const retries = new BeaconOrderRetries({ waitForRefundMs: 200, onLateError })
    const [a, b] = orders.map(item => item.coin.txid)
    let fail!: (error: Error) => void
    const send = jest.fn(() => new Promise<void>((_, reject) => { fail = reject }))
    const attempt = retries.refund(a, send)
    await jest.advanceTimersByTimeAsync(200)
    expect(await attempt).toBeUndefined()
    await jest.advanceTimersByTimeAsync(60000)
    expect(await retries.refund(a, send)).toBeUndefined()
    expect(await retries.admit([a], send)).toBeUndefined()
    expect(await retries.refund(b, async () => 'paid')).toBe('paid')
    expect(send).toHaveBeenCalledTimes(1)
    const error = new Error('delayed failure')
    fail(error)
    await jest.advanceTimersByTimeAsync(0)
    expect(onLateError).toHaveBeenCalledWith(error)
    expect(onLateError).toHaveBeenCalledTimes(1)
    expect(retries.ready('refund', a)).toBe(false)
    await jest.advanceTimersByTimeAsync(15000)
    expect(await retries.refund(a, async () => 'retried')).toBe('retried')
    expect(jest.getTimerCount()).toBe(0)
  } finally { jest.useRealTimers() }
})

it('bounds concurrent slow refunds while admission can spend unrelated inputs', async () => {
  jest.useFakeTimers()
  try {
    const retries = new BeaconOrderRetries({ waitForRefundMs: 10 })
    const release: (() => void)[] = []
    const blocked = jest.fn(() => new Promise<void>(resolve => release.push(resolve)))
    const held = [1, 2, 3, 4].map(n => retries.refund(String(n), blocked))
    await jest.advanceTimersByTimeAsync(10)
    await Promise.all(held)
    expect(await retries.refund('5', blocked)).toBeUndefined()
    expect(blocked).toHaveBeenCalledTimes(4)
    expect(await retries.admit(['6'], async () => 'ok')).toBe('ok')
    release.forEach(done => done())
    await jest.advanceTimersByTimeAsync(0)
    expect(retries.ready('refund', '1')).toBe(false)
    expect(retries.ready('refund', '5')).toBe(true)
  } finally { jest.useRealTimers() }
})

it.each(['wager', 'liquidity'] as const)('reserves room for unrelated refunds with two detached %s sends', async held => {
  jest.useFakeTimers()
  try {
    const other = held === 'wager' ? 'liquidity' : 'wager'
    const retries = new BeaconOrderRetries({ waitForRefundMs: 10 })
    const release: (() => void)[] = []
    const blocked = jest.fn(() => new Promise<void>(resolve => release.push(resolve)))
    const waiting = [retries.refund('a', blocked, held), retries.refund('b', blocked, held)]
    await jest.advanceTimersByTimeAsync(60_000)
    expect(await Promise.all(waiting)).toEqual([undefined, undefined])
    expect(retries.refundAvailable(held)).toBe(false)
    expect(retries.refundAvailable(other)).toBe(true)
    expect(await retries.refund('c', blocked, held)).toBeUndefined()
    expect(await retries.refund('a', blocked, other)).toBeUndefined()
    expect(await retries.admit(['b'], blocked)).toBeUndefined()
    expect(await retries.refund('d', async () => 'paid', other)).toBe('paid')
    expect(await retries.refund('d', blocked, held)).toBeUndefined()
    const siblings = [retries.refund('e', blocked, other), retries.refund('f', blocked, other)]
    expect(retries.refundAvailable()).toBe(false)
    expect(await retries.admit(['g'], async () => 'ok')).toBe('ok')
    expect(blocked).toHaveBeenCalledTimes(4)
    release.forEach(done => done())
    await Promise.all(siblings)
    await jest.advanceTimersByTimeAsync(0)
    expect(retries.refundAvailable(held)).toBe(true)
    expect(retries.ready('admit', 'a')).toBe(false)
    await retries.spends.drain()
    expect(await retries.refund('h', blocked, other)).toBeUndefined()
    expect(blocked).toHaveBeenCalledTimes(4)
  } finally { jest.useRealTimers() }
})

it('isolates a ticket input error even if the message also names the proof opcode', () => {
  const retries = new BeaconOrderRetries()
  const failure = (n: number) => new ArkError(1, rejection.replace('input 0', 'input ' + n), 'INVALID_ARK_PSBT')
  expect(unsupportedQuicknet(failure(0))).toBe(true)
  expect(unsupportedQuicknet(failure(2))).toBe(false)
  expect(retries.failedAdmission(failure(2), orders)).toBe(true)
  expect(orders.map(o => retries.ready('admit', o.coin.txid))).toEqual([true, false, true])
  expect(orders.every(o => retries.ready('refund', o.coin.txid))).toBe(true)
})

it('does not attribute vault, ambiguous, unknown input or transport errors to a player', () => {
  const retries = new BeaconOrderRetries()
  const prefix = 'INVALID_ARK_PSBT (1): '
  for (const error of [
    new Error(prefix + rejection), new Error(prefix + 'input 1: failed to execute arkade script: ' + rejection),
    new Error(prefix + 'input 0: failed to execute arkade script'),
    new Error(prefix + 'input 4: failed to execute arkade script'),
    new Error('input 1: failed to execute arkade script'), new Error('timeout after submit'),
  ]) expect(retries.failedAdmission(error, orders)).toBe(false)
  expect(orders.every(({ coin }) => retries.ready('admit', coin.txid))).toBe(true)
})
