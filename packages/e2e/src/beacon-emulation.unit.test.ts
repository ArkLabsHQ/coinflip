import { EmulatorPacket, Extension, PrevArkTxField, setArkPsbtField, Transaction } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { compareEmulationContext } from 'arkade-coinflip/dist/beacon-emulation.js'

const internalKey = hex.decode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
const script = hex.decode('5120' + hex.encode(internalKey))

function fixture(changes: {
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
    txid: '99'.repeat(32), index: 0,
    witnessUtxo: { script, amount: changes.amount ?? 1000n },
    tapLeafScript: [[{ version: changes.control ?? 192, internalKey, merklePath: [] }, Uint8Array.of(changes.leaf ?? 81, 192)]],
  })
  tx.addOutput({ script, amount: 1000n })
  if (changes.emulator !== false) {
    tx.addOutput(Extension.create([EmulatorPacket.create([{
      vin: 0, script: Uint8Array.of(81), witness: Uint8Array.of(changes.proof ?? 1),
    }])]).txOut())
  }
  if (changes.prev !== 'absent') {
    setArkPsbtField(tx, 0, PrevArkTxField, changes.prev === 'invalid' ? Uint8Array.of(0) : prev.toBytes())
  }
  return tx
}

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
