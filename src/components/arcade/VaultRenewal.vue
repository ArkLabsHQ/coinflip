<template>
  <details class="vault-renewal" :data-txid="renewal.txid" :data-watch="renewal.watch?.status">
    <summary>
      {{ label ?? 'Vault output and renewal' }}
      <span v-if="renewal.funded && renewal.watch?.status !== 'registered'" class="renewal-warning">{{ watchLabel }}</span>
    </summary>
    <p>{{ saved ? 'Schedule calculated from the saved vault’s indexed output.' : 'Schedule reported by the pool.' }}</p>
    <dl>
      <div>
        <dt>Vault outpoint</dt>
        <dd><code>{{ renewal.txid }}:{{ renewal.vout ?? 0 }}</code></dd>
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
    <dl class="watch-status">
      <div>
        <dt>{{ saved ? 'Saved vault watch' : 'Watch status reported by the pool' }}</dt>
        <dd>{{ watchLabel }}</dd>
        <dd v-if="checkedAt">Last successful registration check at {{ checkedAt }}</dd>
      </div>
    </dl>
    <p>A registered watch can attempt renewal. Confirmation requires an indexed replacement output.</p>
    <p v-if="saved">The index cannot confirm whether a keeper is monitoring this vault.</p>
    <p v-else-if="times.length && renewal.watch?.status !== 'keeper-only'">
      If Executor stops responding, the keeper can try after the priority change. It first checks that the original output is still current.
    </p>
    <p v-if="renewal.funded">Renewal carries the same draw round and stakes into a replacement output. Settlement follows its own timeline.</p>
  </details>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { poolKeeperPriorityAt } from 'arkade-coinflip'
import type { VaultRenewalInfo } from '@/services/beaconMarket'

const props = defineProps<{ renewal: VaultRenewalInfo; saved?: boolean; label?: string }>()
const height = new Intl.NumberFormat()
const utc = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
})

const watchLabels = {
  'keeper-only': 'Keeper renewal only',
  checking: 'Checking Executor watch',
  registered: 'Executor watch registered',
  retrying: 'Retrying Executor registration',
  stale: 'Executor registration out of date',
}
const watchLabel = computed(() => {
  const status = props.renewal.watch?.status
  return status ? watchLabels[status] ?? 'Executor watch unconfirmed' : 'Executor watch unconfirmed'
})

const checkedAt = computed(() => {
  const ms = props.renewal.watch?.checkedAt
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0 || ms > 8_640_000_000_000_000) return undefined
  return utc.format(new Date(ms)) + ' UTC'
})

const times = computed(() => {
  const { schedule } = props.renewal
  if (schedule.kind !== 'time') return []
  return [
    { label: 'Output expires', ms: schedule.expiresAt },
    { label: 'Renewal eligible', ms: schedule.opensAt },
    { label: 'Keeper fallback eligible', ms: schedule.fallbackAt },
    ...(props.renewal.watch?.status === 'keeper-only' ? [] : [
      { label: 'Keeper takes priority', ms: poolKeeperPriorityAt(schedule) },
    ]),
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
.renewal-warning { display: block; padding-inline-start: 1em; }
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
