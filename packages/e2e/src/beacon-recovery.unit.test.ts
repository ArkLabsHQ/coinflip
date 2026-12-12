import { ArkError, Transaction } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { BeaconOrderRetries, rejectedSettlement, unsupportedQuicknet } from 'arkade-coinflip/dist/beacon-recovery.js'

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
  expect(await rejectedSettlement(builder, metadata(first))).toEqual({ candidateTxid, operatorEvidence: 'matched' })
  expect(await rejectedSettlement(builder, metadata(other))).toEqual({ candidateTxid, operatorEvidence: 'mismatch' })
  for (const error of [metadata('bad'), metadata('x'.repeat(262145)), new Error('INVALID_ARK_PSBT (1): ' + rejection)]) {
    expect(await rejectedSettlement(builder, error)).toEqual({ candidateTxid, operatorEvidence: 'unavailable' })
  }
  expect(unsupportedQuicknet(new Error(rejection))).toBe(false)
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

it('does not attribute vault, scheme, unknown input or transport errors to a player', () => {
  const retries = new BeaconOrderRetries()
  const prefix = 'INVALID_ARK_PSBT (1): '
  for (const error of [
    new Error(prefix + rejection), new Error(prefix + rejection.replace('input 0', 'input 1')),
    new Error(prefix + 'input 0: failed to execute arkade script'),
    new Error(prefix + 'input 4: failed to execute arkade script'),
    new Error('input 1: failed to execute arkade script'), new Error('timeout after submit'),
  ]) expect(retries.failedAdmission(error, orders)).toBe(false)
  expect(orders.every(({ coin }) => retries.ready('admit', coin.txid))).toBe(true)
})
