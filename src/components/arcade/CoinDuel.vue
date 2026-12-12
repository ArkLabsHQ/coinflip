<template>
  <dialog ref="dialog" class="coin-duel" :aria-labelledby="titleId" :aria-describedby="descriptionId" @cancel.prevent="emit('close')" @click.self="emit('close')">
    <div class="duel-body">
      <header class="duel-header">
        <div>
          <h2 :id="titleId">Coinflip Duel</h2>
          <p :id="descriptionId">Practice only · No sats at stake</p>
        </div>
        <button type="button" class="duel-close" aria-label="Leave duel" autofocus @click="emit('close')">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
            <path d="m5 5 10 10M15 5 5 15" />
          </svg>
        </button>
      </header>

      <section class="duel-seats" aria-label="Duel seats">
        <div v-for="seat in seats" :key="seat.role" class="duel-seat" :class="{ 'is-winner': outcome === seat.side }">
          <span class="duel-chip" :class="{ 'is-tails': seat.side }" aria-hidden="true">{{ seat.side ? 'T' : 'H' }}</span>
          <div>
            <span class="duel-seat-label">{{ seat.label }}</span>
            <strong>{{ faces[seat.side] }}</strong>
          </div>
        </div>
      </section>

      <div class="duel-table">
        <ArcadeStage game="coin" class="duel-stage" :code="hostSide" :spinning="phase === 'drawing'" :roll="outcome" />
        <div class="duel-status" role="status">
          <strong v-if="outcome !== undefined" class="duel-result">{{ faces[outcome] }} · {{ winner }}</strong>
          <strong v-else>{{ message }}</strong>
          <span v-if="room?.round" class="duel-round">Quicknet round {{ room.round.toLocaleString() }}<template v-if="outcome !== undefined"> · Verified</template></span>
        </div>
      </div>

      <form v-if="phase === 'setup'" class="duel-controls" @submit.prevent="makeInvite(selected)">
        <fieldset class="casino-fieldset" :disabled="busy !== null">
          <legend>Choose your side</legend>
          <div class="casino-side-buttons">
            <label v-for="(face, index) in faces" :key="face" :class="{ chosen: selected === index }">
              <input v-model="selected" type="radio" name="duel-side" :value="index" />
              {{ face }}
            </label>
          </div>
        </fieldset>
        <button type="submit" class="casino-primary" :disabled="busy !== null">{{ busy === 'creating' ? 'Creating invite…' : 'Create invite' }}</button>
      </form>

      <div v-else-if="phase === 'waiting' && inviteLink" class="duel-controls duel-invite">
        <label :for="inviteId">Invite link</label>
        <div class="duel-link">
          <input :id="inviteId" ref="linkField" :value="inviteLink" type="text" readonly spellcheck="false" @click="selectLink" />
          <button type="button" class="casino-secondary" @click="copyLink">Copy link</button>
        </div>
        <p class="duel-copy-status" role="status">{{ copyStatus || 'Send this link to a friend. It lasts 15 minutes.' }}</p>
      </div>

      <div v-else-if="phase === 'invite' && room" class="duel-controls">
        <button type="button" class="casino-primary" :disabled="busy !== null" @click="act('joining', join)">Join as {{ faces[guestSide] }}</button>
      </div>

      <div v-else-if="phase === 'verified' || phase === 'expired'" class="duel-controls">
        <button type="button" class="casino-primary" :disabled="busy !== null" @click="makeInvite(mySide)">{{ nextAction }}</button>
      </div>

      <div v-else-if="phase === 'error'" class="duel-controls">
        <button type="button" class="casino-secondary" :disabled="busy !== null" @click="tryAgain">Retry</button>
      </div>
      <p v-if="error || actionError" class="duel-error" role="alert">{{ error || actionError }}</p>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import ArcadeStage from './ArcadeStage.vue'
import { useCoinDuel } from '@/composables/useCoinDuel'

type Side = 0 | 1
type Operation = 'creating' | 'joining' | 'retrying'

const props = defineProps<{ initialSide: Side }>()
const emit = defineEmits<{ close: [] }>()
const { room, role, phase, error, roll, create, join, retry } = useCoinDuel()
const titleId = useId()
const descriptionId = useId()
const inviteId = useId()
const dialog = ref<HTMLDialogElement>()
const linkField = ref<HTMLInputElement>()
const selected = ref<Side>(props.initialSide)
const busy = ref<Operation | null>(null)
const actionError = ref('')
const copyStatus = ref('')
const faces = ['Heads', 'Tails'] as const
const hostSide = computed(() => room.value?.side ?? selected.value)
const guestSide = computed<Side>(() => hostSide.value === 0 ? 1 : 0)
const mySide = computed(() => role.value === 'guest' ? guestSide.value : role.value === 'host' ? hostSide.value : selected.value)
const outcome = computed<Side | undefined>(() =>
  phase.value === 'verified' && (roll.value === 0 || roll.value === 1) ? roll.value : undefined,
)
const winningSeat = computed(() => outcome.value === hostSide.value ? 'host' : 'guest')
const winner = computed(() => role.value === winningSeat.value ? 'You won' : winningSeat.value === 'host' ? 'Host won' : 'Guest won')
const seats = computed(() => [
  { role: 'host', side: hostSide.value, label: role.value === 'host' || phase.value === 'setup' ? 'Host · You' : 'Host' },
  { role: 'guest', side: guestSide.value, label: role.value === 'guest' ? 'Guest · You' : room.value?.guest ? 'Guest' : 'Guest · Open' },
])
const inviteLink = computed(() => room.value ? new URL('/?duel=' + room.value.id, window.location.origin).href : '')
const nextAction = computed(() => {
  if (busy.value === 'creating') return 'Creating invite…'
  return phase.value === 'verified' && role.value !== 'spectator' ? 'Rematch' : 'Create invite'
})
const message = computed(() => {
  if (phase.value === 'drawing') return 'Waiting for the verified draw…'
  if (busy.value === 'creating') return 'Creating invite…'
  if (busy.value === 'joining') return 'Joining duel…'
  if (busy.value === 'retrying') return 'Checking duel…'
  switch (phase.value) {
    case 'setup': return 'One flip decides the winner'
    case 'waiting': return 'Waiting for a friend'
    case 'invite': return 'Your friend picked ' + faces[hostSide.value]
    case 'expired': return 'This invite has expired'
    case 'error': return 'Duel connection interrupted'
    default: return 'Opening duel…'
  }
})

let previousFocus: HTMLElement | null = null
onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  dialog.value?.showModal()
})
onBeforeUnmount(() => {
  dialog.value?.close()
  previousFocus?.focus()
})

watch(() => room.value?.id, () => { copyStatus.value = '' })

async function act(operation: Operation, run: () => Promise<void>) {
  if (busy.value) return
  busy.value = operation
  actionError.value = ''
  try {
    await run()
  } catch {
    actionError.value = 'The duel is temporarily unavailable. Please try again.'
  } finally {
    busy.value = null
  }
}

function makeInvite(side: Side) {
  selected.value = side
  return act('creating', () => create(side))
}

function tryAgain() {
  return act('retrying', retry)
}

function selectLink() {
  linkField.value?.focus()
  linkField.value?.select()
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(inviteLink.value)
    copyStatus.value = 'Link copied'
  } catch {
    selectLink()
    copyStatus.value = 'Link selected. Copy it to send your invite.'
  }
}
</script>

<style scoped>
.coin-duel {
  width: min(460px, calc(100vw - 24px));
  max-height: calc(100dvh - 24px);
  margin: auto;
  padding: 0;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid #46506e;
  border-radius: 19px;
  background: #171d32;
  color: var(--ink);
  box-shadow: 0 20px 70px #080915b8;
}
.coin-duel::backdrop { background: #090b17d4; }
.duel-body { display: grid; gap: 16px; padding: 22px; }
.duel-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.duel-header h2 { font-size: 1.53rem; font-weight: 720; line-height: 1.12; letter-spacing: -.035em; }
.duel-header p { color: var(--muted); font-size: .83rem; margin-top: 6px; }
.duel-close {
  flex: 0 0 40px;
  display: grid;
  place-items: center;
  height: 40px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: #222b46;
  color: var(--muted);
  cursor: pointer;
}
.duel-close:hover { background: var(--surface-hover); color: var(--ink); }
.duel-close svg { width: 18px; height: 18px; }
.duel-seats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.duel-seat {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #1e2640;
}
.duel-seat strong, .duel-seat-label { display: block; }
.duel-seat strong { font-size: .94rem; font-weight: 680; }
.duel-seat-label { color: #b7c1d9; font-size: .76rem; }
.duel-seat.is-winner { border-color: #56b79d; background: #1b323b; }
.duel-chip {
  display: grid;
  place-items: center;
  flex: 0 0 32px;
  height: 32px;
  border: 1px solid #f3cb88;
  border-radius: 50%;
  background: #4a3628;
  color: #ffe1a2;
  font-size: .82rem;
  font-weight: 760;
}
.duel-chip.is-tails { background: #352c4c; border-color: #b9a2df; color: #e6d7f8; }
.duel-table { overflow: hidden; border: 1px solid #3c4564; border-radius: 12px; }
.duel-table .duel-stage { height: clamp(135px, 40vw, 182px); }
.duel-table .duel-stage :deep(.arcade-scene) { width: min(480px, 112%); height: 112%; }
.duel-status {
  display: grid;
  place-content: center;
  min-height: 60px;
  padding: 6px 12px;
  background: #141a2d;
  text-align: center;
}
.duel-status strong { font-weight: 650; }
.duel-status .duel-result { color: var(--green-lit); }
.duel-round { color: var(--muted); font-size: .83rem; font-variant-numeric: tabular-nums; }
.duel-controls { display: grid; gap: 10px; }
.duel-controls legend, .duel-controls > label { color: var(--muted); font-size: .85rem; font-weight: 600; }
.duel-controls .casino-secondary { min-height: 44px; }
.duel-invite { gap: 6px; }
.duel-link { display: grid; grid-template-columns: minmax(0, 1fr) max-content; align-items: stretch; gap: 8px; }
.duel-link input {
  min-width: 0;
  width: 100%;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: #10152a;
  color: var(--ink);
  padding: 0 9px;
  font: .81rem var(--ui);
}
.duel-copy-status { color: var(--muted); font-size: .85rem; }
.duel-error { color: #ffac9a; overflow-wrap: anywhere; font-size: .85rem; }
@media (max-width: 420px) {
  .duel-body { padding: 15px; gap: 12px; }
  .duel-close { height: 44px; flex-basis: 44px; }
  .duel-header p { max-width: 27ch; }
}
</style>
