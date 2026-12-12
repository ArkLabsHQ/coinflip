<template>
  <time class="round-clock" :datetime="'PT' + elapsed + 'S'" aria-hidden="true">{{ elapsed }}s</time>
</template>

<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue'

const props = defineProps<{ started: number }>()
const elapsed = ref(0)
let timer: ReturnType<typeof setTimeout>
function tick() {
  const ms = Math.max(0, performance.now() - props.started)
  elapsed.value = Math.floor(ms / 1000)
  timer = setTimeout(tick, 1000 - ms % 1000)
}
watch(() => props.started, () => { clearTimeout(timer); tick() }, { immediate: true })
onUnmounted(() => clearTimeout(timer))
</script>
