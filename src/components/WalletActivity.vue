<template>
  <section class="activity-section" aria-label="Wallet activity">
    <div class="activity-heading">
      <h2>Activity</h2>
      <button type="button" class="refresh" :disabled="status === 'loading' || checking" @click="retryHistory">Refresh</button>
    </div>
    <p v-if="status === 'error'" role="status">Couldn’t refresh your history. Check your connection and try again.</p>
    <p v-else-if="!rows.length" role="status">{{ status === 'loading' ? 'Loading activity…' : 'No activity yet' }}</p>
    <template v-if="rows.length">
      <p v-if="checking" role="status">Checking games and pool transfers…</p>
      <p v-else-if="failed" role="status">Game and pool details are unavailable. Wallet amounts are still shown.</p>
      <details v-for="{ act, amount, detail, label, ids } in rows" :key="act.id" :data-activity="detail?.kind || 'transfer'">
        <summary>
          <div class="activity-symbol" :class="{ credit: amount > 0 }">
            <GameIcon v-if="detail?.game" :game="detail.game" />
            <svg v-else-if="detail" viewBox="0 0 24 24" aria-hidden="true">
              <ellipse cx="9" cy="7" rx="6.5" ry="3"/><path d="M2.5 7v9c0 2 3 3 6.5 3M2.5 11.5c0 1.8 3 3 6.5 3M15.5 7v2"/>
              <circle cx="16" cy="16" r="5.5"/><path d="M14 16h4m-2-2v4"/>
            </svg>
            <svg v-else viewBox="0 0 24 24" aria-hidden="true">
              <path :d="amount < 0 ? 'M5 19 19 5M6 5h13v13' : 'M19 5 5 19M18 19H5V6'" />
            </svg>
          </div>
          <div class="meta">
            <strong>{{ label }}</strong>
            <span>{{ timeLabel(act.createdAt) }}</span>
          </div>
          <div class="amount">
            <strong :class="{ credit: amount > 0 }">{{ amount > 0 ? '+' : '' }}{{ amount.toLocaleString() }} <small>sats</small></strong>
            <span :class="{ waiting: detail ? detail.outcome === 'pending' : !act.settled }">{{ statusLabel(act, detail) }}</span>
          </div>
        </summary>
        <div class="details">
          <span v-if="detail?.partial">
            {{ formatShares(detail.partial.burnShares) }} shares redeemed · {{ formatShares(detail.partial.returnedShares) }} shares returned
          </span>
          <span>{{ new Date(act.createdAt).toLocaleString() }} · {{ act.settled ? 'Settled on Arkade' : 'Arkade settlement pending' }}</span>
          <div v-for="id in ids" :key="id" class="tx">
            <button type="button" :title="id" :aria-label="'Copy transaction ID ' + id" @click="$emit('copy', id)">
              {{ id.slice(0, 10) }}…{{ id.slice(-8) }}
            </button>
            <a v-if="explorerTxUrl(id, network)" :href="explorerTxUrl(id, network) || undefined" target="_blank" rel="noopener noreferrer">Explorer ↗</a>
          </div>
        </div>
      </details>
      <button v-if="history.length > limit" type="button" class="more" @click="limit += pageSize">Show older activity</button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import type { Activity, Wallet } from '@arkade-os/sdk'
import type { activityPages, WalletActivityDetails } from '@/services/walletActivity'
import { walletActivityRows } from '@/services/walletActivityRows'
import { withTimeout } from '@/utils/withTimeout'
import { explorerTxUrl } from '@/utils/explorerUrl'
import { formatShares } from '@/utils/formatShares'
import GameIcon from './arcade/GameIcon.vue'

const props = defineProps<{ wallet: Wallet | null; history: Activity[]; network: string | null; status: string }>()
const emit = defineEmits<{ retry: []; copy: [id: string] }>()
const HISTORY_RETRY_DELAY_MS = 600
const pageSize = 24
const limit = ref(pageSize)
const visible = computed(() => props.history.slice(0, limit.value))
const checking = ref(false)
const failed = ref(false)
const details = shallowRef<ReadonlyMap<string, WalletActivityDetails>>(new Map())

let retriedHistory = false
let retryTimer: ReturnType<typeof setTimeout> | undefined
function cancelHistoryRetry() {
  clearTimeout(retryTimer)
  retryTimer = undefined
}
function retryHistory() {
  cancelHistoryRetry()
  retriedHistory = true
  emit('retry')
}

watch([() => props.wallet, () => props.status, () => props.history.length], ([wallet, status, count], previous, cleanup) => {
  const switched = wallet !== previous?.[0]
  if (switched || status === 'ready' || count) retriedHistory = false
  if (!wallet || status !== 'error' || count || retriedHistory) return
  // An error still visible during a wallet switch belongs to the old wallet.
  if (switched && previous?.[1] === 'error') return
  retryTimer = setTimeout(() => {
    if (props.wallet === wallet && props.status === 'error' && !props.history.length && !retriedHistory) retryHistory()
  }, HISTORY_RETRY_DELAY_MS)
  cleanup(cancelHistoryRetry)
}, { immediate: true })

let readPage: ReturnType<typeof activityPages> | undefined
watch([() => props.wallet, () => props.history], () => { readPage = undefined }, { flush: 'sync' })
watch(() => props.wallet, () => { limit.value = pageSize; details.value = new Map() }, { flush: 'sync' })
watch([() => props.wallet, visible], async ([wallet, history], _, cleanup) => {
  const request = new AbortController()
  cleanup(() => request.abort())
  checking.value = !!wallet && history.length > 0
  failed.value = false
  if (!wallet || !history.length) return
  try {
    const { activityPages } = await import('@/services/walletActivity')
    request.signal.throwIfAborted()
    readPage ??= activityPages(wallet, props.history)
    const result = await withTimeout(readPage(history.length, request.signal), 30_000, 'Check wallet activity')
    if (!request.signal.aborted) details.value = result
  } catch {
    if (!request.signal.aborted) failed.value = true
  } finally {
    if (!request.signal.aborted) {
      checking.value = false
      request.abort()
    }
  }
}, { immediate: true })

const rows = computed(() => walletActivityRows(visible.value, details.value).map(({ act, detail }) => {
  const label = detail?.label || act.intent?.label || (act.intent?.kind === 'boarding' ? 'On-chain deposit' :
    act.amount > 0 ? 'Received' : act.amount < 0 ? 'Sent' : 'Wallet transfer')
  const ids = [...new Set(act.txs.map(tx => tx.key.arkTxid || tx.key.commitmentTxid || tx.key.boardingTxid).filter(Boolean))]
  return { act, amount: act.amount, detail, label, ids }
}))

function statusLabel(act: Activity, detail?: WalletActivityDetails) {
  if (detail?.outcome === 'pending') return 'In progress'
  if (detail?.kind === 'wager' && detail.outcome) return { won: 'Won', lost: 'Lost', refunded: 'Refunded' }[detail.outcome]
  if (detail?.kind === 'pool-deposit' || detail?.kind === 'pool-withdrawal') return 'Verified'
  if (detail?.kind === 'payout') return 'Paid'
  if (detail?.kind === 'refund') return 'Refunded'
  return act.settled ? 'Settled' : 'Pending'
}
function timeLabel(value: number) {
  const date = new Date(value)
  const today = new Date().toDateString() === date.toDateString()
  return today ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) :
    date.toLocaleDateString([], { day: 'numeric', month: 'short' })
}
</script>

<style scoped>
.activity-heading, .tx { display: flex; justify-content: space-between; align-items: center; gap: .5rem; }
h2 { font-size: 1.25rem; margin: 0; }
button, a { color: var(--gold); border: 0; background: transparent; padding: 0; font: inherit; font-size: .9rem; font-weight: 600; cursor: pointer; min-height: 42px; display: inline-flex; align-items: center; }
button:disabled { opacity: .6; }
p { margin: 4px 0 12px; color: var(--text-muted); font-size: .86rem; }
details { border-bottom: 1px solid var(--border); }
summary { display: grid; grid-template-columns: 35px minmax(0, 1fr) auto; align-items: center; gap: 12px; cursor: pointer; list-style: none; padding: 14px 0; }
summary::-webkit-details-marker { display: none; }
summary:hover strong { text-decoration: underline; text-underline-offset: .15em; }
.activity-symbol { color: var(--gold); width: 35px; display: grid; place-items: center; }
.activity-symbol svg { width: 100%; }
.activity-symbol svg:not(.game-icon) { width: 23px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.meta, .amount { display: grid; gap: 3px; overflow-wrap: anywhere; }
.amount { text-align: right; max-width: 40vw; }
strong { font-size: .95rem; font-weight: 600; }
small { font-size: .8rem; }
span { font-size: .82rem; color: var(--text-muted); }
.credit { color: var(--green); }
.waiting { color: var(--gold); }
.details { padding: 0 0 5px 47px; }
.tx button { font-family: ui-monospace, monospace; font-size: .78rem; }
.more { width: 100%; justify-content: center; margin-top: 12px; }
@media (max-width: 375px) {
  summary { gap: 8px; grid-template-columns: 27px minmax(0, 1fr) auto; }
  .activity-symbol { width: 27px; }
  .details { padding-left: 0; }
  strong { font-size: .9rem; }
}
</style>
