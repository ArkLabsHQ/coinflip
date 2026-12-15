<template>
  <section v-if="head || retired" class="casino-ledger pool-performance" aria-label="Pool performance">
    <header class="casino-section-heading">
      <div>
        <h2>Pool performance</h2>
        <p>{{ evidence?.gameSnapshots ? 'Combined results across all four game vaults and the treasury.' : 'Settled games and liquidity transfers since the pool opened.' }}</p>
      </div>
    </header>

    <p v-if="!retired && loading" class="casino-empty" role="status">Reading pool history…</p>
    <div v-else-if="!retired && failed" class="activity-unavailable" role="status">
      <p>Pool history is unavailable or still syncing.</p>
      <button type="button" class="casino-secondary" @click="retry++">Retry history</button>
    </div>
    <template v-else-if="report">
      <section v-if="price" class="pool-price" aria-label="Share value">
        <div>
          <h3>Value per share</h3>
          <strong>{{ displayPrice(price.currentMicrosats) }} <small>{{ price.currentMicrosats === 1_000_000n ? 'sat' : 'sats' }}</small></strong>
        </div>
        <div>
          <p>Since opening</p>
          <strong :class="resultColor(String(price.direction))">{{ displayChange(price) }}</strong>
        </div>
        <p>One share started at {{ displayPrice(price.openingMicrosats) }} {{ price.openingMicrosats === 1_000_000n ? 'sat' : 'sats' }}. Prices exclude pending stakes. A fee applies when you withdraw.</p>
      </section>
      <div class="performance-grid">
        <dl class="performance-result">
          <div>
            <dt>Game profit or loss</dt>
            <dd :class="resultColor(report.gamePnlSats)">{{ signed(report.gamePnlSats) }} <small>sats</small></dd>
          </div>
          <div><dt>Settled stakes</dt><dd>{{ sats(report.stakedSats) }}</dd></div>
          <div><dt>Paid to players</dt><dd>{{ sats(report.paidSats) }}</dd></div>
          <div><dt>Pending player stakes</dt><dd>{{ sats(report.lockedStakeSats) }}</dd></div>
        </dl>
        <dl class="performance-transfers">
          <div><dt>Opening equity</dt><dd>{{ sats(report.initialSats) }}</dd></div>
          <div><dt>Deposits</dt><dd>{{ sats(report.depositsSats) }}</dd></div>
          <div><dt>Paid on withdrawals</dt><dd>{{ sats(report.withdrawalsSats) }}</dd></div>
          <div><dt>Fees kept by pool</dt><dd>{{ sats(report.feesSats) }}</dd></div>
        </dl>
      </div>
      <template v-if="retired">
        <h3>Final withdrawal</h3>
        <p class="casino-muted">Your browser verified the withdrawal and share burn with Arkade. The payout is included in total withdrawals.</p>
        <dl class="activity-details">
          <div><dt>Final payout</dt><dd>{{ sats(retired.finalWithdrawalSats) }}</dd></div>
          <div><dt>Pool equity</dt><dd>{{ sats(retired.equitySats) }}</dd></div>
          <div><dt>Shares left</dt><dd>{{ retired.supply }}</dd></div>
          <div><dt>Transaction ID</dt><dd><code>{{ retired.burnTxid }}</code></dd></div>
        </dl>
      </template>
    </template>
    <template v-if="!retired && activity">
      <PoolIndexCheck v-if="evidence" :evidence="evidence" :activity="activity" />
      <h3>Recent pool activity</h3>
      <p v-if="!activity.events.length" class="casino-empty">No pool activity yet.</p>
      <div v-else class="activity-entries">
        <details v-for="event in activity.events.slice(0, visible)" :key="event.txid">
          <summary>
            <span>
              <strong>{{ labels[event.kind] }}</strong>
              <small>{{ event.round !== undefined ? 'Round ' + amount.format(event.round) + ' · ' : '' }}{{ event.txid.slice(0, 8) }}…</small>
            </span>
            <span class="activity-amount" :class="event.kind === 'settlement' ? resultColor(event.amountSats) : undefined">
              {{ event.kind === 'settlement' ? signed(event.amountSats) + ' sats' : event.kind === 'renewal' ? '—' : sats(event.amountSats) }}
            </span>
          </summary>
          <dl class="activity-details">
            <template v-if="event.kind === 'settlement'">
              <div><dt>Stakes</dt><dd>{{ sats(event.stakeSats) }}</dd></div>
              <div><dt>Payouts</dt><dd>{{ sats(event.payoutSats) }}</dd></div>
            </template>
            <div v-if="(event.kind === 'deposit' || event.kind === 'withdrawal') && event.stakeSats !== '0'">
              <dt>Stakes admitted together</dt><dd>{{ sats(event.stakeSats) }}</dd>
            </div>
            <div v-if="event.kind === 'deposit' || event.kind === 'withdrawal'">
              <dt>Fee kept by pool</dt><dd>{{ sats(event.feeSats) }}</dd>
            </div>
            <div><dt>Transaction ID</dt><dd><code>{{ event.txid }}</code></dd></div>
          </dl>
        </details>
        <button v-if="visible < activity.events.length" type="button" class="casino-secondary activity-more"
          @click="visible += pageSize">Show older activity</button>
      </div>
    </template>
  </section>
</template>

<script lang="ts">
import type { PoolActivityReport as Activity } from 'arkade-coinflip/dist/pool-activity.js'

// Keep one reconciled report for a return visit in this document.
let cached: { url: string; vault?: string; nav: number; supply: bigint; report: Activity } | undefined
</script>

<script setup lang="ts">
import { arcadeApi } from '@/services/arcadeLane'
import { guestRequest } from '@/services/guestRequest'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { POOL_SHARE_UNITS_PER_SAT } from 'arkade-coinflip'
import { assertVaultActivityTotals, vaultSharePerformance, type TokenVaultActivityTotals } from '@arkade-os/spellbook/token-vault'
import type { PoolEvidence, RetiredPoolActivity } from '@/services/poolCheck'
import PoolIndexCheck from './PoolIndexCheck.vue'

const props = defineProps<{ head?: string; navSats?: number; supply?: bigint; evidence?: PoolEvidence; retired?: RetiredPoolActivity }>()
const amount = new Intl.NumberFormat()
const pageSize = 6
const labels = {
  seed: 'Pool opened',
  deposit: 'Deposit',
  withdrawal: 'Withdrawal paid',
  admission: 'Stakes accepted',
  settlement: 'Game settlement',
  renewal: 'Pool renewed',
} as const
const totals = ['initialSats', 'depositsSats', 'withdrawalsSats', 'feesSats', 'stakedSats', 'paidSats', 'gamePnlSats', 'lockedStakeSats'] as const
type ActivityEvent = Activity['events'][number]
const activity = shallowRef<Activity>()
const report = computed(() => props.retired ?? activity.value)
const price = computed(() => {
  const snapshot = activity.value
  if (!snapshot || !props.navSats || !props.supply || snapshot.supply !== String(props.supply)) return
  return vaultSharePerformance(
    { navSats: BigInt(snapshot.initialSats), supply: BigInt(snapshot.initialSupply) },
    { navSats: BigInt(props.navSats), supply: props.supply }, POOL_SHARE_UNITS_PER_SAT,
  )
})
const decimal = amount.formatToParts(1.5).find(part => part.type === 'decimal')?.value ?? '.'
function fixed(units: bigint, places: number) {
  const scale = 10n ** BigInt(places)
  const fraction = (units % scale).toString().padStart(places, '0').replace(/0+$/, '')
  return amount.format(units / scale) + (fraction ? decimal + fraction : '')
}
function displayPrice(microsats: bigint) {
  return microsats === 0n ? '<' + fixed(1n, 6) : fixed(microsats, 6)
}
function displayChange({ direction, changePpm }: ReturnType<typeof vaultSharePerformance>) {
  if (!direction) return '0%'
  if (!changePpm) return (direction > 0 ? 'Up' : 'Down') + ' <' + fixed(1n, 4) + '%'
  return (direction > 0 ? '+' : '−') + fixed(changePpm * BigInt(direction), 4) + '%'
}
const retry = ref(0)
const failed = ref(false)
const loading = ref(true)
const visible = ref(pageSize)
const sats = (value: string) => amount.format(BigInt(value)) + ' sats'
const signed = (value: string) => (BigInt(value) > 0n ? '+' : '') + amount.format(BigInt(value))
const resultColor = (value: string) => BigInt(value) > 0n ? 'is-profit' : BigInt(value) < 0n ? 'is-loss' : undefined

function isAmount(value: unknown, allowNegative = false): value is string {
  return typeof value === 'string' && (allowNegative ? /^-?\d{1,32}$/ : /^\d{1,32}$/).test(value)
}

function isEvent(value: unknown): value is ActivityEvent {
  const row = value as Partial<ActivityEvent> | null
  return !!row && typeof row.txid === 'string' && /^[a-f0-9]{64}$/.test(row.txid) &&
    typeof row.kind === 'string' && Object.hasOwn(labels, row.kind) &&
    isAmount(row.amountSats, row.kind === 'settlement') && isAmount(row.feeSats) &&
    isAmount(row.stakeSats) && isAmount(row.payoutSats) &&
    (row.round === undefined || (Number.isSafeInteger(row.round) && row.round > 0))
}

function isActivity(value: unknown): value is Activity {
  const data = value as Partial<Activity> | null
  return !!data && typeof data.head === 'string' && /^[a-f0-9]{64}$/.test(data.head) &&
    (data.siblingHead === undefined || (typeof data.siblingHead === 'string' && /^[a-f0-9]{64}$/.test(data.siblingHead))) &&
    (data.gameHeads === undefined || (Array.isArray(data.gameHeads) && data.gameHeads.length === 4 &&
      data.gameHeads.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)))) &&
    isAmount(data.initialSupply) && BigInt(data.initialSupply) > 0n &&
    isAmount(data.supply) && BigInt(data.supply) > 0n && totals.every(key => isAmount(data[key], key === 'gamePnlSats')) &&
    Array.isArray(data.events) && data.events.length <= 60 && data.events.every(isEvent)
}

const historyUrl = arcadeApi + '/api/beacon/activity'
const retryDelays = [400, 1000, 4000, 10_000]
type HistoryRead = { data: unknown } | { transient: boolean }

async function readHistory(signal: AbortSignal): Promise<HistoryRead> {
  let response: Response
  try { response = await guestRequest(historyUrl, signal) }
  catch { return { transient: true } }
  if (!response.ok) return { transient: [502, 503, 504].includes(response.status) }
  try { return { data: await response.json() } }
  catch { return { transient: false } }
}

// On a cold visit, start with the snapshot read. On a return visit, wait for
// the fresh snapshot to determine whether there is anything to fetch.
const first = new AbortController()
let initial = props.retired || props.head || cached?.url === historyUrl ? undefined : readHistory(first.signal)
onScopeDispose(() => first.abort())

const vaultId = () => props.evidence?.descriptor.controlAssetId
const peerHeads = () => JSON.stringify([props.evidence?.peerSnapshot?.outpoint.txid, props.evidence?.gameSnapshots?.map(s => s.outpoint.txid)])
const reportHeads = (report: Activity) => JSON.stringify([report.siblingHead, report.gameHeads])
watch([() => props.head, peerHeads, () => props.navSats, () => props.supply, vaultId, retry], ([head, peers, nav, supply, vault, revision], _, cleanup) => {
  activity.value = undefined
  failed.value = false
  loading.value = true
  visible.value = pageSize
  if (!head || nav === undefined || supply === undefined) return
  if (cached?.url === historyUrl && cached.vault === vault && cached.report.head === head && reportHeads(cached.report) === peers &&
      cached.nav === nav && cached.supply === supply) {
    activity.value = cached.report
    loading.value = false
    return
  }

  const started = initial
  initial = undefined
  const controller = started ? first : new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let queuedAttempt: number | undefined
  const current = () => !controller.signal.aborted && props.head === head && peerHeads() === peers && props.navSats === nav &&
    props.supply === supply && vaultId() === vault && retry.value === revision

  const load = async (attempt: number, preloaded?: Promise<HistoryRead>) => {
    const result = await (preloaded ?? readHistory(controller.signal))
    if (!current()) return
    const report = 'data' in result && isActivity(result.data) ? result.data : undefined
    if (report?.head === head && reportHeads(report) === peers) {
      try {
        if (!Number.isSafeInteger(nav) || report.supply !== String(supply) ||
            ((report.siblingHead || report.gameHeads) && report.equitySats !== String(nav))) throw new Error('Pool history has changed')
        const amounts = Object.fromEntries(totals.map(key => [key, BigInt(report[key])])) as TokenVaultActivityTotals
        assertVaultActivityTotals(amounts, BigInt(nav))
        cached = { url: historyUrl, vault, nav, supply, report }
        activity.value = report
        failed.value = false
        loading.value = false
        return
      } catch { /* Leave a malformed or unreconciled report unavailable. */ }
    }
    failed.value = true
    loading.value = false
    const transient = 'transient' in result ? result.transient : report && (report.head !== head || reportHeads(report) !== peers)
    if (transient && attempt < retryDelays.length) {
      queuedAttempt = attempt + 1
      if (!document.hidden) timer = setTimeout(runQueued, retryDelays[attempt])
    }
  }
  const runQueued = () => {
    timer = undefined
    if (!current() || document.hidden || queuedAttempt === undefined) return
    const attempt = queuedAttempt
    queuedAttempt = undefined
    void load(attempt)
  }
  const visibilityChanged = () => {
    if (document.hidden) {
      clearTimeout(timer)
      timer = undefined
    } else if (timer === undefined) runQueued()
  }
  document.addEventListener('visibilitychange', visibilityChanged)
  cleanup(() => {
    controller.abort()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', visibilityChanged)
  })
  void load(0, started)
}, { immediate: true })
</script>

<style scoped>
.performance-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 12px;
  margin-top: 14px;
}
.performance-grid dl {
  display: grid;
  align-content: start;
  margin: 0;
  padding: 14px 18px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.performance-grid dl > div {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 2px 8px;
  padding-block: 7px;
}
.performance-grid dt, .activity-details dt, .activity-entries small, .performance-result small {
  color: var(--muted);
  font-size: .86rem;
}
.performance-grid dd, .activity-details dd { margin: 0; overflow-wrap: anywhere; }
.performance-grid dd, .activity-amount { font-variant-numeric: tabular-nums; }
.performance-result > div:first-child {
  display: grid;
  padding-bottom: 12px;
  margin-bottom: 5px;
  border-bottom: 1px solid var(--line);
}
.performance-result > div:first-child dd { font-size: clamp(1.7rem, 5vw, 2.45rem); font-weight: 650; }
.is-profit { color: var(--green-lit); }
.is-loss { color: #ff9aab; }
.pool-performance h3 { margin: 21px 0 7px; font-size: 1.03rem; font-weight: 650; }
.pool-price { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 26px; padding: 14px 0 2px; }
.pool-price h3, .pool-price p, .pool-price small { margin: 0; color: var(--muted); font-size: .86rem; font-weight: 450; }
.pool-price strong { display: block; font-size: 1.15rem; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.pool-price > p { flex-basis: 100%; }
.activity-entries { border-top: 1px solid var(--line); }
.activity-entries details { border-bottom: 1px solid var(--line); }
.activity-entries summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, auto) auto;
  align-items: center;
  gap: 9px;
  list-style: none;
  cursor: pointer;
  padding: 11px 8px;
}
.activity-entries summary:hover { background: var(--surface); }
.activity-entries summary::-webkit-details-marker { display: none; }
.activity-entries summary::after { content: '+'; color: var(--brass); }
.activity-entries details[open] summary::after { content: '−'; }
.activity-entries small { display: block; }
.activity-amount { text-align: right; overflow-wrap: anywhere; }
.activity-details { display: grid; gap: 8px; margin: 0; padding: 4px 8px 13px; }
.activity-details > div { display: grid; grid-template-columns: minmax(100px, 1fr) minmax(0, 4fr); gap: 8px; }
.activity-details code { user-select: all; }
.activity-more { margin-top: 12px; }
.activity-unavailable { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding-block: 12px; }
.activity-unavailable p { margin: 0; color: var(--muted); }
@media (max-width: 700px) {
  .performance-grid { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .performance-grid dl { padding: 10px 14px; }
  .activity-details > div { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
</style>
