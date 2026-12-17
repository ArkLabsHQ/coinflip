<template>
  <section class="settlement-timeline" aria-label="Indexed settlement timeline" :data-settlement-txid="evidence.settlementTxid">
    <dl class="settlement-events">
      <div v-for="event in events" :key="event.label">
        <dt>{{ event.label }}</dt>
        <dd v-if="event.date"><time :datetime="event.date.toISOString()">{{ utc.format(event.date) }} UTC</time></dd>
        <dd v-else class="unavailable">Unavailable</dd>
      </div>
      <div>
        <dt>Order to settlement</dt>
        <dd v-if="duration !== undefined">{{ number.format(duration) }} s</dd>
        <dd v-else class="unavailable">Unavailable</dd>
      </div>
    </dl>
    <dl class="settlement-transactions">
      <div><dt>Admission transaction</dt><dd><code>{{ evidence.admissionTxid }}</code></dd></div>
      <div v-if="evidence.headTxid !== evidence.admissionTxid">
        <dt>{{ evidence.headVout ? 'Carried vault output' : 'Renewed vault transaction' }}</dt><dd><code>{{ evidence.headTxid }}{{ evidence.headVout ? ':' + evidence.headVout : '' }}</code></dd>
      </div>
    </dl>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'

const props = defineProps<{ evidence: BeaconReceiptEvidence }>()
const utc = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})
const number = new Intl.NumberFormat()

function timestamp(seconds: number | null) {
  if (seconds === null || !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8_640_000_000_000) return
  return new Date(seconds * 1000)
}

const events = computed(() => [
  { label: 'Order indexed', date: timestamp(props.evidence.orderedAt) },
  { label: 'Admitted', date: timestamp(props.evidence.admittedAt) },
  { label: 'Scheduled draw', date: timestamp(props.evidence.drawAt) },
  { label: 'Settlement indexed', date: timestamp(props.evidence.settledAt) },
])
const duration = computed(() => {
  const { orderedAt, settledAt, orderToSettlementSec } = props.evidence
  if (orderedAt === null || settledAt === null || !timestamp(orderedAt) || !timestamp(settledAt) ||
      orderToSettlementSec === null || orderToSettlementSec < 0 || orderToSettlementSec !== settledAt - orderedAt) return
  return orderToSettlementSec
})
</script>

<style scoped>
.settlement-timeline {
  min-width: 0;
  margin: 12px 0;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.settlement-events {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr));
  gap: 8px 18px;
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.settlement-transactions {
  display: grid;
  gap: 8px;
  margin: 10px 0 0;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
dt, .unavailable { color: var(--muted); }
dt { font-size: .75rem; }
dd { margin: 2px 0 0; font-size: .84rem; }
code { overflow-wrap: anywhere; }
</style>
