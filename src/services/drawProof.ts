import type { QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'
import { QUICKNET } from '@arkade-os/spellbook/quicknet-clock'
import { EVMNET } from '@arkade-os/spellbook/evmnet-clock'
import type { DrandChain } from './drandChain'

// Copy only bounded public fields across the worker boundary. The worker must still verify the signature.
export function drawProofFor(round: number, value: unknown, drand?: DrandChain): QuicknetProofRecord | undefined {
  if (!value || typeof value !== 'object') return
  const { version, chainHash, round: recorded, signature } = value as Partial<QuicknetProofRecord>
  const chain = drand === 'evmnet' ? EVMNET : QUICKNET
  const hexLength = drand === 'evmnet' ? 128 : 96
  if (version === 1 && chainHash === chain.chainHash && recorded === round &&
    typeof signature === 'string' && signature.length === hexLength && /^[a-f0-9]+$/i.test(signature)) {
    return { version, chainHash, round, signature }
  }
}
