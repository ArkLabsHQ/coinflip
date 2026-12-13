import type { arkade, IndexerProvider, Transaction, VirtualCoin } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { indexedPoolSpend, PoolSpendConflict, readPoolSource } from './pool-transactions'

type Index = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
type Builder = Pick<arkade.ArkadeTransactionBuilder, 'send' | 'build'>
type Spend = { txid: string; signedArkTx: string } | { txid: string; indexed: Transaction }

async function replaced(indexer: Index, coin: VirtualCoin, expected: string) {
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
  send(builder: Builder, indexer: Index): Promise<Spend> {
    if (this.draining) return Promise.reject(new Error('Keeper is shutting down'))
    let timer: ReturnType<typeof setTimeout> | undefined
    let done = false, active = 0, delay = 2000
    const pending = builder.send()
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
              await replaced(reads, error.coin, built.arkTx.id).catch(() => false)) reject(error)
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
