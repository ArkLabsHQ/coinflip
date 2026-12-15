import { wagerJournalKey } from './arcadeLane'
import { shareAssets } from './mutinynet.json'
import type { Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { hasPoolBatchFinalization, poolBatchFinalizationId, type PoolBatchReplayJournal } from 'arkade-coinflip/dist/pool-batch-replay.js'
import type { PoolBootstrapStage } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { PoolInputRenewalJournal } from 'arkade-coinflip/dist/pool-input-renewal.js'
import { fundedPoolContextKey, type FundedPoolContext } from './fundedPoolJournal'
import type { FundedPoolInputRenewalQuote, PoolOutpoint } from './fundedPoolTypes'

type Owner = Pick<FundedPoolContext, 'network' | 'publicKey'>
export interface SavedRenewal {
  key: string; version: 3; context: FundedPoolContext; quote: FundedPoolInputRenewalQuote
  journal?: PoolInputRenewalJournal; state: 'pending' | 'confirmed' | 'aborted'
}

export const DATABASE = 'coinflip-pool-input-renewal-v1', STORE = 'renewals', SESSIONS = 'sessions', REPLAY = 'replay'
let connection: Promise<IDBDatabase> | undefined
export async function database(): Promise<IDBDatabase> {
  if (!connection) connection = new Promise<IDBDatabase>((resolve, reject) => {
    // Close older writers that could abandon a renewal without checking replay.
    const request = indexedDB.open(DATABASE, 3)
    request.onupgradeneeded = () => {
      for (const name of [STORE, SESSIONS, REPLAY]) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'key' })
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { const db = request.result; db.onversionchange = () => { db.close(); connection = undefined }; resolve(db) }
  }).catch(error => { connection = undefined; throw error })
  return connection
}

export const pointKey = (point: PoolOutpoint) => `${point.txid}:${point.vout}`
const conflict = 'These wallet inputs are already reserved by another wager, transfer or renewal. Refresh and try again.'

export function ambiguousReplay(replay: PoolBatchReplayJournal | undefined, row: SavedRenewal) {
  if (replay && (!row.journal?.intentId || replay.intentId !== row.journal.intentId)) return true
  try { return hasPoolBatchFinalization(replay) } catch { return true }
}

const liquidityPrefix = 'coinflip:beacon-liquidity:v1:'

export function liquidityJournalKey(network: string, controlAssetId: string, publicKey: string) {
  return `${liquidityPrefix}${network}:${controlAssetId}:${publicKey}`
}

export function liquidityJournalKeys({ network, publicKey }: Owner) {
  if (network === 'mutinynet') return [liquidityJournalKey(network, shareAssets.elastic.slice(0, 64) + '0000', publicKey)]
  const prefix = liquidityPrefix + network + ':'
  return Object.keys(localStorage).filter(key => key.startsWith(prefix) && key.endsWith(':' + publicKey))
}

function heldInputs({ network, publicKey }: Owner, renewals: SavedRenewal[], replay: ReadonlyMap<string, PoolBatchReplayJournal>) {
  const claimed = new Set<string>()
  const wager = wagerJournalKey(network, publicKey)
  const add = (point: PoolOutpoint) => {
    if (!/^[0-9a-f]{64}$/.test(point.txid) || !Number.isSafeInteger(point.vout) || point.vout < 0) {
      throw new Error('Review the saved wallet inputs before funding.')
    }
    claimed.add(pointKey(point))
  }
  for (const renewal of renewals) {
    if (renewal.state !== 'pending' && !(renewal.state === 'aborted' && ambiguousReplay(replay.get(renewal.key), renewal))) continue
    for (const input of renewal.quote.inputs) add(input.outpoint)
  }
  for (const key of [wager, ...liquidityJournalKeys({ network, publicKey })]) {
    const raw = localStorage.getItem(key)
    if (!raw) continue
    const entry = JSON.parse(raw) as { stage: PoolBootstrapStage; cashRelease?: PoolBootstrapStage; descriptor?: { beacon?: { games: number } } }
    if (key === wager && entry.descriptor?.beacon && entry.descriptor.beacon.games !== 2) continue
    for (const stage of [entry.stage, entry.cashRelease]) {
      if (!stage || stage.confirmed === true) continue
      for (const input of stage.inputOutpoints) add(input)
    }
  }
  return (point: PoolOutpoint) => !claimed.has(pointKey(point))
}

// Competing tabs share the renewal store's short read/write transaction. The
// callback reads the current local journals and writes the entire first stage
// synchronously. Never hold this turn over signature, transport or index I/O.
// A failed IDB transaction cannot undo localStorage. Leave a saved stage for
// explicit recovery and do not send until transaction completion.
async function inputTurn<T>(owner: Owner, mode: IDBTransactionMode,
  run: (rows: SavedRenewal[], table: IDBObjectStore, replay: ReadonlyMap<string, PoolBatchReplayJournal>, replayTable: IDBObjectStore) => T,
  replayKey?: string): Promise<T> {
  const db = await database()
  // The key begins with JSON [publicKey,network,operatorUrl]. A URL alias
  // must not allow the same wallet to spend the same outpoint twice.
  const prefix = JSON.stringify([owner.publicKey, owner.network]).slice(0, -1) + ','
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, REPLAY], mode, { durability: 'strict' })
    const table = tx.objectStore(STORE), replayTable = tx.objectStore(REPLAY)
    const request = table.getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'))
    let result: T, error: unknown
    request.onsuccess = () => {
      const rows = request.result as SavedRenewal[], replay = new Map<string, PoolBatchReplayJournal>()
      const keys = new Set(rows.filter(row => row.state === 'aborted').map(row => row.key))
      if (replayKey !== undefined) keys.add(replayKey)
      const finish = () => {
        try { result = run(rows, table, replay, replayTable) }
        catch (cause) { error = cause; tx.abort() }
      }
      if (!keys.size) finish()
      let outstanding = keys.size
      for (const key of keys) {
        const get = replayTable.get(key)
        get.onsuccess = () => {
          if (get.result) replay.set(key, get.result.value ?? null)
          if (--outstanding === 0) finish()
        }
      }
    }
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(error ?? tx.error ?? new Error('Could not check reserved wallet inputs'))
  })
}

export function renewalSnapshot(context: FundedPoolContext) {
  const identity = fundedPoolContextKey(context)
  return inputTurn(context, 'readonly', (all, _, replay) => {
    const rows = all.filter(row => fundedPoolContextKey(row.context) === identity)
    return { rows, ambiguous: rows.filter(row => row.state === 'aborted' && ambiguousReplay(replay.get(row.key), row)) }
  })
}

export function availablePoolInputs(owner: Owner) {
  return inputTurn(owner, 'readonly', (rows, _, replay) => heldInputs(owner, rows, replay))
}

function checkInputs(owner: Owner, rows: SavedRenewal[], replay: ReadonlyMap<string, PoolBatchReplayJournal>, inputs: readonly PoolOutpoint[]) {
  if (!inputs.length || new Set(inputs.map(pointKey)).size !== inputs.length ||
      !inputs.every(heldInputs(owner, rows, replay))) throw new Error(conflict)
}

function sameRenewal(before: SavedRenewal, after: SavedRenewal) {
  return before.version === after.version && fundedPoolContextKey(before.context) === fundedPoolContextKey(after.context) &&
    JSON.stringify(before.quote) === JSON.stringify(after.quote)
}

function sameIntent(before: PoolInputRenewalJournal, after?: PoolInputRenewalJournal) {
  return after && before.proof === after.proof && JSON.stringify(before.message) === JSON.stringify(after.message)
}

const changedRenewal = 'Wallet renewal recovery cannot discard its saved intent or change its reservation'

function writeRenewal(record: SavedRenewal): Promise<boolean> {
  return inputTurn(record.context, 'readwrite', (rows, table, replay) => {
    const before = rows.find(row => row.key === record.key)
    if (record.key !== `${fundedPoolContextKey(record.context)}:${record.quote.id}`) throw new Error(changedRenewal)
    if (!before) {
      if (record.state !== 'pending') throw new Error(changedRenewal)
      checkInputs(record.context, rows, replay, record.quote.inputs.map(input => input.outpoint))
    } else if (!sameRenewal(before, record)) {
      throw new Error(changedRenewal)
    } else if (before.state !== 'pending') {
      if (record.state === 'aborted' && ambiguousReplay(replay.get(record.key), before)) return false
      if (JSON.stringify(before) !== JSON.stringify(record)) throw new Error(changedRenewal)
      return true
    }
    if (before?.journal && (!sameIntent(before.journal, record.journal) || !record.journal ||
      before.journal.registrationAttempted && !record.journal.registrationAttempted ||
      before.journal.intentId && before.journal.intentId !== record.journal.intentId ||
      before.journal.commitmentTxid && (before.journal.commitmentTxid !== record.journal.commitmentTxid || record.state === 'aborted'))) {
      throw new Error(changedRenewal)
    }
    const savedReplay = replay.get(record.key)
    if (record.state === 'aborted' && ambiguousReplay(savedReplay, record)) return false
    if (record.journal?.commitmentTxid) {
      const candidate = poolBatchFinalizationId(savedReplay, record.journal.intentId)
      if (candidate && candidate !== record.journal.commitmentTxid) throw new Error('Wallet renewal commitment differs from the saved finalization')
    }
    if (before?.journal?.registrationAttempted && record.state === 'pending' && !record.journal?.intentId) {
      throw new Error('Wallet renewal registration is already in progress. Resume the saved renewal.')
    }
    table.put(record)
    return true
  }, record.state === 'aborted' || record.journal?.commitmentTxid ? record.key : undefined)
}

export async function saveRenewal(record: SavedRenewal): Promise<void> {
  if (!await writeRenewal(record)) throw new Error('Batch reached finalization. Waiting for the index to verify your renewed coins.')
}

export function abandonRenewal(record: SavedRenewal): Promise<boolean> {
  return writeRenewal({ ...record, state: 'aborted' })
}

export function saveRenewalReplay(record: SavedRenewal, next: PoolBatchReplayJournal, expected: number | null): Promise<boolean> {
  return inputTurn(record.context, 'readwrite', (rows, _, replay, table) => {
    const owner = rows.find(row => row.key === record.key), original = record.journal
    if (!owner || !sameRenewal(owner, record) || owner.state !== 'pending' || !owner.journal?.registrationAttempted ||
      owner.journal.commitmentTxid || !sameIntent(owner.journal, original) || !original?.intentId ||
      owner.journal.intentId !== original.intentId || next.intentId !== original.intentId) return false
    const before = replay.get(record.key)
    if ((before?.revision ?? null) !== expected || next.version !== 1 || next.revision !== (expected ?? -1) + 1 ||
      next.events.length !== next.revision) return false
    if (before && (before.intentId !== next.intentId || before.events.length !== expected ||
      before.events.some((event, index) => JSON.stringify(event) !== JSON.stringify(next.events[index])))) return false
    table.put({ key: record.key, value: next })
    return true
  }, record.key)
}

export async function walletInputOwner(wallet: Wallet): Promise<Owner> {
  const network = wallet.network.name
  if (!network) throw new Error('Select the wallet network before funding.')
  return { network, publicKey: hex.encode(await wallet.identity.xOnlyPublicKey()) }
}

export function claimPoolInputs(owner: Owner, inputs: readonly PoolOutpoint[], persist: () => void) {
  return inputTurn(owner, 'readwrite', (rows, _, replay) => {
    checkInputs(owner, rows, replay, inputs)
    persist()
  })
}

// The first save of a newly signed order claims all inputs together.
// Its subsequent saves are already fenced by the exact original journal.
export function stageWriter(owner: Owner, persist: (stage: PoolBootstrapStage) => void) {
  let claimed = false
  return async (stage: PoolBootstrapStage) => {
    if (claimed) return persist(stage)
    await claimPoolInputs(owner, stage.inputOutpoints, () => persist(stage))
    claimed = true
  }
}
