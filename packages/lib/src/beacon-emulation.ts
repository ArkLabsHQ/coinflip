import { Extension, getArkPsbtFields, PrevArkTxField, Transaction } from '@arkade-os/sdk'
import { hex } from '@scure/base'

function context(tx: Transaction) {
  const entries = Extension.fromTx(tx).getEmulatorPacket()?.entries
  const entry = entries?.[0]
  if (entries?.length !== 1 || entry?.vin !== 0 || !entry.script.length || !entry.witness?.length) return
  const input = tx.getInput(0)
  const [leaf] = input.tapLeafScript ?? []
  const prev = getArkPsbtFields(tx, 0, PrevArkTxField)
  if (!leaf || leaf[1].length < 2 || !input.witnessUtxo?.script.length || prev.length !== 1) return
  const [control, scriptWithVersion] = leaf
  return {
    leaf: hex.encode(scriptWithVersion),
    control: [control.version, hex.encode(control.internalKey), ...control.merklePath.map(node => hex.encode(node))].join(':'),
    prevTxid: Transaction.fromRaw(prev[0]).id,
    script: hex.encode(input.witnessUtxo.script),
    amount: input.witnessUtxo.amount,
  }
}

export function compareEmulationContext(expected: Transaction, returned: Transaction): 'matched' | 'mismatch' | 'unavailable' {
  try {
    if (expected.id !== returned.id) return 'mismatch'
    if (expected.inputsLength !== 1 || returned.inputsLength !== 1) return 'unavailable'
    const a = context(expected), b = context(returned)
    if (!a || !b) return 'unavailable'
    return a.leaf === b.leaf && a.control === b.control && a.prevTxid === b.prevTxid &&
      a.script === b.script && a.amount === b.amount ? 'matched' : 'mismatch'
  } catch { return 'unavailable' }
}
