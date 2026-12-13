import Database from 'better-sqlite3'
import { BEACON_SCHEMA, SQLiteBeaconReceipts } from 'arkade-coinflip-server'

function fixture() {
  const db = new Database(':memory:')
  db.exec(BEACON_SCHEMA)
  const sql = {
    run: async (query: string, values: unknown[] = []) => { db.prepare(query).run(...values) },
    get: async <T>(query: string, values: unknown[] = []) => db.prepare(query).get(...values) as T | undefined,
    all: async <T>(query: string, values: unknown[] = []) => db.prepare(query).all(...values) as T[],
  }
  return { db, store: () => new SQLiteBeaconReceipts(sql).keeperFinalizations }
}

function intent(n: number) {
  return { txid: n.toString(16).padStart(64, '0'), arkTx: 'YXJr', checkpoints: ['Y2hlY2tB', 'Y2hlY2tC'] }
}

describe('keeper finalization journal', () => {
  let db: Database.Database, store: ReturnType<typeof fixture>['store']
  beforeEach(() => { ({ db, store } = fixture()) })
  afterEach(() => { db.close() })

  it('uses the original transaction and signed checkpoints after the repository is reopened', async () => {
    const original = intent(1)
    const signed = ['c2lnbmVkQQ==', 'c2lnbmVkQg==']
    await store().prepare(original)
    await store().accept(original, signed)
    // The full schema can be applied on an existing lane as it is reopened.
    db.exec(BEACON_SCHEMA)
    const reopened = store()
    expect(await reopened.prepare(original)).toBe('signed')
    await reopened.accept(original, signed)
    await expect(reopened.page(0, 10)).resolves.toEqual([{ sequence: 1, intent: { ...original, signed } }])
    await expect(reopened.prepare({ ...original, arkTx: 'ZGlmZmVyZW50' })).rejects.toThrow('journal intent changed')
    await expect(reopened.accept({ ...original, checkpoints: [...original.checkpoints].reverse() }, signed))
      .rejects.toThrow('journal checkpoints changed')
    await expect(reopened.accept(original, [...signed].reverse())).rejects.toThrow('journal checkpoints changed')
    await expect(reopened.accept(intent(2), signed)).rejects.toThrow('journal checkpoints changed')
    await expect(reopened.page(0, 10)).resolves.toEqual([{ sequence: 1, intent: { ...original, signed } }])
  })

  it('removes only the exact stage and never removes a promotion through a stale read', async () => {
    const original = intent(1)
    const signed = ['c2lnbmVkQQ==', 'c2lnbmVkQg==']
    await store().prepare(original)
    const read = (await store().page(0, 1))[0].intent
    await store().accept(original, signed)
    await store().remove(read)
    await store().remove({ ...original, signed: [...signed].reverse() })
    await store().remove({ ...original, checkpoints: [...original.checkpoints].reverse(), signed })
    await expect(store().page(0, 1)).resolves.toEqual([{ sequence: 1, intent: { ...original, signed } }])
    await store().remove({ ...original, signed })
    await expect(store().page(0, 1)).resolves.toEqual([])
  })

  it('paginates in insertion order, skips damaged rows and advances over a removed cursor', async () => {
    const first = intent(3), second = intent(1), third = intent(2)
    await store().prepare(first)
    const insert = db.prepare('INSERT INTO beacon_finalizations (txid, ark_tx, checkpoints_json, signed_json) VALUES (?, ?, ?, ?)')
    insert.run(intent(4).txid, first.arkTx, 'broken JSON', null)
    insert.run(intent(5).txid, first.arkTx, '[1,2]', null)
    insert.run(intent(6).txid, first.arkTx, JSON.stringify(first.checkpoints), '["c2lnbmVkQQ=="]')
    insert.run(intent(7).txid, Buffer.from(first.arkTx), JSON.stringify(first.checkpoints), null)
    await store().prepare(second)
    await store().prepare(third)
    const a = (await store().page(0, 1))[0]
    expect(a.intent).toEqual(first)
    await store().remove(a.intent)
    const b = (await store().page(a.sequence, 1))[0]
    const c = (await store().page(b.sequence, 1))[0]
    expect(b.intent).toEqual(second)
    expect(c.intent).toEqual(third)
    expect(c.sequence).toBeGreaterThan(b.sequence)
    await expect(store().page(c.sequence, 1)).resolves.toEqual([])
    await store().remove(c.intent)
    await store().prepare(first)
    expect((await store().page(c.sequence, 1))[0].intent).toEqual(first)
  })

  it('keeps bounded scans independent of other scopes and later submissions', async () => {
    const keeper = store()
    const wager = keeper.scoped('wager')
    const liquidity = keeper.scoped('liquidity')
    await expect(wager.horizon()).resolves.toBe(0)
    await keeper.prepare(intent(1))
    await wager.prepare(intent(2))
    await liquidity.prepare(intent(3))
    await wager.prepare(intent(4))
    const through = await wager.horizon()
    await wager.prepare(intent(5))
    await keeper.prepare(intent(6))

    const [first] = await wager.page(0, 1, through)
    expect(first.intent).toEqual(intent(2))
    expect(await wager.page(first.sequence, 8, through)).toEqual([{ sequence: through, intent: intent(4) }])
    expect(await wager.page(through, 8, through)).toEqual([])
    expect((await wager.page(through, 8)).map(row => row.intent)).toEqual([intent(5)])
    expect((await keeper.page(0, 8)).map(row => row.intent)).toEqual([intent(1), intent(6)])
    expect((await liquidity.page(0, 8)).map(row => row.intent)).toEqual([intent(3)])
    await expect(liquidity.page(0, 1, Infinity)).rejects.toThrow('journal cursor')
  })

  it('keeps each transaction in its first scope and scopes mutations', async () => {
    const keeper = store()
    const wager = keeper.scoped('wager')
    const original = intent(1)
    const signed = ['c2lnbmVkQQ==', 'c2lnbmVkQg==']
    await wager.prepare(original)
    await expect(keeper.prepare(original)).rejects.toThrow('journal intent changed')
    await expect(keeper.accept(original, signed)).rejects.toThrow('journal checkpoints changed')
    await keeper.remove(original)
    await expect(wager.prepare(original)).resolves.toBe('pending')
    await wager.accept(original, signed)
    await keeper.remove({ ...original, signed })
    await expect(wager.prepare(original)).resolves.toBe('signed')
    await expect(keeper.page(0, 8)).resolves.toEqual([])
  })

  it('rejects malformed or incomplete writes without disclosing their bytes', async () => {
    const original = intent(1), malformed = 'private transaction data'
    await expect(store().prepare({ ...original, arkTx: malformed }))
      .rejects.toThrow(/^Invalid keeper transaction journal intent$/)
    await expect(store().prepare({ ...original, checkpoints: [] })).rejects.toThrow('Invalid keeper transaction journal intent')
    await store().prepare(original)
    await expect(store().accept(original, ['c2lnbmVkQQ=='])).rejects.toThrow('Invalid keeper transaction journal checkpoints')
    await expect(store().page(0, 1)).resolves.toEqual([{ sequence: 1, intent: original }])
  })
})
