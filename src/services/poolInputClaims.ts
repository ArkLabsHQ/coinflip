import type { Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { PoolBootstrapStage } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { PoolInputRenewalJournal } from 'arkade-coinflip/dist/pool-input-renewal.js'
import type { FundedPoolContext } from './fundedPoolJournal'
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
    const request = indexedDB.open(DATABASE, 2)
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

function heldInputs({ network, publicKey }: Owner, renewals: SavedRenewal[]) {
  const claimed = new Set<string>()
  const wager = 'coinflip:beacon-order:v1:' + network + ':' + publicKey
  const lane = wager + ':lane:'
  const transfer = 'coinflip:beacon-liquidity:v1:' + network + ':'
  const add = (point: PoolOutpoint) => {
    if (!/^[0-9a-f]{64}$/.test(point.txid) || !Number.isSafeInteger(point.vout) || point.vout < 0) {
      throw new Error('Review the saved wallet inputs before funding.')
    }
    claimed.add(pointKey(point))
  }
  for (const renewal of renewals) {
    if (renewal.state !== 'pending') continue
    for (const input of renewal.quote.inputs) add(input.outpoint)
  }
  for (const key of Object.keys(localStorage)) {
    const order = key === wager || (key.startsWith(lane) && !key.slice(lane.length).includes(':'))
    if (!order && !(key.startsWith(transfer) && key.endsWith(':' + publicKey))) continue
    const raw = localStorage.getItem(key)
    if (!raw) continue
    const entry = JSON.parse(raw) as { stage: PoolBootstrapStage; cashRelease?: PoolBootstrapStage; descriptor?: { beacon?: { games: number } } }
    if (order && entry.descriptor?.beacon && entry.descriptor.beacon.games !== 2) continue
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
  run: (rows: SavedRenewal[], table: IDBObjectStore) => T): Promise<T> {
  const db = await database()
  // The key begins with JSON [publicKey,network,operatorUrl]. A URL alias
  // must not allow the same wallet to spend the same outpoint twice.
  const prefix = JSON.stringify([owner.publicKey, owner.network]).slice(0, -1) + ','
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode), table = tx.objectStore(STORE)
    const request = table.getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'))
    let result: T, error: unknown
    request.onsuccess = () => {
      try { result = run(request.result, table) }
      catch (cause) { error = cause; tx.abort() }
    }
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(error ?? tx.error ?? new Error('Could not check reserved wallet inputs'))
  })
}

export function availablePoolInputs(owner: Owner) {
  return inputTurn(owner, 'readonly', rows => heldInputs(owner, rows))
}

function checkInputs(owner: Owner, rows: SavedRenewal[], inputs: readonly PoolOutpoint[]) {
  if (!inputs.length || new Set(inputs.map(pointKey)).size !== inputs.length ||
      !inputs.every(heldInputs(owner, rows))) throw new Error(conflict)
}

export function saveRenewal(record: SavedRenewal) {
  return inputTurn(record.context, 'readwrite', (rows, table) => {
    const before = rows.find(row => row.key === record.key)
    if (!before && record.state === 'pending') checkInputs(record.context, rows, record.quote.inputs.map(input => input.outpoint))
    if (before && (before.state === 'confirmed' && record.state !== 'confirmed' || before.state === 'aborted' && record.state === 'pending' || before.journal && (!record.journal ||
      before.journal.proof !== record.journal.proof || JSON.stringify(before.journal.message) !== JSON.stringify(record.journal.message) ||
      before.journal.registrationAttempted && !record.journal.registrationAttempted ||
      before.journal.intentId && before.journal.intentId !== record.journal.intentId ||
      before.journal.commitmentTxid && (before.journal.commitmentTxid !== record.journal.commitmentTxid || record.state === 'aborted')))) {
      throw new Error('Wallet renewal recovery cannot discard its saved intent')
    }
    if (before?.journal?.registrationAttempted && record.state === 'pending' && !record.journal?.intentId) {
      throw new Error('Wallet renewal registration is already in progress. Resume the saved renewal.')
    }
    table.put(record)
  })
}

export async function walletInputOwner(wallet: Wallet): Promise<Owner> {
  const network = wallet.network.name
  if (!network) throw new Error('Select the wallet network before funding.')
  return { network, publicKey: hex.encode(await wallet.identity.xOnlyPublicKey()) }
}

export function claimPoolInputs(owner: Owner, inputs: readonly PoolOutpoint[], persist: () => void) {
  return inputTurn(owner, 'readwrite', rows => {
    checkInputs(owner, rows, inputs)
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
