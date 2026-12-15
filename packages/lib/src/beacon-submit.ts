import {
  assertAllowedSighashTypes, decodeTapscript, matchServerCheckpoints, scriptFromTapLeafScript,
  toXOnly, verifyTapscriptSignatures, type arkade, type Identity, type IndexerProvider, type Transaction, type VirtualCoin,
} from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { indexedPoolSpend, PoolSpendConflict, readPoolSource } from './pool-transactions'

type Index = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
type Builder = Pick<arkade.ArkadeTransactionBuilder, 'send' | 'build'>
type Spend = { txid: string; signedArkTx: string } | { txid: string; indexed: Transaction }

function keeperLeaf(tx: Transaction, vin: number) {
  const input = tx.getInput(vin), leaves = input.tapLeafScript
  if (leaves?.length !== 1) throw new Error('Missing keeper spend leaf')
  const script = scriptFromTapLeafScript(leaves[0])
  const keys = decodeTapscript(script).params.pubkeys.map((key: Uint8Array) => hex.encode(toXOnly(key, 'keeper key')))
  if (!keys.length || keys.length > 2 || new Set(keys).size !== keys.length) throw new Error('Unexpected keeper signers')
  return { input, keys, hash: tapLeafHash(script) }
}

function localSigner(tx: Transaction, vin: number) {
  const { input, keys, hash } = keeperLeaf(tx, vin)
  const signatures = input.tapScriptSig ?? []
  if (signatures.length !== keys.length - 1) throw new Error('Incomplete local keeper signatures')
  if (!signatures.length) return
  const signer = hex.encode(signatures[0][0].pubKey)
  if (!keys.includes(signer)) throw new Error('Unexpected keeper signature')
  verifyTapscriptSignatures(tx, vin, [signer], undefined, [0], hash)
  return signer
}

/** Arkade Script sends the intake-signed Ark transaction before the SDK signs
 * its checkpoint. Journal that signature in advance so recovery never signs. */
export async function prepareKeeperCheckpoints(ark: Transaction, checkpoints: Transaction[],
  identity?: Pick<Identity, 'sign' | 'xOnlyPublicKey'>): Promise<Transaction[] | undefined> {
  if (!checkpoints.some((cp, vin) => cp.getInput(0).tapScriptSig?.length || ark.getInput(vin).tapScriptSig?.length)) return
  if (checkpoints.length !== ark.inputsLength) throw new Error('Incomplete keeper inputs')
  assertAllowedSighashTypes(ark)
  const owner = identity && hex.encode(await identity.xOnlyPublicKey())
  const sign = checkpoints.map((cp, vin) => {
    assertAllowedSighashTypes(cp)
    const signer = localSigner(ark, vin)
    const { input, hash } = keeperLeaf(ark, vin)
    const checkpoint = keeperLeaf(cp, 0), output = cp.getOutput(0)
    if (cp.inputsLength !== 1 || !input.txid || hex.encode(input.txid) !== cp.id || input.index !== 0 ||
        !input.witnessUtxo || !output.script || hex.encode(output.script) !== hex.encode(input.witnessUtxo.script) ||
        output.amount !== input.witnessUtxo.amount || checkpoint.input.witnessUtxo?.amount !== output.amount ||
        hex.encode(hash) !== hex.encode(checkpoint.hash)) throw new Error('Keeper checkpoint does not match signed input')
    if (signer && !checkpoint.input.tapScriptSig?.length) {
      if (signer !== owner) throw new Error('Keeper checkpoint requires its original signer')
      return true
    }
    if (localSigner(cp, 0) !== signer) throw new Error('Keeper checkpoint signer mismatch')
    return false
  })
  return Promise.all(checkpoints.map(async (cp, vin) => {
    if (!sign[vin]) return cp
    const signed = await identity!.sign(cp.clone(), [0])
    const local = cp.clone()
    local.updateInput(0, { tapScriptSig: signed.getInput(0).tapScriptSig }, true)
    if (signed.id !== cp.id || localSigner(local, 0) !== owner) throw new Error('Invalid keeper signature')
    return local
  }))
}

/** Keep the local prevouts, leaves, witnesses and outputs. A reply or an
 * index response contributes signatures and nothing else. */
function completeKeeperInput(local: Transaction, server: Transaction, vin: number) {
  const { keys, hash } = keeperLeaf(local, vin)
  const owner = localSigner(local, vin)
  const signatures = server.getInput(vin).tapScriptSig
  if (!signatures?.length || signatures.length > keys.length ||
      signatures.some(([key]) => !keys.includes(hex.encode(key.pubKey)))) throw new Error('Incomplete keeper signatures')
  local.updateInput(vin, { tapScriptSig: signatures }, true)
  if (local.getInput(vin).tapScriptSig?.length !== keys.length) throw new Error('Incomplete keeper signatures')
  verifyTapscriptSignatures(local, vin, keys, undefined, [0], hash)
  return !owner || signatures.some(([key]) => hex.encode(key.pubKey) === owner)
}

export function verifiedKeeperArkTx(original: Transaction, server: Transaction) {
  if (server.id !== original.id) throw new Error('Keeper transaction changed')
  assertAllowedSighashTypes(server)
  const probe = original.clone()
  for (let vin = 0; vin < original.inputsLength; vin++) completeKeeperInput(probe, server, vin)
  return base64.encode(probe.toPSBT())
}

export function verifiedKeeperReply(originals: Transaction[], encoded: string[]) {
  const result = matchServerCheckpoints(encoded, originals, 'keeper').map(({ local, server }) => {
    assertAllowedSighashTypes(server)
    if (local.inputsLength !== 1) throw new Error('Incomplete keeper checkpoint')
    const probe = local.clone()
    const echoed = completeKeeperInput(probe, server, 0)
    const complete = base64.encode(probe.toPSBT())
    if (echoed) return { complete, returned: complete, echoed }
    // The SDK expects only the signatures actually returned at SubmitTx.
    // Preserve its two-step path without handing it a remote PSBT to sign.
    probe.updateInput(0, { tapScriptSig: undefined }, true)
    probe.updateInput(0, { tapScriptSig: server.getInput(0).tapScriptSig }, true)
    return { complete, returned: base64.encode(probe.toPSBT()), echoed }
  })
  return { complete: result.map(r => r.complete), returned: result.map(r => r.returned), echoed: result.every(r => r.echoed) }
}

export function verifiedKeeperCheckpoints(originals: Transaction[], encoded: string[]): string[] {
  return verifiedKeeperReply(originals, encoded).complete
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
