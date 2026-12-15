<template>
  <div class="app casino-site">
    <header class="casino-nav">
      <div class="casino-nav-inner">
        <a class="casino-logo" :href="archivedPool ? '/' : arcadeBase" aria-label="CoinFlip home"><svg viewBox="0 0 42 38" fill="none" aria-hidden="true"><path d="M37 9a15 15 0 1 0-5 24l-4-7a8 8 0 1 1 3-12z" fill="#ffb331"/><path d="M36 5a15 15 0 1 0-5 24l-4-7a8 8 0 1 1 3-12z" fill="#ffe59a"/><path d="M26 3 14 21h8l-3 15 15-22h-9l7-11z" fill="#ffbc42" stroke="#13172b" stroke-width="1.8" stroke-linejoin="round"/></svg>CoinFlip</a>
        <nav class="casino-nav-links" aria-label="Casino">
          <a v-if="archivedPool" href="/">Games</a>
          <RouterLink v-else to="/">Games</RouterLink>
          <RouterLink to="/pool">Liquidity pool</RouterLink>
          <a v-if="archivedPool" href="/how-it-works">How it works</a>
          <RouterLink v-else to="/how-it-works">How it works</RouterLink>
        </nav>
        <button v-if="isInitialized" type="button" class="casino-wallet-button" @click="walletOpen = true" :title="connTitle" aria-label="Open wallet">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M20 8H5a2 2 0 0 1 0-4h13v4M3 6v12a2 2 0 0 0 2 2h15V8m0 4h-5a2 2 0 0 0 0 4h5" stroke-linejoin="round" /><path d="M15 14h.01" stroke-linecap="round" /></svg>
          <span v-if="balanceKnown">{{ walletBalance }} <small>sats</small></span>
          <span v-else>Wallet</span>
        </button>
        <RouterLink v-else class="casino-wallet-button" :to="setupLink">Wallet</RouterLink>
      </div>
    </header>

    <PoolSwitcher v-if="!hostedArcade && (route.path === '/' || route.path === '/pool')" />
    <router-view v-slot="{ Component }">
      <transition name="fade" @leave="leaveImmediately">
        <component :is="Component" @open-wallet="walletOpen = true" />
      </transition>
    </router-view>

    <footer class="casino-footer">
      <div class="casino-footer-inner">
        <a href="https://github.com/ArkLabsHQ/coinflip" target="_blank" rel="noopener noreferrer">Source code</a>
        <span class="casino-footer-network">Arkade<span v-if="network"> · {{ network }}</span></span>
      </div>
    </footer>

    <WalletDrawer v-if="isInitialized" v-model:open="walletOpen" />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, provide, ref, shallowReactive, watch } from 'vue'
import { useStore } from 'vuex'
import { useRoute, useRouter } from 'vue-router'
import { otherPoolsKey, type OtherPools } from '@/services/otherPools'
import { arcadeBase, archivedPool, hostedArcade } from '@/services/arcadeLane'
import '@fontsource-variable/outfit'
import '@fontsource/barlow-condensed/latin-800-italic.css'
import '@/assets/styles/beacon-casino.css'
import '@/assets/styles/arcade.css'

const PoolSwitcher = defineAsyncComponent(() => import('@/components/arcade/PoolSwitcher.vue'))
const WalletDrawer = defineAsyncComponent(() => import('@/components/WalletDrawer.vue').then(module => module.default))
provide(otherPoolsKey, shallowReactive<OtherPools>({}))
const store = useStore()
const route = useRoute()
const router = useRouter()
const isInitialized = computed(() => store.state.wallet.isInitialized)
const walletBalance = computed(() => Number(store.getters['ark/balance'] ?? 0).toLocaleString())
const arkStatus = computed(() => store.state.ark.status)
const balanceKnown = computed(() => arkStatus.value === 'connected' && store.state.ark.balanceSynced)
const setupLink = computed(() => {
  if (route.path === '/pool') return { path: '/setup', query: { returnTo: '/pool' } }
  if (typeof route.query.game === 'string') return { path: '/setup', query: { game: route.query.game } }
  return '/setup'
})
const network = computed(() => arkStatus.value === 'connected' ? store.state.ark.info?.network : undefined)
const connTitle = computed(() => {
  if (arkStatus.value === 'connected') return 'Connected to Arkade'
  if (arkStatus.value === 'connecting') return 'Connecting…'
  if (arkStatus.value === 'error') return store.state.ark.lastError?.message || 'Connection error'
  return 'Disconnected'
})
const walletOpen = ref(false)
provide('walletOpen', walletOpen)

function leaveImmediately(_element: Element, done: () => void) {
  done()
}

watch(() => [route.path, isInitialized.value, store.state.wallet.publicKey], () => {
  if ((route.path === '/' || route.path === '/pool') && isInitialized.value && arkStatus.value === 'disconnected') {
    void store.dispatch('ark/checkConnection').catch(() => undefined)
  }
}, { immediate: true })

watch([() => route.query.wallet, isInitialized], ([value, initialized]) => {
  if (!initialized) walletOpen.value = false
  else if (value === 'open') walletOpen.value = true
}, { immediate: true })

watch(walletOpen, open => {
  if (!open && route.query.wallet) {
    const query = { ...route.query }
    delete query.wallet
    void router.replace({ query })
  }
})
</script>

<style lang="scss">
@use '@/assets/styles/casino.scss';

.app {
  min-height: 100vh;
  min-height: 100dvh;
  position: relative;
  display: flex;
  flex-direction: column;
}

@media (max-width: 580px) {
  /* During practice, keep the pending ticket and play controls together above the fold. */
  .pool-switch:has(+ main .live-ticket) { order: 1; margin: 0 auto 18px; }
  .pool-switch:has(+ main .live-ticket) ~ .casino-footer { order: 2; }
}

.fade-enter-active { transition: opacity 120ms; }
.fade-enter-from { opacity: 0; }

@media (prefers-reduced-motion: reduce) {
  .fade-enter-active { transition: none; }
}
</style>
