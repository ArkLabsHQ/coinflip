<template>
  <section class="wager-timeline" :aria-label="'Wager timeline for round ' + roundFormat.format(timeline.round)">
    <dl v-if="events.length" class="timeline-times">
      <div v-for="event in events" :key="event.label">
        <dt>{{ event.label }}</dt>
        <dd><time :datetime="event.iso">{{ event.text }}</time></dd>
      </div>
    </dl>
    <div class="timeline-proof" aria-live="polite" aria-atomic="true">
      <span class="casino-dot" :class="{ 'is-live': proof === 'verified' }" aria-hidden="true"></span>
      <div>
        <div class="timeline-proof-heading">
          <strong>{{ proofLabels[proof] }}</strong>
          <a v-if="proof === 'verified'" class="casino-link" :href="proofUrl" target="_blank" rel="noopener noreferrer">View proof ↗</a>
          <button v-else-if="proof === 'unavailable'" type="button" class="casino-text-button" @click="emit('retryProof')">Retry proof</button>
        </div>
        <p v-if="stale">The pool has moved since this receipt was checked. Find the receipt again to read the latest settlement status.</p>
        <p v-else-if="settlement?.issue === 'unsupported-proof'">The keeper reports that the operator rejected this proof. Your wager stays in the same round while settlement is pending. The keeper will retry settlement.</p>
        <p v-else-if="settlement?.issue === 'proof-unavailable'">The keeper is retrying the {{ chain }} relays. Your wager stays in the same round.</p>
        <p v-else-if="settlement?.delayed">Settlement is taking longer than expected. Your wager stays in the same round.</p>
        <p v-else-if="proof === 'verified'">Settlement is still pending.</p>
        <p v-if="issueAt">Last failed attempt · {{ issueAt.text }}</p>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { drandLabel, drandProofUrl, type DrandChain } from '@/services/drandChain'
import type { TableStatus } from '@/services/beaconMarket'

const props = defineProps<{
  timeline: { round: number; orderedAt: number | null; admittedAt: number | null; drawAt: number; drand?: DrandChain }
  proof: 'scheduled' | 'checking' | 'verified' | 'unavailable'
  settlement?: Pick<NonNullable<TableStatus['draw']>, 'issue' | 'issueAt' | 'delayed'>
  stale?: boolean
}>()
const emit = defineEmits<{ retryProof: [] }>()
const chain = computed(() => drandLabel(props.timeline.drand))
const proofUrl = computed(() => drandProofUrl(props.timeline.round, props.timeline.drand))
const roundFormat = new Intl.NumberFormat()
const utc = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})
const proofLabels = computed(() => ({
  scheduled: `Waiting for the ${chain.value} draw`,
  checking: `Checking ${chain.value} proof…`,
  verified: `${chain.value} proof verified`,
  unavailable: `${chain.value} proof unavailable`,
}))
function timestamp(seconds?: number | null) {
  if (!seconds || !Number.isSafeInteger(seconds) || seconds < 0) return
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) return
  return { iso: date.toISOString(), text: utc.format(date) + ' UTC' }
}
const issueAt = computed(() => props.stale || !props.settlement?.issue ? undefined : timestamp(props.settlement.issueAt))
const events = computed(() => [
  { label: 'Order indexed', seconds: props.timeline.orderedAt },
  { label: 'Admitted', seconds: props.timeline.admittedAt },
  { label: 'Scheduled draw', seconds: props.timeline.drawAt },
].flatMap(({ label, seconds }) => {
  const date = timestamp(seconds)
  return date ? [{ label, ...date }] : []
}))
</script>

<style scoped>
.wager-timeline {
  display: grid;
  gap: 12px;
  margin-top: 12px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.timeline-times {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr));
  gap: 8px 18px;
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.timeline-times dt { color: var(--muted); font-size: .75rem; }
.timeline-times dd { margin: 2px 0 0; font-size: .84rem; }
.timeline-proof {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: .84rem;
}
.timeline-times + .timeline-proof { border-top: 1px solid var(--line); padding-top: 10px; }
.timeline-proof .casino-dot { margin-top: .48em; flex: none; }
.timeline-proof-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.timeline-proof p { color: var(--muted); margin: 3px 0 0; }
</style>
