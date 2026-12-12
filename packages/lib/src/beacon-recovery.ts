import { ArkError, Transaction, type arkade } from '@arkade-os/sdk'
import { base64 } from '@scure/base'

export interface RejectedSettlement {
  candidateTxid: string
  operatorEvidence: 'matched' | 'mismatch' | 'unavailable'
}

function invalidPSBT(error: unknown): error is Error {
  return error instanceof Error && (error.name === 'INVALID_ARK_PSBT' || /\bINVALID_ARK_PSBT\b/.test(error.message))
}

export function unsupportedQuicknet(error: unknown) {
  return invalidPSBT(error) && /opcode=OP_CHECKSIGFROMSTACK\b.*unsupported pubkey scheme/i.test(error.message)
}

export async function rejectedSettlement(builder: Pick<arkade.ArkadeTransactionBuilder, 'build'>, error: unknown): Promise<RejectedSettlement | undefined> {
  if (!unsupportedQuicknet(error)) return
  const { arkTx } = await builder.build()
  const candidateTxid = arkTx.id
  const response = error instanceof ArkError && error.name === 'INVALID_ARK_PSBT' ? error.metadata?.tx : undefined
  if (typeof response === 'string' && response.length > 0 && response.length <= 262144) {
    try {
      const operatorTxid = Transaction.fromPSBT(base64.decode(response)).id
      return { candidateTxid, operatorEvidence: operatorTxid === candidateTxid ? 'matched' : 'mismatch' }
    } catch { /* Missing or malformed operator evidence cannot establish a match. */ }
  }
  return { candidateTxid, operatorEvidence: 'unavailable' }
}

type RetryKind = 'admit' | 'refund'

// A keeper owns one queue per vault. Expiration never depends on this in-memory scheduling hint.
export class BeaconOrderRetries {
  private readonly deferred = new Map<string, number>()
  private revision = 0

  get deferrals() { return this.revision }

  ready(kind: RetryKind, txid: string): boolean {
    const key = kind + ':' + txid
    const until = this.deferred.get(key)
    if (until === undefined) return true
    if (until > Date.now()) return false
    this.deferred.delete(key)
    return true
  }

  private defer(kind: RetryKind, txid: string) {
    const key = kind + ':' + txid
    this.deferred.delete(key)
    if (this.deferred.size >= 1024) this.deferred.delete(this.deferred.keys().next().value!)
    this.revision++
    this.deferred.set(key, Date.now() + (kind === 'refund' ? 15000 : 6000))
  }

  failedRefund(txid: string) {
    this.defer('refund', txid)
  }

  failedAdmission(error: unknown, orders: readonly { coin: { txid: string } }[]): boolean {
    if (!invalidPSBT(error) || unsupportedQuicknet(error)) return false
    const failure = /\binput (\d+): failed to execute arkade script\b/i.exec(error.message)
    const input = Number(failure?.[1])
    // Input zero is the vault. Only an explicit pre-signing error for a selected ticket identifies it.
    if (!Number.isSafeInteger(input) || input < 1 || input > orders.length) return false
    this.defer('admit', orders[input - 1].coin.txid)
    return true
  }
}
