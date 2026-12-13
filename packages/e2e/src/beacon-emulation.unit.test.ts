import { p2tr } from '@scure/btc-signer'
import { ArkError, EmulatorPacket, Extension, PrevArkTxField, setArkPsbtField, Transaction } from '@arkade-os/sdk'
import { observeKeeperSubmissions, rejectedSettlement } from 'arkade-coinflip/dist/beacon-recovery.js'
import { QUICKNET } from '@arkade-os/spellbook/quicknet'
import { base64, hex } from '@scure/base'
import { compareEmulationContext } from 'arkade-coinflip/dist/beacon-emulation.js'

const internalKey = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
const script = hex.decode('5120' + hex.encode(internalKey))

function fixture(changes: {
  fundingScript?: Uint8Array
  checkpoint?: string
  check?: Uint8Array
  proof?: number
  leaf?: number
  control?: number
  amount?: bigint
  prev?: 'absent' | 'different' | 'invalid'
  emulator?: boolean
} = {}) {
  const prev = new Transaction({ version: 3 })
  prev.addInput({ txid: '98'.repeat(32), index: 0 })
  prev.addOutput({ script, amount: changes.prev === 'different' ? 1001n : 1000n })
  const tx = new Transaction({ version: 3, disableScriptCheck: true, allowUnknown: true })
  tx.addInput({
    txid: changes.checkpoint ?? '99'.repeat(32), index: 0,
    witnessUtxo: { script: changes.fundingScript ?? script, amount: changes.amount ?? 1000n },
    tapLeafScript: [[{ version: changes.control ?? 192, internalKey, merklePath: [] }, Uint8Array.of(changes.leaf ?? 81, 192)]],
  })
  tx.addOutput({ script, amount: 1000n })
  if (changes.emulator !== false) {
    tx.addOutput(Extension.create([EmulatorPacket.create([{
      vin: 0, script: changes.check ?? Uint8Array.of(81), witness: Uint8Array.of(changes.proof ?? 1),
    }])]).txOut())
  }
  if (changes.prev !== 'absent') {
    setArkPsbtField(tx, 0, PrevArkTxField, changes.prev === 'invalid' ? Uint8Array.of(0) : prev.toBytes())
  }
  return tx
}

it('binds PSBT digests to one failed call and excludes mismatched or ambiguous evidence', async () => {
  const checkpoint = new Transaction({ version: 3 })
  checkpoint.addInput({ txid: '98'.repeat(32), index: 0 })
  const fundingScript = p2tr(internalKey, { script: Uint8Array.of(81) }, undefined, true).script
  checkpoint.addOutput({ script: fundingScript, amount: 1000n })
  const check = hex.decode('4c6113' + QUICKNET.publicKey + '7858d7d9a858797b7b7ccc')
  const arkTx = fixture({ checkpoint: checkpoint.id, fundingScript, check })
  const tx = base64.encode(arkTx.toPSBT()), cp = base64.encode(checkpoint.toPSBT())
  const builder = { build: async () => ({ arkTx, checkpoints: [checkpoint] }) }
  const reason = 'input 0: failed to execute arkade script: script=1 opcode=OP_CHECKSIGFROMSTACK position=' +
    (check.length - 1) + ': unsupported pubkey scheme'
  const reject = () => new ArkError(1, reason, 'INVALID_ARK_PSBT', { tx })
  const submitTx = jest.fn(), finalizeTx = jest.fn()
  let rayId = 'ab0123456789cdef'
  const provider = observeKeeperSubmissions({ getInfo: jest.fn(), submitTx, finalizeTx }, (send, capture) => {
    capture(rayId)
    return send()
  })
  const attempt = async (error: ArkError, checkpoints: string[], sent = tx) => {
    submitTx.mockRejectedValueOnce(error)
    await expect(provider.submitTx(sent, checkpoints)).rejects.toBe(error)
    return rejectedSettlement(builder, error)
  }
  const first = reject()
  const recorded = await attempt(first, [cp])
  expect(recorded?.submission?.operatorEcho).toBe('identical')
  expect(recorded?.submission?.rayId).toBe(rayId)
  rayId = 'tainted'
  expect((await attempt(reject(), [cp]))?.submission?.rayId).toBeUndefined()
  expect(JSON.stringify(recorded)).not.toContain(cp)
  expect(JSON.stringify(recorded)).not.toContain(tx)
  expect((await attempt(first, [cp]))?.submission).toBeUndefined()
  for (const invalid of [[], [tx], [cp, cp], ['malformed']]) {
    expect((await attempt(reject(), invalid))?.submission).toBeUndefined()
  }
  expect((await attempt(reject(), [cp], 'bad'))?.submission).toBeUndefined()
  expect(submitTx).toHaveBeenCalledTimes(8)
  expect(finalizeTx).not.toHaveBeenCalled()
})

it('matches a complete emulation context after PSBT serialization', () => {
  const expected = fixture()
  const returned = Transaction.fromPSBT(expected.toPSBT(), { disableScriptCheck: true, allowUnknown: true })
  expect(compareEmulationContext(expected, returned)).toBe('matched')
})

it('detects changed VM witness and conflicting PSBT context', () => {
  const expected = fixture()
  expect(compareEmulationContext(expected, fixture({ proof: 2 }))).toBe('mismatch')
  for (const returned of [
    fixture({ leaf: 82 }), fixture({ control: 193 }),
    fixture({ amount: 1001n }), fixture({ prev: 'different' }),
  ]) {
    expect(returned.id).toBe(expected.id)
    expect(compareEmulationContext(expected, returned)).toBe('mismatch')
  }
})

it('reports unavailable when matching transactions lack usable emulation context', () => {
  const expected = fixture()
  expect(compareEmulationContext(expected, fixture({ prev: 'absent' }))).toBe('unavailable')
  expect(compareEmulationContext(expected, fixture({ prev: 'invalid' }))).toBe('unavailable')
  expect(compareEmulationContext(fixture({ emulator: false }), fixture({ emulator: false }))).toBe('unavailable')
})
