<template>
  <details class="vault-renewal" :data-txid="renewal.txid">
    <summary>Vault output and renewal</summary>
    <p>Schedule reported by the pool.</p>
    <dl>
      <div>
        <dt>Vault outpoint</dt>
        <dd><code>{{ renewal.txid }}:0</code></dd>
      </div>
      <template v-if="times.length">
        <div v-for="time in times" :key="time.label">
          <dt>{{ time.label }}</dt>
          <dd><time :datetime="time.iso">{{ time.text }}</time></dd>
        </div>
      </template>
      <div v-else>
        <dt>Output expiry</dt>
        <dd>{{ expiryLabel }}</dd>
      </div>
    </dl>
    <p v-if="times.length">Eligibility times show when an attempt can start. Watch status and renewal confirmation are separate.</p>
    <p v-if="renewal.funded">Renewal carries the same draw round and stakes into a replacement output. Settlement follows its own timeline.</p>
  </details>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { VaultRenewalInfo } from '@/services/beaconMarket'

const props = defineProps<{ renewal: VaultRenewalInfo }>()
const height = new Intl.NumberFormat()
const utc = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})

const times = computed(() => {
  const { schedule } = props.renewal
  if (schedule.kind !== 'time') return []
  return [
    { label: 'Output expires', ms: schedule.expiresAt },
    { label: 'Renewal eligible', ms: schedule.opensAt },
    { label: 'Keeper fallback eligible', ms: schedule.fallbackAt },
  ].map(({ label, ms }) => {
    const date = new Date(ms)
    return { label, iso: date.toISOString(), text: utc.format(date) + ' UTC' }
  })
})

const expiryLabel = computed(() => {
  const { schedule } = props.renewal
  return schedule.kind === 'height' ? 'Block ' + height.format(schedule.expiresAtHeight) : 'Unknown'
})
</script>

<style scoped>
.vault-renewal {
  min-width: 0;
  margin-top: 12px;
  padding-top: 4px;
  border-top: 1px solid var(--line);
  font-size: .84rem;
}
summary { padding: 8px 0; color: var(--brass); cursor: pointer; }
p, dt { color: var(--muted); }
p { margin: 4px 0 0; }
dl {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr));
  gap: 8px 16px;
  margin: 8px 0;
}
dl > div:first-child { grid-column: 1 / -1; }
dt { font-size: .75rem; }
dd { margin: 2px 0 0; font-variant-numeric: tabular-nums; }
code { overflow-wrap: anywhere; }
</style>
