<template>
  <div class="pool-index-check" :data-index-status="state" :class="{ 'is-verified': state === 'verified', 'is-mismatch': state === 'mismatch' }">
    <div role="status">
      <strong><span v-if="state === 'verified'" class="casino-dot is-live" aria-hidden="true"></span>{{ message[state].title }}</strong>
      <p>{{ message[state].detail }}</p>
    </div>
    <button type="button" class="casino-secondary" :disabled="state === 'checking'" @click="check">
      {{ state === 'ready' ? 'Check with Arkade' : state === 'checking' ? 'Checking…' : 'Check again' }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue'
import type { PoolActivityReport } from 'arkade-coinflip/dist/pool-activity.js'
import { requestPoolCheck, type PoolCheckResult, type PoolEvidence } from '@/services/poolCheck'

const props = defineProps<{ evidence: PoolEvidence; activity: PoolActivityReport }>()
const state = ref<PoolCheckResult | 'ready' | 'checking'>('ready')
const message = {
  ready: { title: 'Verify pool activity', detail: 'Compare these figures with the Arkade indexer in your browser. No wallet needed.' },
  checking: { title: 'Checking pool history', detail: 'Reading the vault transactions from Arkade. You can keep browsing.' },
  verified: { title: 'Matches the Arkade index', detail: 'Equity, shares, transfers, fees, game totals and pending stakes match the indexed vault history. The output expiry and renewal rules also match.' },
  changed: { title: 'The pool has changed', detail: 'Wait for the latest activity to load, then check again.' },
  mismatch: { title: 'Pool data did not match', detail: 'The displayed figures or vault details differ from the indexed pool. Check again before transferring funds.' },
  unavailable: { title: 'Couldn’t verify pool activity', detail: 'The indexer or a required transaction was unavailable. These figures are unverified.' },
}
let generation = 0
let cancel: (() => void) | undefined
function reset() {
  generation++
  cancel?.()
  cancel = undefined
  state.value = 'ready'
}

// A poll can replace all three objects even when the underlying transactions are unchanged.
watch(() => JSON.stringify([props.evidence.descriptor, props.evidence.snapshot, props.activity]), reset)
onScopeDispose(reset)

function check() {
  if (state.value === 'checking') return
  const started = ++generation
  state.value = 'checking'
  cancel = requestPoolCheck(props.evidence, props.activity, result => {
    if (started === generation) state.value = result
  })
}
</script>

<style scoped>
.pool-index-check {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 0;
  border-bottom: 1px solid var(--line);
}
.pool-index-check div { flex: 1 1 290px; }
.pool-index-check strong { display: flex; align-items: center; gap: 8px; font-size: 15px; }
.pool-index-check p { margin: 4px 0 0; color: var(--muted); font-size: 14px; line-height: 1.45; }
.pool-index-check button { width: auto; min-height: 42px; font-size: 14px; }
.is-verified strong { color: var(--green-lit); }
.is-mismatch strong { color: var(--gold); }
@media (max-width: 550px) {
  .pool-index-check button { width: 100%; }
}
</style>
