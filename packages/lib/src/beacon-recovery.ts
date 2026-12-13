import { ArkError, Extension, Transaction, type Wallet, type arkade } from '@arkade-os/sdk'
import { sha256 } from '@scure/btc-signer/utils.js'
import { base64, hex } from '@scure/base'
import { QUICKNET } from '@arkade-os/spellbook/quicknet'
import { KeeperSpendMonitor } from './beacon-submit'
import { compareEmulationContext } from './beacon-emulation'

export interface SubmissionDigests {
  arkPsbtSha256: string
  checkpointPsbtSha256: string
  operatorEcho: 'identical' | 'different'
  rayId?: string
}

type KeeperProvider = Pick<Wallet['arkProvider'], 'getInfo' | 'submitTx' | 'finalizeTx'>
type Observed = { candidateTxid: string; digests: SubmissionDigests }
const observed = new WeakMap<ArkError, Observed | null>()

function recordSubmission(error: unknown, tx: string, checkpoint?: string, rayId?: string) {
  if (!(error instanceof ArkError) || error.name !== 'INVALID_ARK_PSBT' || !unsupportedQuicknet(error)) return
  // The rejection object must identify one request, even with concurrent keepers.
  const ambiguous = observed.has(error)
  observed.set(error, null)
  const reply = error.metadata?.tx
  if (ambiguous || !checkpoint || typeof reply !== 'string' || !reply.length ||
      tx.length > 262144 || checkpoint.length > 262144 || reply.length > 262144) return
  const bytes = base64.decode(tx), previous = base64.decode(checkpoint)
  const ark = Transaction.fromPSBT(bytes), source = Transaction.fromPSBT(previous)
  if (ark.inputsLength !== 1 || source.inputsLength !== 1) return
  const input = ark.getInput(0)
  if (input.index !== 0 || !input.txid || hex.encode(input.txid) !== source.id) return
  const arkPsbtSha256 = hex.encode(sha256(bytes))
  observed.set(error, { candidateTxid: ark.id, digests: {
    arkPsbtSha256, checkpointPsbtSha256: hex.encode(sha256(previous)),
    ...(rayId?.length === 16 && /^[0-9a-f]{16}$/.test(rayId) ? { rayId } : {}),
    operatorEcho: hex.encode(sha256(base64.decode(reply))) === arkPsbtSha256 ? 'identical' : 'different',
  } })
}

/** Observe exactly what the SDK hands the keeper's provider. It can add witness
 * fields after build(). No interception of wallet requests or second submission. */
export function observeKeeperSubmissions(
  provider: KeeperProvider,
  trace?: (send: () => ReturnType<KeeperProvider['submitTx']>, capture: (id: string) => void) => ReturnType<KeeperProvider['submitTx']>,
): KeeperProvider {
  return {
    getInfo: (...args) => provider.getInfo(...args),
    finalizeTx: (...args) => provider.finalizeTx(...args),
    async submitTx(tx, checkpoints) {
      const checkpoint = checkpoints.length === 1 ? checkpoints[0] : undefined
      let rayId: string | undefined
      try {
        const send = () => provider.submitTx(tx, checkpoints)
        return await (trace && checkpoint ? trace(send, id => { rayId = id }) : send())
      } catch (error) {
        try { recordSubmission(error, tx, checkpoint, rayId) }
        catch { /* Diagnostic failures must preserve the original rejection. */ }
        throw error
      }
    },
  }
}

export interface RejectedSettlement {
  submission?: SubmissionDigests
  candidateTxid: string
  operatorEvidence: 'matched' | 'mismatch' | 'unavailable'
  emulationContext?: ReturnType<typeof compareEmulationContext>
  failedCheck?: { input: 0; script: 1; position: number; opcode: 'OP_CHECKSIGFROMSTACK' }
  attemptWindow?: { startMs: number; endMs: number }
}

function invalidPSBT(error: unknown): error is Error {
  return error instanceof Error && (error.name === 'INVALID_ARK_PSBT' || /\bINVALID_ARK_PSBT\b/.test(error.message))
}

function rejectedInput(error: unknown) {
  if (!invalidPSBT(error)) return
  const inputs = error.message.matchAll(/\binput (0|[1-9]\d*): failed to execute arkade script\b/gi)
  const first = inputs.next().value
  if (first && inputs.next().done) return Number(first[1])
}

function schemeFailure(error: unknown) {
  if (rejectedInput(error) !== 0 || !(error instanceof Error)) return
  const checks = error.message.matchAll(/\bscript=(\d+) opcode=OP_CHECKSIGFROMSTACK position=(0|[1-9]\d{0,7}): unsupported pubkey scheme\b/gi)
  const failure = checks.next().value
  if (failure?.[1] === '1' && checks.next().done) return Number(failure[2])
}

export function unsupportedQuicknet(error: unknown) {
  return schemeFailure(error) !== undefined
}

// The deployed compiler emits these instructions between the tagged key and
// CHECKSIGFROMSTACK. Compare the reported byte offset, never just the error name.
export function quicknetCheckAt(script: Uint8Array, position: number, entry: 'admit' | 'settle' | 'check') {
  if (!Number.isSafeInteger(position) || position < 0 || position >= script.length) return false
  const suffix = { settle: '7858d7d9a858797b7b7ccc', admit: '7b58d7d9a87b7b7b7ccc', check: '7c58d7d9a852797b7b7ccc' }[entry]
  const check = '4c6113' + QUICKNET.publicKey + suffix
  const from = position + 1 - check.length / 2
  return from >= 0 && hex.encode(script.subarray(from, position + 1)) === check
}

export function rejectedQuicknetCheck(error: unknown) {
  if (!(error instanceof ArkError)) return
  const sent = observed.get(error)
  const position = schemeFailure(error)
  if (position === undefined || sent?.digests.operatorEcho !== 'identical') return
  try {
    const reply = error.metadata?.tx
    if (typeof reply !== 'string' || reply.length > 262144) return
    const bytes = base64.decode(reply)
    if (hex.encode(sha256(bytes)) !== sent.digests.arkPsbtSha256) return
    const tx = Transaction.fromPSBT(bytes)
    const entries = Extension.fromTx(tx).getEmulatorPacket()?.entries
    if (entries?.length !== 1 || entries[0].vin !== 0 || !quicknetCheckAt(entries[0].script, position, 'check')) return
    return { kind: 'unsupported-proof' as const, candidateTxid: sent.candidateTxid,
      position, observedAt: Date.now(), rayId: sent.digests.rayId }
  } catch { return }
}

export function rejectedAdmission(error: unknown, script: Uint8Array) {
  const position = schemeFailure(error)
  return position !== undefined && quicknetCheckAt(script, position, 'admit')
}

export async function matchesRejectedAdmission(builder: Pick<arkade.ArkadeTransactionBuilder, 'build'>, error: unknown) {
  if (rejectedInput(error) === undefined) return false
  const response = error instanceof ArkError ? error.metadata?.tx : undefined
  if (response === undefined) return true
  if (typeof response !== 'string' || !response.length || response.length > 262144) return false
  try {
    const reported = Transaction.fromPSBT(base64.decode(response))
    return reported.id === (await builder.build()).arkTx.id
  } catch { return false }
}

export async function rejectedSettlement(builder: Pick<arkade.ArkadeTransactionBuilder, 'build'>, error: unknown): Promise<RejectedSettlement | undefined> {
  const position = schemeFailure(error)
  if (position === undefined) return
  const { arkTx } = await builder.build()
  const candidateTxid = arkTx.id
  const response = error instanceof ArkError && error.name === 'INVALID_ARK_PSBT' ? error.metadata?.tx : undefined
  if (typeof response === 'string' && response.length > 0 && response.length <= 262144) {
    try {
      const returned = Transaction.fromPSBT(base64.decode(response))
      if (returned.id !== candidateTxid) return { candidateTxid, operatorEvidence: 'mismatch' }
      const emulationContext = compareEmulationContext(arkTx, returned)
      const matched: RejectedSettlement = { candidateTxid, operatorEvidence: 'matched', emulationContext }
      const entry = emulationContext === 'matched' && Extension.fromTx(arkTx).getEmulatorPacket()?.entries[0]
      if (entry && entry.vin === 0 && quicknetCheckAt(entry.script, position, 'settle')) {
        const sent = error instanceof ArkError ? observed.get(error) : undefined
        if (sent?.candidateTxid === candidateTxid) matched.submission = sent.digests
        matched.failedCheck = { input: 0, script: 1, position, opcode: 'OP_CHECKSIGFROMSTACK' }
      }
      return matched
    } catch { /* Missing or malformed operator evidence cannot establish a match. */ }
  }
  return { candidateTxid, operatorEvidence: 'unavailable' }
}

type RetryKind = 'admit' | 'refund'
export type RefundQueue = 'wager' | 'liquidity'

// A keeper owns one queue per vault. Expiration never depends on this in-memory scheduling hint.
export class BeaconOrderRetries {
  readonly spends = new KeeperSpendMonitor()
  private readonly deferred = new Map<string, number>()
  private revision = 0
  private readonly inFlight = new Set<string>()
  private readonly completed = new Map<string, number>()
  private refunds = 0
  private readonly pendingRefunds = { wager: 0, liquidity: 0 }

  constructor(private readonly options: { waitForRefundMs?: number; onLateError?: (error: unknown) => void } = {}) {}

  get deferrals() { return this.revision }

  refundAvailable(queue?: RefundQueue): boolean {
    return !this.spends.draining && this.refunds < 4 && (!queue || this.pendingRefunds[queue] < 2)
  }

  ready(kind: RetryKind, txid: string, queue?: RefundQueue): boolean {
    if (this.inFlight.has(txid) || (kind === 'refund' && !this.refundAvailable(queue))) return false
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

  private async submit<T>(kind: RetryKind, ids: string[], send: () => Promise<T>, queue?: RefundQueue): Promise<T> {
    for (const id of ids) this.inFlight.add(id)
    if (kind === 'refund') this.refunds++
    if (queue) this.pendingRefunds[queue]++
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
      if (queue) this.pendingRefunds[queue]--
      for (const id of ids) this.inFlight.delete(id)
    }
  }

  async admit<T>(ids: string[], send: () => Promise<T>): Promise<T | undefined> {
    if (ids.some(id => !this.ready('admit', id))) return
    return this.submit('admit', ids, send)
  }

  async refund<T>(txid: string, send: () => Promise<T>, queue?: RefundQueue): Promise<T | undefined> {
    if (!this.ready('refund', txid, queue)) return
    let detached = false
    const pending = this.submit('refund', [txid], send, queue).catch(error => {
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

  failedLiquidity(txid: string) {
    this.defer('admit', txid)
  }

  failedRefund(txid: string) {
    this.defer('refund', txid)
  }

  failedAdmission(error: unknown, orders: readonly { coin: { txid: string } }[]): boolean {
    const input = rejectedInput(error)
    // Input zero is the vault. Only an explicit pre-signing error for a selected ticket identifies it.
    if (input === undefined || !Number.isSafeInteger(input) || input < 1 || input > orders.length) return false
    this.defer('admit', orders[input - 1].coin.txid)
    return true
  }
}
