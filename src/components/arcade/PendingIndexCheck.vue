<template>
  <div class="ticket-check" :data-index-status="state">
    <p role="status">{{ messages[state] }}</p>
    <button class="casino-text-button" type="button" :disabled="state === 'checking'" @click="check">
      {{ state === 'ready' ? 'Check wager with Arkade' : state === 'checking' ? 'Checking wager…' : 'Check wager again' }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue'
import { requestTicketCheck, type PendingTicket, type PoolCheckResult, type PoolEvidence } from '@/services/poolCheck'

const props = defineProps<PendingTicket & { evidence: PoolEvidence }>()
const messages = {
  ready: 'Check the ticket and vault directly with the Arkade indexer. No wallet needed.',
  checking: 'Checking the original order and current vault output…',
  verified: 'The ticket and current vault output match the Arkade index. Settlement is still pending.',
  changed: 'The vault has moved. Find the receipt again to check for settlement.',
  unavailable: 'The indexer could not confirm the ticket. Try again.',
  mismatch: 'The ticket or vault details differ from the index. This report is unverified.',
}
const state = ref<PoolCheckResult | 'ready' | 'checking'>('ready')
let generation = 0
let cancel: (() => void) | undefined
function reset() {
  generation++
  cancel?.()
  cancel = undefined
  state.value = 'ready'
}
onScopeDispose(reset)
watch(() => JSON.stringify([props.admission, props.timeline, props.evidence]), reset, { flush: 'sync' })

function check() {
  if (state.value === 'checking') return
  const started = ++generation
  state.value = 'checking'
  const { evidence, admission, timeline } = props
  cancel = requestTicketCheck(evidence, { admission, timeline }, result => {
    if (started === generation) state.value = result
  })
}
</script>

<style scoped>
.ticket-check { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; margin-top: 12px; }
.ticket-check p { flex: 1 1 270px; margin: 0; color: var(--muted); font-size: .85rem; }
.ticket-check[data-index-status="verified"] p { color: var(--green-lit); }
.ticket-check[data-index-status="mismatch"] p { color: var(--gold); }
.ticket-check button { min-height: 36px; }
</style>
