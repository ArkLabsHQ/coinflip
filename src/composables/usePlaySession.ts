import { computed, shallowReactive, type Ref } from 'vue'

// Keep one entry per completed play in this tab. A reset discards the amounts
// but keeps the IDs so restoring a ticket cannot count it a second time.
type Ledger = Map<string, number | null>
type Settlement = { orderTxid: string; stakeSats: number; payoutSats: number }
const sessions = new Map<string, Ledger>()
const storageKey = (key: string) => 'coinflip:play-session:v1:' + key

function ledger(key: string) {
  const cached = sessions.get(key)
  if (cached) return cached
  const entries: Ledger = new Map()
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(storageKey(key)) ?? '[]')
    if (Array.isArray(saved)) {
      for (const row of saved) {
        if (Array.isArray(row) && typeof row[0] === 'string' && (row[1] === null || Number.isSafeInteger(row[1]))) {
          entries.set(row[0], row[1])
        }
      }
    }
  } catch { /* Start in memory if this tab cannot read its session. */ }
  const plays = shallowReactive(entries)
  sessions.set(key, plays)
  return plays
}

function save(key: string, plays: Ledger) {
  try { sessionStorage.setItem(storageKey(key), JSON.stringify([...plays])) }
  catch { /* Keep tracking in memory if storage is unavailable or full. */ }
}

function record(key: string, id: string, stake: number, payout: number) {
  if (!id || !Number.isSafeInteger(stake) || stake <= 0 || !Number.isSafeInteger(payout) || payout < 0) return false
  const plays = ledger(key)
  if (plays.has(id)) return false
  plays.set(id, payout - stake)
  save(key, plays)
  return true
}

function summary(plays?: Ledger) {
  const stats = { net: 0, rounds: 0, wins: 0, losses: 0, streak: 0 }
  if (!plays) return stats
  for (const delta of plays.values()) {
    if (delta === null) continue
    stats.rounds++
    stats.net += delta
    if (delta > 0) {
      stats.wins++
      stats.streak = Math.max(0, stats.streak) + 1
    } else if (delta < 0) {
      stats.losses++
      stats.streak = Math.min(0, stats.streak) - 1
    } else stats.streak = 0
  }
  return stats
}

/** Call only with settled wager receipts and verified practice results. */
export function usePlaySession(owner: Readonly<Ref<string | null>>) {
  const live = computed(() => summary(owner.value ? ledger('live:' + owner.value) : undefined))
  const practice = computed(() => summary(ledger('practice')))

  function recordLive(player: string, receipt: Settlement) {
    return !!player && record('live:' + player, receipt.orderTxid, receipt.stakeSats, receipt.payoutSats)
  }

  function recordPractice(id: string, stake: number, payout: number) {
    return record('practice', id, stake, payout)
  }

  function reset(isPractice: boolean) {
    if (!isPractice && !owner.value) return
    const key = isPractice ? 'practice' : 'live:' + owner.value
    const plays = ledger(key)
    for (const id of plays.keys()) plays.set(id, null)
    save(key, plays)
  }

  return { live, practice, recordLive, recordPractice, reset }
}
