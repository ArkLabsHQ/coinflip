<template>
  <section class="live-draw casino-panel" :aria-label="label || (saved ? 'Saved draw' : 'Live draw')">
    <header class="draw-header">
      <h2>{{ label || (saved ? 'Saved draw' : 'Live draw') }} <span>Round {{ number.format(draw.round) }}</span></h2>
      <dl class="draw-times">
        <div v-if="admission">
          <dt>Admitted</dt>
          <dd><time :datetime="admission.iso">{{ admission.label }}</time></dd>
        </div>
        <div v-if="scheduled">
          <dt>Scheduled draw</dt>
          <dd><time :datetime="scheduled.iso">{{ scheduled.label }}</time></dd>
        </div>
        <div v-if="issueTime">
          <dt>Last failed attempt</dt>
          <dd><time :datetime="issueTime.iso">{{ issueTime.label }}</time></dd>
        </div>
      </dl>
    </header>
    <template v-if="draw.exposure">
      <div class="batch-games">
        <strong>{{ draw.exposure.count }} {{ draw.exposure.count === 1 ? 'ticket' : 'tickets' }}</strong>
        <span v-for="game in activeGames" :key="game">
          <GameIcon :game="game" />{{ games[game].label }} × {{ draw.exposure.games[game] }}
        </span>
      </div>
      <dl class="batch-totals" aria-label="Pending stakes and potential payouts">
        <div><dt>Pending player stakes</dt><dd>{{ number.format(draw.exposure.stakeSats) }} sats</dd></div>
        <div><dt>Max payouts</dt><dd>{{ number.format(draw.exposure.maxPayoutSats) }} sats</dd></div>
        <div><dt>Max pool loss</dt><dd>{{ number.format(draw.exposure.maxLossSats) }} sats</dd></div>
      </dl>
      <p v-if="committed" class="batch-commitment">
        <strong>{{ number.format(committed.navSats) }} sats of pool equity</strong> are committed until settlement.
      </p>
      <details class="batch-explainer">
        <summary>How the pool limits losses</summary>
        <p>The payout limit assumes every ticket wins and includes the stakes. The pool covers the difference.</p>
        <p v-if="committed">The single vault output holds {{ number.format(committed.valueSats) }} sats, including the equity,
          pending stakes and the {{ number.format(committed.carrierSats) }}-sat control-asset carrier.</p>
        <p>Admission counts {{ number.format(draw.exposure.exposureSats) }} sats toward the {{ number.format(draw.exposure.limitSats) }}-sat limit.
          Each ticket counts for the larger of its stake and its possible net win.</p>
      </details>
    </template>
    <p v-else class="batch-missing">Couldn’t reconcile this batch’s stakes.</p>
    <div class="batch-proof" :data-round="draw.round" aria-live="polite">
      <span class="casino-dot" :class="{ 'is-live': proof === 'verified' }" aria-hidden="true"></span>
      <template v-if="proof === 'verified'">
        <strong>{{ chain }} proof verified</strong>
        <a class="casino-link" :href="proofUrl" target="_blank" rel="noopener noreferrer">View proof ↗</a>
      </template>
      <template v-else-if="proof === 'unavailable'">
        <strong>Couldn’t verify this draw</strong>
        <button type="button" class="casino-text-button" @click="retry++">Retry proof</button>
      </template>
      <span v-else>{{ proof === 'checking' ? `Checking ${chain} proof…` : `Waiting for the ${chain} draw` }}</span>
    </div>
    <div class="draw-status" :class="{ 'is-delayed': draw.delayed || draw.issue }" role="status">
      <span class="casino-dot" aria-hidden="true"></span>
      <div>
        <strong>{{ status.title }}</strong>
        <p>{{ status.detail }} Tickets stay in this round and pool transfers are paused until settlement.</p>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { timeOfBeaconRound } from 'arkade-coinflip/beacon-market'
import { drandLabel, drandProofUrl } from '@/services/drandChain'
import type { PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import { useWagerProof } from '@/composables/useWagerProof'
import type { TableStatus } from '@/services/beaconMarket'
import GameIcon from './GameIcon.vue'
import { games, menu } from './games'

const props = defineProps<{
  label?: string
  saved?: boolean
  draw: NonNullable<TableStatus['draw']>
  snapshot?: Pick<PoolGameSnapshot, 'phase' | 'batch' | 'navSats' | 'valueSats'>
}>()
const committed = computed(() => {
  const { draw, snapshot } = props
  // The pool supplies evidence only when the stake and funded output reconcile.
  if (!draw.exposure || snapshot?.phase !== 'funded' || snapshot.batch?.round !== draw.round) return
  const navSats = Number(snapshot.navSats), valueSats = Number(snapshot.valueSats)
  return { navSats, valueSats, carrierSats: valueSats - navSats - draw.exposure.stakeSats }
})
const activeGames = computed(() => menu.filter(game => props.draw.exposure?.games[game]))
const retry = ref(0)
const drawSchedule = computed(() => {
  const { round, drand, drawProof } = props.draw
  try { return { round, drand, drawAt: timeOfBeaconRound(round, drand), drawProof } }
  catch { return undefined }
})
const proof = useWagerProof(drawSchedule, ref(true), retry)
const chain = computed(() => drandLabel(props.draw.drand))
const proofUrl = computed(() => drandProofUrl(props.draw.round, props.draw.drand))
const number = new Intl.NumberFormat()
const utc = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})

function timestamp(seconds: number | undefined) {
  if (seconds === undefined || !Number.isSafeInteger(seconds) || seconds <= 0) return
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) return
  return { iso: date.toISOString(), label: utc.format(date) + ' UTC' }
}

const admission = computed(() => timestamp(props.draw.admittedAt))
const scheduled = computed(() => timestamp(drawSchedule.value?.drawAt))
const issueTime = computed(() => props.draw.issue ? timestamp(props.draw.issueAt) : undefined)
const status = computed(() => {
  if (props.draw.issue === 'unsupported-proof') {
    return {
      title: 'Operator rejected the draw proof',
      detail: `The keeper reports that it verified the ${chain.value} signature and the operator rejected it. The keeper will retry settlement.`,
    }
  }
  if (props.draw.issue === 'proof-unavailable') {
    return {
      title: 'Waiting for a verified draw proof',
      detail: `The keeper is retrying the ${chain.value} relays.`,
    }
  }
  if (props.draw.delayed) {
    return {
      title: 'Settlement delayed',
      detail: 'Settlement is taking longer than expected.',
    }
  }
  return {
    title: 'Awaiting settlement',
    detail: `Settlement uses the committed ${chain.value} draw.`,
  }
})
</script>

<style scoped>
.live-draw { margin-top: 20px; }
.draw-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 12px 24px;
}
.draw-header h2 {
  font-size: 1.15rem;
  font-weight: 650;
  letter-spacing: -.025em;
}
.draw-header h2 span {
  display: block;
  color: var(--muted);
  font-size: .86rem;
  font-weight: 500;
  letter-spacing: 0;
  font-variant-numeric: tabular-nums;
}
.draw-times {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 22px;
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.draw-times dt { font-size: .75rem; color: var(--muted); }
.draw-times dd { margin: 2px 0 0; font-size: .86rem; }
.batch-games, .batch-proof { display: flex; flex-wrap: wrap; align-items: center; gap: 7px 14px; font-size: .9rem; }
.batch-games { border-top: 1px solid var(--line); margin-top: 15px; padding-top: 13px; }
.batch-games span { display: inline-flex; align-items: center; gap: 5px; color: var(--muted); }
.batch-games .game-icon { width: 23px; height: 23px; }
.batch-totals { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; margin: 12px 0 6px; }
.batch-totals > div { background: var(--surface); padding: 10px 12px; border-radius: 9px; }
.batch-totals dt, .batch-explainer, .batch-missing { font-size: .83rem; color: var(--muted); }
.batch-totals dd { margin: 2px 0 0; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.batch-commitment { margin: 10px 0 0; font-size: .9rem; color: var(--muted); }
.batch-commitment strong { color: var(--ink); font-weight: 650; }
.batch-explainer summary { padding: 7px 0; color: var(--brass); cursor: pointer; }
.batch-explainer p { margin: 2px 0 7px; }
.batch-proof { margin-top: 12px; gap: 7px; }
.batch-proof .casino-dot.is-live + strong { color: var(--green-lit); }
.batch-proof :is(a, button) { margin-left: auto; font-size: .84rem; }
@media (max-width: 520px) {
  .batch-totals { grid-template-columns: 1fr; gap: 5px; }
  .batch-totals > div { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 0 8px; padding: 5px 9px; }
  .batch-totals dd { font-size: .91rem; }
}
.draw-status {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding-top: 12px;
  margin-top: 12px;
  border-top: 1px solid var(--line);
  font-size: .9rem;
}
.draw-status .casino-dot { margin-top: .48em; flex: none; }
.draw-status.is-delayed .casino-dot { background: var(--brass); }
.draw-status p { color: var(--muted); margin: 3px 0 0; }
</style>
