<template>
  <dl class="casino-position-stats">
    <div><dt>Shares held</dt><dd>{{ formatShares(shares) }} <small>shares</small></dd></div>
    <div>
      <dt>Estimated value</dt>
      <dd v-if="quote">{{ amount.format(quote.grossSats) }} <small>sats before fees</small></dd>
      <dd v-else>Unavailable</dd>
    </div>
  </dl>
  <div v-if="shares > 0n" class="position-estimates">
    <dl class="position-breakdown">
      <div><dt>Pool ownership</dt><dd>{{ ownership }}</dd></div>
      <div v-if="lotAdjustment" class="position-adjustment">
        <dt>Change from separate withdrawals</dt>
        <dd>{{ lotAdjustment > 0n ? '+' : '' }}{{ sats(lotAdjustment) }}</dd>
      </div>
      <div><dt>Estimated withdrawal fees</dt><dd>{{ sats(quote?.feeSats) }}</dd></div>
      <div class="position-net"><dt>Estimated proceeds</dt><dd>{{ sats(quote?.payoutSats) }}</dd></div>
    </dl>
    <p v-if="quote && quote.payoutSats === undefined">At least one lot is too small to pay a whole sat after fees.</p>
    <p v-else-if="lotAdjustment">Each withdrawal leaves fees for the remaining shares. Each lot rounds down to whole sats. The estimate uses the listed order.</p>
    <p v-else-if="quote && market.receiptVault?.beacon.partialFill === 1">Estimated for a full redemption. While vaults are open, a partial fill pays the same price per share up to the treasury’s available cash.</p>
    <p v-else-if="quote && market.games">Based on combined equity across the treasury and all game vaults. Cash-only withdrawals can pay less.</p>
    <p v-else-if="quote">Based on current equity. Pool activity can change the final payout.</p>
    <div v-if="market.poolEvidence" class="position-return">
      <div aria-live="polite">
        <dl v-if="quote?.costSats !== undefined" class="position-breakdown position-result">
          <div><dt>Acquisition cost</dt><dd class="position-cost">{{ sats(quote.costSats) }}</dd></div>
          <div v-if="quote.pnlSats !== undefined">
            <dt>Estimated profit or loss after fees</dt>
            <dd class="position-pnl" :class="{ 'is-profit': quote.pnlSats > 0n, 'is-loss': quote.pnlSats < 0n }">
              {{ quote.pnlSats > 0n ? '+' : '' }}{{ sats(quote.pnlSats) }}
            </dd>
          </div>
        </dl>
        <p v-if="lookupMessage">{{ lookupMessage }}</p>
      </div>
      <button type="button" class="casino-secondary" :disabled="state === 'checking'" @click="checkCosts">
        {{ state === 'checking' ? 'Checking…' : 'Check my return' }}
      </button>
    </div>
  </div>
  <p v-if="readyCount && (market.partialFillReady || (market.liquidityReady ?? !market.busy))">{{ readyCount }} redeemable {{ readyCount === 1 ? 'lot' : 'lots' }}. Withdraw one lot per transaction.</p>
  <p v-if="agingLots.length">Renewal needed for {{ formatShares(agingShares) }} shares in {{ agingLots.length }} {{ agingLots.length === 1 ? 'lot' : 'lots' }}. Select Withdraw to review renewal.</p>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { quoteVaultPosition } from '@arkade-os/spellbook/token-vault'
import type { TableStatus } from '@/services/beaconMarket'
import { requestPositionCosts } from '@/services/poolCheck'

const props = defineProps<{ market: TableStatus; formatShares: (n: bigint) => string }>()
const amount = new Intl.NumberFormat()
const percentage = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 4 })
const sats = (value?: bigint) => value === undefined ? 'Unavailable' : amount.format(value) + ' sats'
const state = ref<'ready' | 'checking' | 'complete' | 'unavailable' | 'changed'>('ready')
const costs = ref<(bigint | undefined)[]>()
const shares = computed(() => props.market.shareLots.reduce((sum, lot) => sum + lot.shares, 0n))
const readyCount = computed(() => props.market.shareLots.filter(lot => lot.ready).length)
const agingLots = computed(() => props.market.shareLots.filter(lot => !lot.ready))
const agingShares = computed(() => agingLots.value.reduce((sum, lot) => sum + lot.shares, 0n))

const quote = computed(() => {
  const { navSats, supply, shareLots, withdrawalFeeBps } = props.market
  if (props.market.games && !props.market.poolEvidence) return
  try {
    return quoteVaultPosition(BigInt(navSats), supply, shareLots.map(({ shares }, index) => ({
      shares, costSats: costs.value?.[index],
    })), withdrawalFeeBps)
  } catch {
    // The wallet can see new share lots before the pool snapshot reflects the mint.
    return undefined
  }
})
const lotAdjustment = computed(() => {
  const view = quote.value
  return view?.payoutSats !== undefined && view.feeSats !== undefined
    ? view.payoutSats + view.feeSats - view.grossSats : 0n
})
const ownership = computed(() => {
  if (!quote.value) return 'Unavailable'
  if (shares.value > 0n && quote.value.ownershipPpm === 0n) return '<' + percentage.format(0.000001)
  return percentage.format(Number(quote.value.ownershipPpm) / 1_000_000)
})
const lookupMessage = computed((): string => {
  switch (state.value) {
    case 'ready': return 'Match your shares to deposits using the Arkade indexer.'
    case 'checking': return 'Tracing your share lots in the Arkade index.'
    case 'changed': return 'The pool changed during the check. Wait for the latest snapshot and try again.'
    case 'unavailable': return 'Couldn’t check acquisition costs. Try again.'
    case 'complete': {
      const known = costs.value?.filter(cost => cost !== undefined).length ?? 0
      const total = props.market.shareLots.length
      if (known < total) return `Acquisition cost found for ${known} of ${total} lots. Transferred or changed lots can have an unknown cost.`
      return 'Includes deposit and withdrawal fees for the shares you still hold.'
    }
  }
  return ''
})
const positionKey = computed(() => JSON.stringify([
  props.market.poolEvidence,
  props.market.shareLots.map(({ txid, vout, shares }) => [txid, vout, String(shares)]),
]))
let generation = 0
let cancel: (() => void) | undefined
function reset() {
  generation++
  cancel?.()
  cancel = undefined
  costs.value = undefined
  state.value = 'ready'
}
watch(positionKey, reset, { flush: 'sync' })
onScopeDispose(reset)

function checkCosts() {
  const { poolEvidence, shareLots } = props.market
  if (!poolEvidence || !shareLots.length || state.value === 'checking') return
  reset()
  const started = generation
  state.value = 'checking'
  try {
    cancel = requestPositionCosts(poolEvidence, shareLots, result => {
      if (started !== generation) return
      if (typeof result === 'string') {
        state.value = result
      } else if (result.length === shareLots.length && result.every(cost => cost === undefined || typeof cost === 'bigint' && cost >= 0n)) {
        costs.value = result
        state.value = 'complete'
      } else {
        state.value = 'unavailable'
      }
    })
  } catch {
    state.value = 'unavailable'
  }
}
</script>

<style scoped>
.position-estimates { padding: 10px 0 14px; }
.position-breakdown { display: grid; gap: 7px; padding: 0; margin: 0; }
.position-breakdown div {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  column-gap: 12px;
  font-size: .88rem;
}
.position-breakdown dt { color: var(--muted); }
.position-breakdown dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; }
.position-net { padding: 8px 0 3px; border-top: 1px solid var(--line); }
.position-return { margin-top: 12px; }
.position-return button { margin-top: 8px; width: auto; min-height: 42px; }
.position-result { margin-bottom: 5px; }
.position-pnl.is-profit { color: var(--green-lit); }
.position-pnl.is-loss { color: var(--gold); }
</style>
