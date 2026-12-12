<template>
  <nav v-if="ids.length > 1 || poolId !== 'primary'" class="pool-switch" aria-label="Independent pools">
    <span>{{ route.path === '/pool' ? 'Separate balances and shares' : 'Game pool' }}</span>
    <a v-for="id in ids" :key="id" :aria-current="id === poolId ? 'true' : undefined"
      :href="id === poolId ? undefined : poolLink(id, route.path, route.query.game)" :data-pool="id">
      {{ id === 'primary' ? 'Main' : id }}
      <small v-if="id !== poolId" :class="{ open: states[id] === 'Open' }">{{ states[id] || 'Checking…' }}</small>
    </a>
  </nav>
</template>

<script lang="ts" setup>
import { inject, onMounted, onScopeDispose, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import { apiRoot, poolId, poolLink, poolPrefix, validPool } from '@/services/arcadeLane'
import { projectTable } from '@/services/beaconMarket'
import { otherPoolsKey } from '@/services/otherPools'

const route = useRoute()
const pools = inject(otherPoolsKey, {})
const ids = ref([poolId])
const states = reactive<Record<string, string>>({})
const controller = new AbortController()
let timer: ReturnType<typeof setTimeout>
let revision = 0

async function get(path: string) {
  const response = await fetch(apiRoot + path, { cache: 'no-store',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) })
  if (!response.ok) throw new Error('Pool unavailable')
  return response.json()
}
async function check(id: string, generation: number) {
  try {
    const table = projectTable(await get(poolPrefix(id) + '/api/beacon'))
    if (generation !== revision || controller.signal.aborted || document.hidden) return
    if (table.available && !table.busy && !table.settlementDelayed && !table.admissionPause) pools[id] = table
    else delete pools[id]
    states[id] = table.admissionPause === 'recovery-only' ? 'Recovery only'
      : table.settlementDelayed || table.admissionPause ? 'Paused' : table.missingSnapshot === 'unconfigured' ? 'Unfunded'
      : !table.available ? 'Offline' : table.busy ? 'In play' : 'Open'
  } catch {
    if (generation !== revision || controller.signal.aborted) return
    delete pools[id]
    states[id] = 'Offline'
  }
}
function clearPools() {
  for (const id of ids.value) delete pools[id]
}
function refresh() {
  if (!document.hidden) {
    revision++
    for (const id of ids.value) if (id !== poolId) void check(id, revision)
  }
  timer = setTimeout(refresh, 12000)
}
async function discover() {
  try {
    const { lanes } = await get('/api/lanes')
    if (!Array.isArray(lanes) || !lanes.every(validPool) || !lanes.includes('primary')) throw new Error('Missing pool list')
    if (controller.signal.aborted) return
    ids.value = [...new Set<string>([...lanes, poolId])]
    if (ids.value.length > 1) refresh()
  } catch {
    if (!controller.signal.aborted) timer = setTimeout(discover, 15000)
  }
}
function visibility() {
  if (document.hidden) clearPools()
  else if (ids.value.length > 1) {
    clearTimeout(timer)
    refresh()
  }
}
onMounted(() => {
  document.addEventListener('visibilitychange', visibility)
  void discover()
})
onScopeDispose(() => {
  controller.abort()
  document.removeEventListener('visibilitychange', visibility)
  clearTimeout(timer)
  clearPools()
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
.pool-switch .open { color: var(--green-lit); }
@media (max-width: 580px) {
  .pool-switch { margin-top: 6px; flex-wrap: wrap; font-size: 13px; gap: 6px; }
  .pool-switch a { padding-inline: 10px; }
}
</style>
