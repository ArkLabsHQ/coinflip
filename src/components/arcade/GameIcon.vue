<template>
  <svg viewBox="0 0 56 52" fill="none" aria-hidden="true" class="game-icon">
    <g v-if="game === 'slots'" transform="rotate(-9 30 25)">
      <rect x="4" y="12" width="46" height="32" rx="8" fill="#b62956"/>
      <rect x="4" y="8" width="46" height="32" rx="8" fill="#ff7696" stroke="#ffb5b6" stroke-width="2"/>
      <g v-for="i in [0,1,2]" :key="i" :transform="'translate('+(i*13+8)+' 13)'">
        <rect width="12" height="22" rx="3" fill="#fff1df"/>
        <path d="M2 7h8L5 17" stroke="#e33951" stroke-linejoin="round" stroke-width="2.8"/>
      </g>
      <path d="M51 25h3V11" stroke="#ffca59" stroke-width="2.5"/><circle cx="53" cy="10" r="3" fill="#ff6895"/>
    </g>
    <g v-else-if="game === 'coin'" transform="rotate(18 28 26)">
      <ellipse cx="30" cy="27" rx="19" ry="22" fill="#b86a25"/><ellipse cx="26" cy="25" rx="18" ry="21" fill="#ffbe3d" stroke="#ffe59c" stroke-width="2"/>
      <ellipse cx="26" cy="25" rx="14" ry="17" stroke="#d78622" stroke-width="1.8"/>
      <path d="M20 17h8c7 0 7 8 0 8h-6 7c7 0 7 8 0 8h-9m3-16v16m2-19v3m4-3v3m-4 16v3m4-3v3" stroke="#fff4cc" stroke-width="3" stroke-linecap="round"/>
    </g>
    <g v-else-if="game === 'dice'" transform="rotate(-13 28 26)">
      <path d="M7 16 24 6l21 8 2 24-19 10-19-9z" fill="#33adac"/>
      <path d="M7 16 24 6l21 8-18 10z" fill="#c0fff0"/><path d="m7 16 20 8 1 24-19-9z" fill="#66e5c4"/>
      <path d="M26 15h1m-13 9h.1m3 8h.1m5 7h.1m11-10h.1m7 5h.1" stroke="#185058" stroke-width="5" stroke-linecap="round"/>
    </g>
    <g v-else-if="game === 'wheel'">
      <circle cx="28" cy="27" r="21" fill="#5f42bb" stroke="#eac394" stroke-width="3"/>
      <path v-for="i in 4" :key="i" :transform="'rotate('+i*90+' 28 27)'" d="M28 27V8a19 19 0 0 1 13.44 5.56z" fill="#cebaff"/>
      <circle cx="28" cy="27" r="6" fill="#ffde8a"/><path d="M22 3h12l-6 13z" fill="#ff9267"/>
    </g>
    <g v-else-if="game === 'rocket'" transform="rotate(39 28 26)">
      <path d="M22 37 28 51l6-14" fill="#ffaf48"/>
      <path d="M19 24q-8 5-7 18l11-6h10l11 6q1-13-7-18" fill="#478cf1"/>
      <path d="M28 1Q13 14 21 37h14Q43 14 28 1" fill="#daedff"/>
      <path d="M20 14q2-9 8-13 6 4 8 13" fill="#5eaaff"/>
      <circle cx="28" cy="22" r="5" fill="#335baf" stroke="#8ccfff" stroke-width="2.5"/>
    </g>
    <g v-else transform="rotate(13 28 26)">
      <circle cx="28" cy="27" r="21" fill="#c24b32"/><circle cx="26" cy="24" r="20" fill="#ff894e"/>
      <circle cx="25" cy="23" r="13" fill="#fff3db"/><path d="M19 17h12l-8 14" stroke="#a23335" stroke-width="4" stroke-linejoin="round"/>
    </g>
  </svg>
</template>
<script setup lang="ts">
import type { ArcadeGame } from 'arkade-coinflip/beacon-market'
defineProps<{ game: ArcadeGame }>()
</script>
