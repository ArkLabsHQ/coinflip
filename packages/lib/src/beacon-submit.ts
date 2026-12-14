import {
  assertAllowedSighashTypes, decodeTapscript, matchServerCheckpoints, scriptFromTapLeafScript,
  toXOnly, verifyTapscriptSignatures, type arkade, type IndexerProvider, type Transaction, type VirtualCoin,
} from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { indexedPoolSpend, PoolSpendConflict, readPoolSource } from './pool-transactions'

type Index = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
type Builder = Pick<arkade.ArkadeTransactionBuilder, 'send' | 'build'>
type Spend = { txid: string; signedArkTx: string } | { txid: string; indexed: Transaction }

/** Only operator-only leaves. Keep the original prevout, leaf, witness and
 * transaction. An index response contributes signatures and nothing else. */
export function verifiedKeeperCheckpoints(originals: Transaction[], encoded: string[]): string[] {
  return matchServerCheckpoints(encoded, originals, 'keeper').map(({ local, server }) => {
    assertAllowedSighashTypes(server)
    const input = local.getInput(0), leaf = input.tapLeafScript?.[0]
    const signatures = server.getInput(0).tapScriptSig
    if (local.inputsLength !== 1 || !leaf || input.tapLeafScript?.length !== 1 ||
        input.tapScriptSig?.length || signatures?.length !== 1) throw new Error('Incomplete keeper checkpoint')
    const script = scriptFromTapLeafScript(leaf)
    const keys = decodeTapscript(script).params.pubkeys.map((key: Uint8Array) => hex.encode(toXOnly(key, 'keeper key')))
    if (keys.length !== 1) throw new Error('Expected an operator-only keeper leaf')
    const probe = local.clone()
    probe.updateInput(0, { tapScriptSig: signatures }, true)
    verifyTapscriptSignatures(probe, 0, keys, undefined, undefined, tapLeafHash(script))
    return base64.encode(probe.toPSBT())
  })
}

export async function confirmedPoolReplacement(indexer: Index, coin: VirtualCoin, expected: string) {
  const valid = (id?: string) => !!id && /^[0-9a-f]{64}$/.test(id) && !/^0+$/.test(id)
  // Renewal consumes this outpoint. Re-read the current head without inferring any payout.
  if (!coin.arkTxId) return valid(coin.settledBy)
  if (coin.arkTxId === expected || !valid(coin.arkTxId) || !coin.spentBy || !valid(coin.spentBy)) return false
  const [checkpoint, spend] = await Promise.all([
    readPoolSource(coin.spentBy, indexer), readPoolSource(coin.arkTxId, indexer),
  ])
  const previous = checkpoint.getInput(0)
  if (checkpoint.inputsLength !== 1 || previous.index !== coin.vout || !previous.txid ||
      hex.encode(previous.txid) !== coin.txid) return false
  for (let i = 0; i < spend.inputsLength; i++) {
    const input = spend.getInput(i)
    if (input.index === 0 && input.txid && hex.encode(input.txid) === checkpoint.id) return true
  }
  return false
}

/** Pause index observation without releasing a submitted spend or starting it again. */
export class KeeperSpendMonitor {
  private paused = false
  private outstanding = 0
  private shutdown?: Promise<void>
  private readonly submitted = new Set<Promise<Spend>>()
  private readonly changes = new Set<(paused: boolean) => void>()

  setPaused(paused: boolean) {
    if (paused === this.paused) return
    this.paused = paused
    for (const change of this.changes) change(paused)
  }

  get draining() { return !!this.shutdown }

  drain(): Promise<void> {
    return this.shutdown ??= Promise.allSettled(this.submitted).then(() => {})
  }

  /** One send only. Lost HTTP replies can be overtaken by an indexed spend, never by a timeout. */
  send(builder: Builder, indexer: Index, publish?: () => Promise<Spend>): Promise<Spend> {
    if (this.draining) return Promise.reject(new Error('Keeper is shutting down'))
    let timer: ReturnType<typeof setTimeout> | undefined
    let done = false, active = 0, delay = 2000
    const pending = publish ? publish() : builder.send()
    let schedule!: (paused: boolean) => void
    const indexed = new Promise<Spend>((resolve, reject) => {
      // The SDK cannot abort a dispatched read. Keep at most two probes per spend, and
      // stop stale probes before they can issue another request or advance the keeper.
      const current = () => {
        if (done || this.paused) throw new Error('Keeper read no longer active')
        return indexer
      }
      const reads: Index = {
        getVtxos: opts => current().getVtxos(opts),
        getVirtualTxs: (ids, opts) => current().getVirtualTxs(ids, opts),
      }
      let built: Awaited<ReturnType<Builder['build']>> | undefined
      const check = async () => {
        timer = undefined
        if (done || this.paused) return
        delay = Math.min(delay * 2, 15000)
        if (this.outstanding >= 10) return schedule(false)
        active++
        this.outstanding++
        schedule(false)
        try {
          built ??= await builder.build()
          const tx = await indexedPoolSpend(reads, built)
          if (tx && !done) resolve({ txid: tx.id, indexed: tx })
        } catch (error) {
          if (!done && !this.paused && built && error instanceof PoolSpendConflict &&
              await confirmedPoolReplacement(reads, error.coin, built.arkTx.id).catch(() => false)) reject(error)
          // Missing or inconsistent evidence cannot release the operation.
        } finally {
          active--
          this.outstanding--
          schedule(this.paused)
        }
      }
      schedule = paused => {
        if (paused) {
          clearTimeout(timer)
          timer = undefined
        } else if (!done && !timer && active < 2) {
          timer = setTimeout(check, delay)
          timer.unref?.()
        }
      }
      this.changes.add(schedule)
      schedule(this.paused)
    })
    const result = Promise.race([pending, indexed]).finally(() => {
      this.submitted.delete(result)
      done = true
      clearTimeout(timer)
      this.changes.delete(schedule)
    })
    this.submitted.add(result)
    return result
  }
}
