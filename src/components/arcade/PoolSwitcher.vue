<template>
  <nav v-if="ids.length > 1 || (!directOnly && poolId !== 'primary')" class="pool-switch" :class="{ hosted: directOnly }" aria-label="Independent pools">
    <span>{{ directOnly ? 'Pool' : route.path === '/pool' ? 'Separate balances and shares' : 'Game pool' }}</span>
    <a v-for="id in ids" :key="id" :aria-current="id === poolId ? 'true' : undefined"
      :href="id === poolId ? undefined : poolLink(id, route.path, route.query.game)" :data-pool="id">
      {{ poolDisplayName(id) }}
      <small v-if="directOnly">{{ id === 'elastic' ? '4 vaults' : '2 vaults' }}</small>
      <small v-else-if="id !== poolId">{{ label(id) }}</small>
    </a>
    <span v-if="directOnly && route.path === '/pool'" class="separate">Each pool issues its own shares.</span>
  </nav>
</template>

<script lang="ts" setup>
import { inject, onMounted, onScopeDispose, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import { apiRoot, directOnly, hostedPools, poolDisplayName, poolId, poolLink, poolPrefix, validPool } from '@/services/arcadeLane'
import { projectTable } from '@/services/beaconMarket'
import { observePoolOperator, operatorRefused, otherPoolsKey } from '@/services/otherPools'

const route = useRoute()
const pools = inject(otherPoolsKey, {})
const ids = ref(directOnly ? hostedPools : [poolId])
const states = reactive<Record<string, string>>({})
const checking = new Map<string, AbortController>()
let discovery: AbortController | undefined
let registryTimer: ReturnType<typeof setTimeout>
let statusTimer: ReturnType<typeof setTimeout>

function label(id: string) {
  if (states[id] === 'Ready' && operatorRefused(pools, pools[id])) return 'Review'
  return states[id] || 'Checking…'
}
async function get(path: string, signal: AbortSignal) {
  const response = await fetch(apiRoot + path, { cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) })
  if (!response.ok) throw new Error('Pool unavailable')
  return response.json()
}
async function check(id: string) {
  checking.get(id)?.abort()
  const request = new AbortController()
  checking.set(id, request)
  try {
    const state = await get(poolPrefix(id) + '/api/beacon', request.signal)
    const table = projectTable(state, state.snapshot, undefined, id)
    if (request.signal.aborted || document.hidden) return
    observePoolOperator(pools, table)
    if (table.available && !table.busy && !table.settlementDelayed && !table.admissionPause) pools[id] = table
    else delete pools[id]
    states[id] = table.admissionPause === 'recovery-only' ? 'Recovery only'
      : table.settlementDelayed || table.admissionPause ? 'Paused' : table.missingSnapshot === 'unconfigured' ? 'Unfunded'
      : !table.available ? 'Offline' : table.busy ? 'In play'
      : table.receiptVault?.beacon.admissionProof === 1 ? 'Ready' : 'Review'
  } catch {
    if (request.signal.aborted || document.hidden) return
    delete pools[id]
    states[id] = 'Offline'
  } finally {
    if (checking.get(id) === request) checking.delete(id)
  }
}
function refresh() {
  if (document.hidden) return
  for (const id of ids.value) if (id !== poolId) void check(id)
  statusTimer = setTimeout(refresh, 12000)
}
async function discover() {
  if (document.hidden) return
  registryTimer = setTimeout(() => { void discover() }, 30000)
  discovery?.abort()
  const request = new AbortController()
  discovery = request
  try {
    const { lanes } = await get('/api/lanes', request.signal)
    if (!Array.isArray(lanes) || !lanes.every(validPool) || !lanes.includes('primary')) throw new Error('Missing pool list')
    if (request.signal.aborted || document.hidden) return
    const next = new Set<string>([...lanes, poolId])
    const added = [...next].filter(id => !ids.value.includes(id))
    for (const id of ids.value) {
      if (next.has(id)) continue
      checking.get(id)?.abort()
      checking.delete(id)
      delete pools[id]
      delete states[id]
    }
    ids.value = [...next]
    for (const id of added) void check(id)
  } catch { /* Keep known links while the registry is unreachable. */ }
}
function stopPolling() {
  clearTimeout(registryTimer)
  clearTimeout(statusTimer)
  discovery?.abort()
  for (const request of checking.values()) request.abort()
  checking.clear()
}
function visibility() {
  stopPolling()
  if (document.hidden) {
    for (const id of ids.value) {
      delete pools[id]
      delete states[id]
    }
    return
  }
  refresh()
  void discover()
}
onMounted(() => {
  // The hosted list is pinned in the build. Don't poll inactive pools.
  if (directOnly) return
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('online', visibility)
  visibility()
})
onScopeDispose(() => {
  document.removeEventListener('visibilitychange', visibility)
  window.removeEventListener('online', visibility)
  stopPolling()
  for (const id of ids.value) delete pools[id]
})
</script>

<style scoped>
.pool-switch {
  width: min(1184px, calc(100% - 32px));
  margin: 14px auto 0;
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 14px;
  color: var(--muted);
  overflow-x: auto;
  white-space: nowrap;
  padding: 3px 0;
}
.pool-switch a {
  padding: 8px 13px;
  color: var(--ink);
  text-decoration: none;
  border: 1px solid var(--line);
  background: var(--surface);
  text-transform: capitalize;
  border-radius: 20px;
}
.pool-switch a[aria-current] { border-color: var(--brass); color: var(--brass); pointer-events: none; }
.pool-switch a:hover { background: var(--surface-hover); }
.pool-switch small { margin-left: 6px; color: var(--muted); }
.hosted a { text-transform: none; font-weight: 600; }
.hosted small { font-weight: 400; }
.hosted .separate { margin-left: 6px; font-size: 13px; }
@media (max-width: 580px) {
  .pool-switch { margin-top: 6px; flex-wrap: wrap; font-size: 13px; gap: 6px; }
  .pool-switch a { padding-inline: 10px; }
  .hosted .separate { margin-left: 0; width: 100%; }
}
</style>
