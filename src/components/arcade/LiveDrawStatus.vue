<template>
  <section class="live-draw casino-panel" aria-label="Live draw">
    <header class="draw-header">
      <h2>Live draw <span>Round {{ number.format(draw.round) }}</span></h2>
      <dl class="draw-times">
        <div v-if="admission">
          <dt>Admitted</dt>
          <dd><time :datetime="admission.iso">{{ admission.label }}</time></dd>
        </div>
        <div v-if="scheduled">
          <dt>Scheduled draw</dt>
          <dd><time :datetime="scheduled.iso">{{ scheduled.label }}</time></dd>
        </div>
      </dl>
    </header>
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
import { computed } from 'vue'
import { timeOfRound } from '@arkade-os/spellbook/quicknet'

const props = defineProps<{
  draw: { round: number; admittedAt?: number; issue?: 'unsupported-proof' | 'proof-unavailable'; delayed: boolean }
}>()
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
const scheduled = computed(() => {
  try { return timestamp(timeOfRound(props.draw.round)) }
  catch { return undefined }
})
const status = computed(() => {
  if (props.draw.issue === 'unsupported-proof') {
    return {
      title: 'Operator rejected the draw proof',
      detail: 'The keeper reports that it verified the Quicknet signature and the operator rejected it. The keeper will retry settlement.',
    }
  }
  if (props.draw.issue === 'proof-unavailable') {
    return {
      title: 'Waiting for a verified draw proof',
      detail: 'The keeper is retrying the Quicknet relays.',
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
    detail: 'Settlement uses the committed Quicknet draw.',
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
