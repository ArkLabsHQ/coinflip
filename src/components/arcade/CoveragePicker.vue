<template>
  <fieldset class="casino-fieldset coverage" :disabled="disabled">
    <legend>{{ options[game].legend }}</legend>
    <div class="coverage-options">
      <button v-for="wins in options[game].wins" :key="wins" type="button"
        :aria-pressed="modelValue === wins" @click="emit('update:modelValue', wins)">
        <span>{{ label(wins) }}</span>
        <small>{{ formatRate(64 * (10000 - edge) / (10000 * wins)) }}</small>
      </button>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import type { ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { formatRate } from './games'

const props = defineProps<{ game: ArcadeVariant['game']; modelValue: number; edge: number; disabled: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [wins: number] }>()
const options = {
  slots: { legend: 'Winning line', wins: [4, 16, 40] },
  wheel: { legend: 'Pockets covered', wins: [8, 16, 32] },
  lottery: { legend: 'Balls covered', wins: [1, 4, 8, 16, 32] },
}
function label(wins: number) {
  if (props.game === 'slots') return wins === 4 ? 'Triple' : wins === 16 ? 'First two' : 'Any pair'
  return props.game === 'wheel' ? wins / 8 : wins
}
</script>

<style scoped>
.coverage-options { display: flex; gap: 5px; }
.coverage-options button {
  flex: 1 1 0; min-width: 0; padding: 8px 0; display: grid; gap: 3px; justify-items: center;
  background: #29314c; color: var(--ink); border: 1px solid transparent; border-radius: 8px;
  cursor: pointer; font: 600 .88rem var(--ui);
}
.coverage-options small { font-size: clamp(.68rem, 2.8vw, .76rem); color: var(--muted); font-variant-numeric: tabular-nums; }
.coverage-options button[aria-pressed=true], .coverage-options button:enabled:hover {
  border-color: var(--accent); color: var(--accent); background: #13192d;
}
.coverage-options button[aria-pressed=true] small { color: inherit; }
.coverage-options button:disabled { cursor: default; }
</style>
