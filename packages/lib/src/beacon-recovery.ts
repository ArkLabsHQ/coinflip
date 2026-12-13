import { ArkError, Transaction, type arkade } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import { KeeperSpendMonitor } from './beacon-submit'
import { compareEmulationContext } from './beacon-emulation'

export interface RejectedSettlement {
  candidateTxid: string
  operatorEvidence: 'matched' | 'mismatch' | 'unavailable'
  emulationContext?: ReturnType<typeof compareEmulationContext>
  attemptWindow?: { startMs: number; endMs: number }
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
      const returned = Transaction.fromPSBT(base64.decode(response))
      if (returned.id !== candidateTxid) return { candidateTxid, operatorEvidence: 'mismatch' }
      return { candidateTxid, operatorEvidence: 'matched', emulationContext: compareEmulationContext(arkTx, returned) }
    } catch { /* Missing or malformed operator evidence cannot establish a match. */ }
  }
  return { candidateTxid, operatorEvidence: 'unavailable' }
}

type RetryKind = 'admit' | 'refund'

// A keeper owns one queue per vault. Expiration never depends on this in-memory scheduling hint.
export class BeaconOrderRetries {
  readonly spends = new KeeperSpendMonitor()
  private readonly deferred = new Map<string, number>()
  private revision = 0
  private readonly inFlight = new Set<string>()
  private readonly completed = new Map<string, number>()
  private refunds = 0

  constructor(private readonly options: { waitForRefundMs?: number; onLateError?: (error: unknown) => void } = {}) {}

  get deferrals() { return this.revision }

  ready(kind: RetryKind, txid: string): boolean {
    if (this.inFlight.has(txid) || (kind === 'refund' && this.refunds >= 4)) return false
    const completed = this.completed.get(txid)
    if (completed !== undefined) {
      if (Date.now() < completed) return false
      this.completed.delete(txid)
    }
    const key = kind + ':' + txid
    const until = this.deferred.get(key)
    if (until === undefined) return true
    if (until > Date.now()) return false
    this.deferred.delete(key)
    return true
  }

  private async submit<T>(kind: RetryKind, ids: string[], send: () => Promise<T>): Promise<T> {
    for (const id of ids) this.inFlight.add(id)
    if (kind === 'refund') this.refunds++
    try {
      const result = await send()
      // A scan started before finalization can still contain the old unspent output.
      for (const id of ids) {
        if (this.completed.size >= 1024) this.completed.delete(this.completed.keys().next().value!)
        this.completed.set(id, Date.now() + 15000)
      }
      return result
    } finally {
      if (kind === 'refund') this.refunds--
      for (const id of ids) this.inFlight.delete(id)
    }
  }

  async admit<T>(ids: string[], send: () => Promise<T>): Promise<T | undefined> {
    if (ids.some(id => !this.ready('admit', id))) return
    return this.submit('admit', ids, send)
  }

  async refund<T>(txid: string, send: () => Promise<T>): Promise<T | undefined> {
    if (!this.ready('refund', txid)) return
    let detached = false
    const pending = this.submit('refund', [txid], send).catch(error => {
      this.failedRefund(txid)
      if (!detached) throw error
      this.options.onLateError?.(error)
      return undefined
    })
    const wait = this.options.waitForRefundMs
    if (!wait) return pending
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([pending, new Promise<undefined>(resolve => {
        timer = setTimeout(() => { detached = true; resolve(undefined) }, wait)
      })])
    } finally { clearTimeout(timer) }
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
