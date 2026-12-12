const limit = 12
const orderIdLength = 64
const maxRecordLength = 1 + limit * (orderIdLength + 3)
const orderId = /^[a-f0-9]{64}$/

export function wagerHistoryKey(orderKey: string): string {
  return 'coinflip:wager-history:v1:' + orderKey
}

function isOrderId(value: unknown): value is string {
  return typeof value === 'string' && value.length === orderIdLength && orderId.test(value)
}

function readOrders(storage: Storage, key: string): string[] | undefined {
  const raw = storage.getItem(key)
  if (raw === null) return []
  if (raw.length > maxRecordLength) return
  const orders: unknown = JSON.parse(raw)
  if (!Array.isArray(orders) || orders.length > limit ||
      !orders.every(isOrderId) || new Set(orders).size !== orders.length) return
  return orders
}

export function readWagerHistory(key: string): string[] {
  try { return readOrders(localStorage, wagerHistoryKey(key)) ?? [] }
  catch { return [] }
}

export function rememberWager(key: string, orderTxid: string): boolean {
  if (!isOrderId(orderTxid)) return false
  try {
    const storage = localStorage
    const historyKey = wagerHistoryKey(key)
    const orders = readOrders(storage, historyKey)
    if (!orders) return false
    if (orders[0] !== orderTxid) {
      storage.setItem(historyKey, JSON.stringify([orderTxid, ...orders.filter(id => id !== orderTxid)].slice(0, limit)))
    }
    return true
  } catch { return false }
}
