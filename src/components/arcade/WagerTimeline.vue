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
        <strong>{{ proofLabels[proof] }}</strong>
        <p v-if="rejected">The keeper reports that the operator rejected this proof. Your wager stays in the same round while settlement is pending.</p>
        <p v-else-if="proof === 'verified'">Settlement is still pending.</p>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  timeline: { round: number; orderedAt: number | null; admittedAt: number | null; drawAt: number }
  proof: 'scheduled' | 'checking' | 'verified' | 'unavailable'
  rejected: boolean
}>()
const roundFormat = new Intl.NumberFormat()
const utc = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})
const proofLabels = {
  scheduled: 'Waiting for the Quicknet draw',
  checking: 'Checking Quicknet proof…',
  verified: 'Quicknet proof verified',
  unavailable: 'Quicknet proof unavailable',
}
const events = computed(() => [
  { label: 'Order indexed', seconds: props.timeline.orderedAt },
  { label: 'Admitted', seconds: props.timeline.admittedAt },
  { label: 'Scheduled draw', seconds: props.timeline.drawAt },
].flatMap(({ label, seconds }) => {
  if (seconds === null || !Number.isSafeInteger(seconds) || seconds <= 0) return []
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) return []
  return [{ label, iso: date.toISOString(), text: utc.format(date) + ' UTC' }]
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
.timeline-proof p { color: var(--muted); margin: 3px 0 0; }
</style>
