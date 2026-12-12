import type { QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'
import { QUICKNET } from '@arkade-os/spellbook/quicknet-clock'

// Copy only bounded public fields across the worker boundary. The worker must still verify the signature.
export function drawProofFor(round: number, value: unknown): QuicknetProofRecord | undefined {
  if (!value || typeof value !== 'object') return
  const { version, chainHash, round: recorded, signature } = value as Partial<QuicknetProofRecord>
  if (version === 1 && chainHash === QUICKNET.chainHash && recorded === round &&
    typeof signature === 'string' && signature.length === 96 && /^[a-f0-9]+$/i.test(signature)) {
    return { version, chainHash, round, signature }
  }
}
