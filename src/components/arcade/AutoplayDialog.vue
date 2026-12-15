<template>
  <section v-if="!advanced" ref="quick" class="auto-inline" tabindex="-1" aria-labelledby="auto-title"
    @keydown.esc.prevent="emit('close')">
    <header>
      <h2 id="auto-title">Autoplay</h2>
      <button ref="advancedButton" type="button" class="advanced" aria-haspopup="dialog" @click="expand">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 6h3m5 0h8M2 14h8m5 0h3"/><circle cx="7.5" cy="6" r="2.5"/><circle cx="12.5" cy="14" r="2.5"/></svg>
        Advanced
      </button>
      <button type="button" class="close" aria-label="Close autoplay" @click="emit('close')">×</button>
    </header>
    <div class="quick-fields">
      <label>Rounds<input id="auto-rounds" v-model="rounds" inputmode="numeric" autocomplete="off" placeholder="1–100" /></label>
      <label>Net loss limit <span>(sats)</span><input id="auto-loss" v-model="loss" inputmode="numeric" autocomplete="off" placeholder="Optional" /></label>
    </div>
    <p v-if="otherLimits" class="additional">{{ otherLimits }}</p>
    <p v-if="!error" class="cap">
      <span>{{ limits.rounds }} × {{ formatAmount(stake) }} sats</span>
      <strong>Max staked {{ formatAmount(limits.rounds * stake) }} sats</strong>
    </p>
    <p v-if="error || blocked" class="issue" role="alert">{{ error || blocked }}</p>
    <button type="button" class="casino-primary" :disabled="!!error || !!blocked" @click="emit('start', limits)">
      Start {{ practice ? 'practice' : 'live' }} autoplay
    </button>
    <p class="notice">{{ practice ? 'Practice spends no wallet sats.' : 'Each round spends wallet sats. Stopping leaves the current wager in play.' }}</p>
  </section>
  <dialog v-else ref="panel" class="auto-dialog" aria-labelledby="auto-title" @cancel.prevent="collapse"
    @click.self="collapse">
    <div class="auto-content">
      <header>
        <h2 id="auto-title">Autoplay</h2>
        <button type="button" class="close" aria-label="Back to quick settings" @click="collapse">×</button>
      </header>
      <p class="selection"><b>{{ practice ? 'Practice' : 'Live' }}</b> · {{ game }} · {{ pick }}</p>
      <div class="count">
        <label for="auto-rounds">Rounds</label>
        <div>
          <button v-for="n in [5, 10, 25]" :key="n" type="button" :aria-pressed="rounds === String(n)"
            @click="rounds = String(n)">{{ n }}</button>
          <input id="auto-rounds" v-model="rounds" inputmode="numeric" autocomplete="off" placeholder="1–100" />
        </div>
      </div>
      <fieldset>
        <legend>Stop early <small>Optional</small></legend>
        <div class="thresholds">
          <label>Net loss limit<input id="auto-loss" v-model="loss" inputmode="numeric" placeholder="sats" /></label>
          <label>Profit target<input id="auto-profit" v-model="profit" inputmode="numeric" placeholder="sats" /></label>
          <label>Loss streak<input id="auto-losses" v-model="losses" inputmode="numeric" placeholder="losses in a row" /></label>
          <label>Win streak<input id="auto-wins" v-model="wins" inputmode="numeric" placeholder="wins in a row" /></label>
        </div>
      </fieldset>
      <p class="hint">The first limit reached ends this run. A new round won’t start if losing it would exceed the loss limit.</p>
      <div class="review">
        <div><span>Fixed stake</span><strong>{{ formatAmount(stake) }} sats</strong></div>
        <div v-if="!error"><span>Maximum total staked</span><strong>{{ formatAmount(limits.rounds * stake) }} sats</strong></div>
      </div>
      <p class="hint">{{ practice ? 'Practice uses verified draws and spends no wallet sats.' : 'Each round spends wallet sats. Stopping leaves any submitted wager in play.' }}</p>
      <p v-if="error || blocked" class="issue" role="alert">{{ error || blocked }}</p>
      <button type="button" class="casino-primary" :disabled="!!error || !!blocked" @click="emit('start', limits)">
        Start {{ practice ? 'practice' : 'live' }} autoplay
      </button>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { formatAmount, parseSats } from '@/composables/useBeaconTable'
import { limitsError, type AutoplayLimits } from '@/services/autoplay'

const props = defineProps<{ practice: boolean; game: string; pick: string; stake: number; blocked?: string }>()
const emit = defineEmits<{ close: []; start: [limits: AutoplayLimits] }>()
const panel = ref<HTMLDialogElement>()
const quick = ref<HTMLElement>()
const advancedButton = ref<HTMLButtonElement>()
const advanced = ref(false)
const rounds = ref('5')
const loss = ref(''), profit = ref(''), wins = ref(''), losses = ref('')
const optional = (value: string) => value.trim() ? parseSats(value) ?? NaN : undefined
const limits = computed(() => ({
  rounds: parseSats(rounds.value) ?? 0,
  lossLimit: optional(loss.value), profitTarget: optional(profit.value),
  winStreak: optional(wins.value), lossStreak: optional(losses.value),
}))
const error = computed(() => limitsError(limits.value, props.stake))
const otherLimits = computed(() => {
  const { profitTarget, winStreak, lossStreak } = limits.value
  return [
    profitTarget && 'Profit +' + formatAmount(profitTarget) + ' sats',
    winStreak && winStreak + (winStreak === 1 ? ' win' : ' wins in a row'),
    lossStreak && lossStreak + (lossStreak === 1 ? ' loss' : ' losses in a row'),
  ].filter(Boolean).join(' · ')
})
async function expand() {
  advanced.value = true
  await nextTick()
  panel.value?.showModal()
}
async function collapse() {
  panel.value?.close()
  advanced.value = false
  await nextTick()
  advancedButton.value?.focus({ preventScroll: true })
  quick.value?.scrollIntoView?.({ block: 'nearest' })
}
onMounted(() => {
  quick.value?.focus({ preventScroll: true })
  quick.value?.scrollIntoView?.({ block: 'nearest' })
})
onBeforeUnmount(() => panel.value?.close())
</script>

<style scoped>
.auto-dialog { margin: auto; width: min(440px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); padding: 0; border: 1px solid #435073; border-radius: 18px; background: var(--surface); color: var(--ink); box-shadow: 0 24px 80px #040612aa; }
.auto-dialog::backdrop { background: #070a19c9; }
.auto-content { padding: clamp(16px, 4vw, 24px); font-size: .94rem; }
header, .review div { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
h2 { font-size: 1.45rem; letter-spacing: -.03em; }
.close { width: 36px; height: 36px; font-size: 1.4rem; border-radius: 50%; }
.selection { margin: 4px 0 20px; color: #d6dcf3; }
.selection b { color: var(--mode); }
.count div, .thresholds { display: grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.count div { grid-template-columns: repeat(3, 1fr) 1.4fr; gap: 6px; margin: 6px 0 18px; }
.count button, .close, input { color: var(--ink); border: 1px solid #394666; background: #242d48; cursor: pointer; }
.count button, input { border-radius: 8px; min-height: 42px; min-width: 0; }
.count button[aria-pressed=true] { border-color: var(--mode); color: var(--mode); background: #141a2f; }
input { width: 100%; background: #0e1429; padding: 6px 10px; cursor: text; font: inherit; font-variant-numeric: tabular-nums; }
input::placeholder { color: #95a1bf; font-size: .84rem; }
.count input { text-align: center; }
fieldset { margin: 0; min-width: 0; padding: 0; border: 0; }
legend, .count label { padding: 0; font-weight: 650; }
legend { margin-bottom: 10px; }
small, .hint, .review span { color: var(--muted); font-weight: 400; }
small { margin-left: 6px; }
.thresholds label { font-size: .87rem; }
.thresholds input { margin-top: 5px; font-size: 1rem; }
.hint, .issue { font-size: .86rem; line-height: 1.4; margin: 12px 0; }
.review { display: grid; gap: 5px; padding-block: 12px; border-block: 1px solid #37405b; font-variant-numeric: tabular-nums; }
.issue { color: #ff9dad; }
.casino-primary { width: 100%; }
.auto-inline { display: grid; gap: 9px; margin-top: 12px; border-top: 1px solid #3c4766; padding-top: 6px; outline: none; scroll-margin-block: 14px; }
.auto-inline h2 { font-size: 1.03rem; letter-spacing: -.015em; }
.auto-inline .close { border-radius: 8px; width: 34px; height: 34px; }
.auto-inline .advanced {
  margin-left: auto; display: flex; align-items: center; gap: 6px; padding: 6px;
  min-height: 36px; border: 0; background: transparent; color: var(--mode); font-size: .88rem; font-weight: 600; cursor: pointer;
}
.advanced svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; }
.advanced:hover { text-decoration: underline; text-underline-offset: 3px; }
.quick-fields { display: grid; gap: 10px; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }
.quick-fields label { font-size: .87rem; font-weight: 550; color: #dee4f7; }
.quick-fields input { margin-top: 5px; font-size: 1rem; }
.auto-inline p { margin: 0; font-size: .84rem; line-height: 1.35; overflow-wrap: anywhere; }
.quick-fields span, .cap span, .notice { color: var(--muted); font-weight: 400; }
.cap { display: flex; justify-content: space-between; gap: 3px 8px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.cap strong { color: var(--mode); font-weight: 600; }
.auto-inline .notice { font-size: .8rem; text-align: center; }
.additional { color: #dce5fc; }
</style>
