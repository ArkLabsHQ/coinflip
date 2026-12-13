import { ArkAddress, Estimator, isVtxoSpent, toOffchainInputFeeParams,
  type NormalizedExtendedVirtualCoin, type VtxoReservation, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { PoolRenewalSessionJournal } from 'arkade-coinflip/dist/pool-renewal-session.js'
import { hasPoolBatchFinalization, type PoolBatchReplayJournal } from 'arkade-coinflip/dist/pool-batch-replay.js'
import type { PoolInputRenewalJournal, PoolInputRenewalPersistence } from 'arkade-coinflip/dist/pool-input-renewal.js'
import { fundedPoolContextKey, refreshPoolHolds, releaseFundedPoolInput, reserveFundedPoolInputs, type FundedPoolContext } from './fundedPoolJournal'
import type { FundedPoolInputRenewalDisplay, FundedPoolInputRenewalQuote } from './fundedPoolTypes'
import { abandonRenewal, ambiguousReplay, availablePoolInputs, database, pointKey, renewalSnapshot, REPLAY, saveRenewal as save, saveRenewalReplay, SESSIONS, STORE,
  type SavedRenewal } from './poolInputClaims'

type Requirement = { kind: 'plain' | 'shares'; amount: bigint }
interface Plan { quote: FundedPoolInputRenewalQuote; address: string; coins: NormalizedExtendedVirtualCoin[] }
async function records(context: FundedPoolContext): Promise<SavedRenewal[]> {
  const db = await database()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE), request = transaction.objectStore(STORE).getAll()
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve((request.result as SavedRenewal[]).filter(record => fundedPoolContextKey(record.context) === fundedPoolContextKey(context)))
  })
}
// Reopening the same saved quote must retain the exact SDK reservation.
const renewalHandles = new WeakMap<VtxoReservation, VtxoReservation>()
function hold(wallet: Wallet, quote: FundedPoolInputRenewalQuote): VtxoReservation {
  const id = `wallet-renew:${quote.id}`
  const sdk = reserveFundedPoolInputs(wallet, id, quote.inputs.map(input => input.outpoint))
  let handle = renewalHandles.get(sdk)
  if (!handle) {
    handle = { outpoints: sdk.outpoints, release: () => releaseFundedPoolInput(wallet, id, sdk) }
    renewalHandles.set(sdk, handle)
  }
  return handle
}
function release(wallet: Wallet, quote: FundedPoolInputRenewalQuote): void {
  releaseFundedPoolInput(wallet, `wallet-renew:${quote.id}`)
}
const finalizationPending = 'Batch reached finalization. Waiting for the index to verify your renewed coins.'
const savedReplay = (key: string) => loadRevision<PoolBatchReplayJournal>(REPLAY, key)
async function retainedTerminal(record: SavedRenewal): Promise<boolean> {
  return record.state === 'aborted' && ambiguousReplay(await savedReplay(record.key), record)
}
export async function releaseTerminalRenewals(wallet: Wallet, context: FundedPoolContext) {
  const { rows, ambiguous } = await renewalSnapshot(context)
  for (const record of rows) {
    if (record.version !== 3 || record.key !== `${fundedPoolContextKey(context)}:${record.quote.id}`) throw new Error('Invalid wallet renewal recovery context')
    if (!['confirmed', 'aborted', 'pending'].includes(record.state)) throw new Error('Invalid wallet renewal recovery state')
  }
  const retained = new Set(ambiguous)
  for (const row of rows) {
    if (retained.has(row)) hold(wallet, row.quote)
    else if (row.state !== 'pending') release(wallet, row.quote)
  }
  return { rows, ambiguous }
}
export async function restorePoolInputRenewalHolds(wallet: Wallet, context: FundedPoolContext): Promise<void> {
  const { rows } = await releaseTerminalRenewals(wallet, context)
  for (const row of rows) if (row.state === 'pending') hold(wallet, row.quote)
}
async function loadRevision<T>(store: string, key: string): Promise<T | undefined> {
  const db = await database()
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key)
    request.onsuccess = () => resolve(request.result?.value as T | undefined)
    request.onerror = () => reject(request.error)
  })
}
async function saveRevision<T extends { revision: number }>(store: string, key: string, value: T, expected: number | null): Promise<boolean> {
  const db = await database()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite'), table = transaction.objectStore(store), request = table.get(key)
    let accepted = false
    request.onsuccess = () => {
      if ((request.result?.value.revision ?? null) !== expected) return
      table.put({ key, value }); accepted = true
    }
    transaction.oncomplete = () => resolve(accepted)
    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Wallet renewal signing state could not be saved'))
  })
}
function snapshot(coin: NormalizedExtendedVirtualCoin) {
  return { outpoint: { txid: coin.txid, vout: coin.vout }, valueSats: String(coin.value), expiresAt: coin.expiresAt?.getTime() ?? null,
    assets: (coin.assets ?? []).map(asset => ({ assetId: asset.assetId, amount: asset.amount.toString() })) }
}
function sameSource(coin: NormalizedExtendedVirtualCoin, expected: FundedPoolInputRenewalQuote['inputs'][number]): boolean {
  return JSON.stringify(snapshot(coin)) === JSON.stringify(expected)
}
async function feeFor(wallet: Wallet, coins: NormalizedExtendedVirtualCoin[], address: string): Promise<bigint> {
  const info = await wallet.getArkadeInfo({ requireLive: true }), estimator = new Estimator(info.fees.intentFee)
  const total = coins.reduce((sum, coin) => sum + BigInt(coin.value), 0n), script = hex.encode(ArkAddress.decode(address).pkScript)
  let fee = 0n
  for (let i = 0; i < 16; i++) {
    if (total - fee < 330n) throw new Error('Selected wallet inputs cannot cover the batch fee and a 330-sat carrier')
    const outputs = coins.some(coin => coin.assets?.length) && total - fee >= 660n ? [{ amount: 330n, script }, { amount: total - fee - 330n, script }] : [{ amount: total - fee, script }]
    const next = BigInt(estimator.evaluate(coins.map(toOffchainInputFeeParams), [], outputs, []).satoshis)
    if (next < 0n) throw new Error('The operator returned an invalid batch fee')
    if (next === fee) return fee
    fee = next
  }
  throw new Error('The batch fee estimate did not converge')
}

export function createFundedPoolInputRenewal(options: {
  wallet: Wallet; context: FundedPoolContext; shareAssetId?: string; beacon?: boolean; minimumLifetimeSeconds: number; isCurrent(): boolean
  onState(state: FundedPoolInputRenewalDisplay): void
}) {
  const { wallet } = options, plans = new Map<string, Plan>()
  const context: FundedPoolContext = Object.freeze({ publicKey: options.context.publicKey, network: options.context.network, operatorUrl: options.context.operatorUrl })
  if (Object.values(context).some(value => typeof value !== 'string')) throw new Error('Invalid wallet renewal recovery context')
  let disposed = false, busy = false, active: AbortController | undefined
  const current = () => !disposed && options.isCurrent()
  const assertCurrent = () => { if (!current()) throw new Error('Wallet context changed during input renewal') }
  const publish = (status: FundedPoolInputRenewalDisplay['status'], error: string | null = null, intentId: string | null = null) => {
    if (current()) options.onState({ status, error, intentId })
  }
  const plainOnly = options.shareAssetId === undefined
  const eligible = (coin: NormalizedExtendedVirtualCoin) => (!options.beacon || !coin.isSwept) && !coin.isUnrolled && !isVtxoSpent(coin) &&
    (plainOnly ? !coin.assets?.length && !coin.isSwept :
      !coin.assets?.length || coin.assets.length === 1 && coin.assets[0].assetId === options.shareAssetId && coin.assets[0].amount > 0n)
  const spendable = async () => {
    await refreshPoolHolds(wallet)
    return wallet.getSpendableVtxos({ requireSynced: true, withRecoverable: !plainOnly && !options.beacon, genericallySpendableOnly: true })
  }
  function persistence(record: SavedRenewal): PoolInputRenewalPersistence {
    return {
      load: async () => (await records(context)).find(value => value.key === record.key)?.journal,
      save: async journal => {
        assertCurrent()
        await save({ ...record, journal, state: journal.status === 'confirmed' ? 'confirmed' : 'pending' })
        // A later missing read cannot undo a persisted registration attempt.
        record.journal = journal
      },
      abandon: async journal => {
        assertCurrent()
        await save({ ...record, journal, state: 'aborted' })
      },
      loadSession: () => loadRevision<PoolRenewalSessionJournal>(SESSIONS, record.key),
      saveSession: (next, revision) => saveRevision(SESSIONS, record.key, next, revision),
      loadReplay: () => savedReplay(record.key),
      saveReplay: (next, revision) => { assertCurrent(); return saveRenewalReplay(record, next, revision) },
    }
  }
  async function pendingHere() {
    const { rows, ambiguous } = await releaseTerminalRenewals(wallet, context)
    assertCurrent()
    const relevant = (row: SavedRenewal) => row.quote.inputs.every(input =>
      input.assets.every(asset => asset.assetId === options.shareAssetId))
    return { pending: rows.filter(row => row.state === 'pending' && relevant(row)), ambiguous: ambiguous.filter(relevant) }
  }
  async function publishRemaining(fallback: 'idle' | 'needed', error: string | null = null) {
    const { pending: [remaining], ambiguous: [contradiction] } = await pendingHere()
    if (!remaining && contradiction) { publish('recovery', finalizationPending, contradiction.journal?.intentId ?? null); return }
    if (!remaining) { publish(fallback, error); return }
    const journal = remaining.journal
    const finalized = hasPoolBatchFinalization(await savedReplay(remaining.key))
    publish('recovery', journal?.commitmentTxid ? 'Batch committed. Waiting for the index to verify your renewed coins.' :
      finalized ? finalizationPending : journal?.registrationAttempted && !journal.intentId ?
      'Wallet renewal registration is unknown; its exact inputs remain reserved for operator recovery' :
      'Resume the saved wallet renewal; its exact inputs remain reserved', journal?.intentId ?? null)
  }
  async function refresh(): Promise<void> {
    if (busy) return
    const { pending, ambiguous: [contradiction] } = await pendingHere()
    let released = false, failure: unknown
    if (!pending.length) {
      if (!busy) publish(contradiction ? 'recovery' : 'idle', contradiction ? finalizationPending : null, contradiction?.journal?.intentId ?? null)
      return
    }
    const core = await import('arkade-coinflip/dist/pool-input-renewal.js'); assertCurrent()
    for (const record of pending) {
      assertCurrent()
      try {
        hold(wallet, record.quote)
        if (!record.journal) {
          if (await abandonRenewal(record)) { release(wallet, record.quote); released = true }
          continue
        }
        const replay = await savedReplay(record.key)
        assertCurrent()
        const receipt = await core.readPoolInputRenewalReceipt(wallet, record.journal, undefined, replay)
        assertCurrent()
        if (receipt) {
          const confirmed: PoolInputRenewalJournal = { ...record.journal, status: 'confirmed', commitmentTxid: receipt.commitmentTxid }
          await persistence(record).save(confirmed)
          core.restorePoolInputRenewalHolds(wallet, confirmed)
          release(wallet, record.quote)
        } else if (!record.journal.commitmentTxid && core.renewalAbandonable(record.journal.message) && await abandonRenewal(record)) {
          release(wallet, record.quote)
          released = true
        }
      } catch (error) {
        failure ??= error
      }
    }
    if (!busy) await publishRemaining(released ? 'needed' : 'idle', released ?
      'A saved wallet renewal lapsed without a batch outcome; its inputs are released' : null)
    if (failure) throw failure
  }
  async function prepare(requirement?: Requirement): Promise<FundedPoolInputRenewalQuote> {
    assertCurrent()
    if (busy) throw new Error('A wallet renewal is already running')
    publish('preparing')
    try {
    const [coins, unclaimed] = await Promise.all([spendable(), availablePoolInputs(context)]); assertCurrent()
    const available = coins.filter(coin => eligible(coin) && unclaimed(coin))
    const aging = available.filter(coin => !coin.expiresAt || coin.expiresAtHeight != null || coin.expiresAt.getTime() <= Date.now() + (options.minimumLifetimeSeconds + 120) * 1000)
    const source = requirement?.kind === 'shares' ? aging.filter(coin => coin.assets?.length) : requirement?.kind === 'plain' ? aging.filter(coin => !coin.assets?.length) : aging
    source.sort((a, b) => requirement?.kind === 'shares' ? Number((b.assets?.[0].amount ?? 0n) - (a.assets?.[0].amount ?? 0n)) : b.value - a.value)
    if (!source.length) throw new Error('No eligible aging wallet input needs renewal')
    const chosen: NormalizedExtendedVirtualCoin[] = []
    let quantity = 0n
    for (const coin of source) {
      chosen.push(coin); quantity += requirement?.kind === 'shares' ? coin.assets![0].amount : BigInt(coin.value)
      if (!requirement || quantity >= requirement.amount) break
    }
    if (requirement && quantity < requirement.amount) throw new Error('The selected aging wallet inputs cannot fund this pool action')
    const address = await wallet.getAddress(); assertCurrent()
    let fee: bigint
    try { fee = await feeFor(wallet, chosen, address) }
    catch (error) {
      if (!chosen.some(coin => coin.assets?.length)) throw error
      const sponsor = available.filter(coin => !coin.assets?.length && !chosen.includes(coin)).sort((a, b) => a.value - b.value).find(coin => coin.value >= 660)
      if (!sponsor) throw error
      chosen.push(sponsor); fee = await feeFor(wallet, chosen, address)
    }
    assertCurrent()
    let total = chosen.reduce((sum, coin) => sum + BigInt(coin.value), 0n)
    if (plainOnly && requirement?.kind === 'plain' && total - fee < requirement.amount) {
      for (const extra of source.slice(chosen.length, 100)) {
        chosen.push(extra); total += BigInt(extra.value)
        fee = await feeFor(wallet, chosen, address); assertCurrent()
        if (total - fee >= requirement.amount) break
      }
    }
    if (requirement?.kind === 'plain' && total - fee < requirement.amount) throw new Error('The reviewed renewal fee leaves too little bitcoin for this pool action')
    const quote: FundedPoolInputRenewalQuote = Object.freeze({ id: crypto.randomUUID(), expiresAt: Date.now() + 60_000, network: context.network,
      operatorUrl: context.operatorUrl, inputs: Object.freeze(chosen.map(coin => {
        const input = snapshot(coin)
        return Object.freeze({ ...input, outpoint: Object.freeze(input.outpoint), assets: Object.freeze(input.assets.map(value => Object.freeze(value))) })
      })), inputTotalSats: String(total),
      estimatedFeeSats: String(fee), estimatedOutputSats: String(total - fee), feeEstimateOnly: false })
    plans.set(quote.id, { quote, address, coins: chosen }); publish('needed')
    return quote
    } catch (error) { publish('needed', error instanceof Error ? error.message : String(error)); throw error }
  }
  async function confirm(quote: FundedPoolInputRenewalQuote): Promise<void> {
    assertCurrent()
    if (busy) throw new Error('A wallet renewal is already running')
    const plan = plans.get(quote.id)
    if (!plan || quote !== plan.quote || quote.expiresAt <= Date.now()) throw new Error('Review a fresh wallet renewal quote')
    busy = true
    let record: SavedRenewal | undefined, held = false
    const controller = new AbortController(); active = controller
    try {
      const [available, unclaimed] = await Promise.all([spendable(), availablePoolInputs(context)]); assertCurrent()
      if (!quote.inputs.every(input => unclaimed(input.outpoint))) throw new Error('Wallet renewal inputs are already reserved. Review a new quote.')
      const coins = quote.inputs.map(input => available.find(coin => pointKey(coin) === pointKey(input.outpoint)))
      if (coins.some((coin, index) => !coin || !eligible(coin) || !sameSource(coin, quote.inputs[index]))) throw new Error('Wallet renewal inputs changed; review them again')
      const reservation = hold(wallet, quote); held = true
      if (await wallet.getAddress() !== plan.address) throw new Error('The wallet receive address changed; review the renewal again')
      const fee = await feeFor(wallet, coins as NormalizedExtendedVirtualCoin[], plan.address); assertCurrent()
      if (fee > BigInt(quote.estimatedFeeSats)) throw new Error('The batch fee increased; review a new maximum fee')
      const core = await import('arkade-coinflip/dist/pool-input-renewal.js'); assertCurrent()
      record = { key: `${fundedPoolContextKey(context)}:${quote.id}`, version: 3, context, quote, state: 'pending' }
      // The first proof save claims the inputs before registration. A separate
      // empty row could be mistaken for an abandoned renewal by another tab.
      publish('renewing')
      await core.renewPoolInputs(wallet, persistence(record), { signal: controller.signal, reservation, plan: {
        inputs: coins as NormalizedExtendedVirtualCoin[], address: plan.address, outputSats: BigInt(quote.estimatedOutputSats), maximumFeeSats: BigInt(quote.estimatedFeeSats) } })
      assertCurrent(); plans.delete(quote.id); release(wallet, quote); await publishRemaining('idle')
    } catch (error) {
      const stored = record ? (await records(context)).find(value => value.key === record!.key) : undefined
      if (stored && stored.state !== 'pending') {
        plans.delete(quote.id)
        if (!await retainedTerminal(stored)) release(wallet, quote)
        if (current()) await publishRemaining(stored.state === 'confirmed' ? 'idle' : 'needed')
        if (stored.state === 'confirmed') return
        throw error
      }
      const attempted = stored?.journal?.registrationAttempted || record?.journal?.registrationAttempted
      if (held && !attempted) {
        if (stored) await save({ ...stored, state: 'aborted' })
        release(wallet, quote)
      }
      publish(attempted ? 'recovery' : 'needed', error instanceof Error ? error.message : String(error))
      throw error
    } finally { busy = false; if (active === controller) active = undefined }
  }
  async function recover(): Promise<void> {
    assertCurrent()
    if (busy) throw new Error('A wallet renewal is already running')
    busy = true
    const controller = new AbortController(); active = controller
    try {
      const core = await import('arkade-coinflip/dist/pool-input-renewal.js'); assertCurrent()
      let failure: unknown, released: string | null = null
      for (const record of (await pendingHere()).pending) {
        assertCurrent()
        if (!record.journal) {
          failure ??= new Error('No saved wallet renewal intent is available; refresh its recovery state')
          continue
        }
        const reservation = hold(wallet, record.quote); publish('renewing', null, record.journal.intentId ?? null)
        try { await core.renewPoolInputs(wallet, persistence(record), { signal: controller.signal, reservation }); assertCurrent() }
        catch (error) {
          const latest = (await records(context)).find(value => value.key === record.key), lapsed = core.isPoolRenewalAbandoned(error)
          if (latest && latest.state !== 'pending') {
            if (!await retainedTerminal(latest)) release(wallet, record.quote)
            continue
          }
          if (latest?.journal && !latest.journal.commitmentTxid && (lapsed || !latest.journal.registrationAttempted && latest.journal.message.expire_at <= Math.floor(Date.now() / 1000))) {
            try {
              if (await abandonRenewal(latest)) {
                release(wallet, latest.quote)
                released = lapsed ? (error as Error).message : 'The unsubmitted wallet renewal expired; review a new quote'
              } else failure ??= new Error(finalizationPending)
            } catch (cause) { failure ??= cause }
          } else failure ??= error
          continue
        }
        release(wallet, record.quote)
      }
      if (failure) throw failure
      await publishRemaining(released ? 'needed' : 'idle', released)
    } catch (error) { publish('recovery', error instanceof Error ? error.message : String(error)); throw error }
    finally { busy = false; if (active === controller) active = undefined }
  }
  return { prepare, confirm, refresh, recover, dispose() { disposed = true; active?.abort(); plans.clear() } }
}
