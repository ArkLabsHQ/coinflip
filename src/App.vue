<template>
  <div class="app" :class="{ 'casino-site': casinoRoute }">
    <header v-if="casinoRoute" class="casino-nav">
      <div class="casino-nav-inner">
        <RouterLink class="casino-logo" to="/" aria-label="CoinFlip home"><svg viewBox="0 0 42 38" fill="none" aria-hidden="true"><path d="M37 9a15 15 0 1 0-5 24l-4-7a8 8 0 1 1 3-12z" fill="#ffb331"/><path d="M36 5a15 15 0 1 0-5 24l-4-7a8 8 0 1 1 3-12z" fill="#ffe59a"/><path d="M26 3 14 21h8l-3 15 15-22h-9l7-11z" fill="#ffbc42" stroke="#13172b" stroke-width="1.8" stroke-linejoin="round"/></svg>CoinFlip</RouterLink>
        <nav class="casino-nav-links" aria-label="Casino">
          <RouterLink to="/">Games</RouterLink>
          <RouterLink to="/pool">Liquidity pool</RouterLink>
          <RouterLink to="/how-it-works">How it works</RouterLink>
        </nav>
        <button v-if="isInitialized" type="button" class="casino-wallet-button" @click="walletOpen = true" :title="connTitle" aria-label="Open wallet">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M20 8H5a2 2 0 0 1 0-4h13v4M3 6v12a2 2 0 0 0 2 2h15V8m0 4h-5a2 2 0 0 0 0 4h5" stroke-linejoin="round" /><path d="M15 14h.01" stroke-linecap="round" /></svg>
          <span v-if="balanceKnown">{{ formatSats(walletBalance) }} <small>sats</small></span>
          <span v-else>Wallet</span>
        </button>
        <RouterLink v-else class="casino-wallet-button" :to="setupLink">Wallet</RouterLink>
      </div>
    </header>

    <button v-if="!casinoRoute && isInitialized && !hasPageWallet" class="float-pill mono" @click="walletOpen = true" :title="connTitle">
      <span class="conn-dot" :class="arkStatus"></span>
      <span class="wallet-ico" aria-hidden="true">👛</span>
      <span class="balance-num">{{ balanceKnown ? formatSats(walletBalance) : '—' }}</span>
      <span class="balance-unit">sats</span>
      <span class="pill-caret" aria-hidden="true">›</span>
    </button>

    <router-view v-slot="{ Component }">
      <transition name="fade" mode="out-in">
        <component :is="Component" @open-wallet="walletOpen = true" />
      </transition>
    </router-view>

    <footer v-if="casinoRoute" class="casino-footer">
      <div class="casino-footer-inner">
        <RouterLink to="/classic">Classic games</RouterLink>
        <RouterLink to="/bankroll">Legacy pool</RouterLink>
        <a href="https://github.com/ArkLabsHQ/coinflip" target="_blank" rel="noopener noreferrer">Source code</a>
        <span class="casino-footer-network">Arkade<span v-if="network"> · {{ network }}</span></span>
      </div>
    </footer>

    <router-link v-if="isInitialized && $route.path === '/history'" to="/classic" class="corner-link history-corner">
      &laquo; play
    </router-link>

    <WalletDrawer v-model:open="walletOpen" :dismissible="!forceWalletOpen" />
  </div>
</template>

<script lang="ts">
import { defineComponent, computed, ref, watch, onBeforeUnmount } from 'vue'
import { useStore } from 'vuex'
import { useRoute, useRouter } from 'vue-router'
import WalletDrawer from '@/components/WalletDrawer.vue'
import '@fontsource-variable/outfit'
import '@fontsource/barlow-condensed/latin-800-italic.css'
import '@/assets/styles/beacon-casino.css'
import '@/assets/styles/arcade.css'
import { useBankrollPool } from '@/composables/useBankrollPool'
import { useFundedPool } from '@/composables/useFundedPool'

export default defineComponent({
  name: 'App',
  components: { WalletDrawer },
  setup() {
    const store = useStore()
    const route = useRoute()
    const router = useRouter()
    const stopPool = useBankrollPool().start(store)
    onBeforeUnmount(stopPool)
    const stopFundedPool = useFundedPool().start(store)
    onBeforeUnmount(stopFundedPool)
    const isInitialized = computed(() => store.state.wallet?.isInitialized)
    const walletBalance = computed(() => {
      const settled = store.getters['ark/balance']
      return settled !== undefined ? Number(settled) : (store.state.walletBalance || 0)
    })
    const arkStatus = computed(() => store.state.ark?.status as string)
    const balanceKnown = computed(() => arkStatus.value === 'connected' && store.state.ark?.balanceSynced === true)
    const isPlayRoute = computed(() => route.path === '/classic')
    const hasPageWallet = computed(() => isPlayRoute.value || route.path === '/bankroll')
    const casinoRoute = computed(() => ['/', '/pool', '/how-it-works'].includes(route.path))
    const setupLink = computed(() => route.path === '/pool' ? { path: '/setup', query: { returnTo: '/pool' } } : '/setup')
    const network = computed(() => arkStatus.value === 'connected' ? store.state.ark?.info?.network : undefined)
    watch(() => [route.path, route.query.view, isInitialized.value, store.state.wallet?.publicKey], () => {
      const needsWallet = route.path === '/' || route.path === '/pool' || (route.path === '/bankroll' && route.query.view !== 'practice')
      if (needsWallet && isInitialized.value && arkStatus.value === 'disconnected') {
        void store.dispatch('ark/checkConnection').catch(() => {})
      }
    }, { immediate: true })
    const connTitle = computed(() => {
      if (arkStatus.value === 'connected') return 'Connected to Ark'
      if (arkStatus.value === 'connecting') return 'Connecting…'
      if (arkStatus.value === 'error') return store.state.ark?.lastError?.message || 'Connection error'
      return 'Disconnected'
    })

    const walletOpen = ref(false)

    // SDK balances can report zero before the first completed sync.
    const looksUnfunded = computed(() =>
      isInitialized.value
      && isPlayRoute.value
      && arkStatus.value === 'connected'
      && store.state.ark?.balanceSynced === true
      && walletBalance.value === 0,
    )
    const forceWalletOpen = looksUnfunded
    watch(looksUnfunded, (unfunded, wasUnfunded) => {
      if (unfunded) walletOpen.value = true
      else if (wasUnfunded && !isPlayRoute.value) walletOpen.value = false
    }, { immediate: true })

    // Deep-link support: /wallet (legacy) or /?wallet=open both open the drawer.
    function maybeOpenFromRoute() {
      if (route.path === '/wallet' || route.query.wallet === 'open') {
        walletOpen.value = true
        if (route.path === '/wallet') router.replace('/')
      }
    }
    watch(() => [route.path, route.query.wallet], maybeOpenFromRoute, { immediate: true })

    watch(walletOpen, (open) => {
      if (!open && route.query.wallet) {
        const q = { ...route.query }; delete q.wallet
        router.replace({ query: q })
      }
    })

    function formatSats(n: number): string { return n.toLocaleString() }

    return { isInitialized, walletBalance, balanceKnown, formatSats, walletOpen, forceWalletOpen, arkStatus, connTitle, hasPageWallet, casinoRoute, setupLink, network }
  },
})
</script>

<style lang="scss">
@import '@/assets/styles/casino.scss';

.app {
  // See casino.scss: `dvh` is the visible viewport on mobile, `vh` is the taller
  // chrome-hidden one. All three shells (body, #app, .app) must agree, or the
  // tallest still forces the page to scroll.
  min-height: 100vh;
  min-height: 100dvh;
  position: relative;
}

.float-pill {
  position: fixed;
  top: 18px;
  right: 18px;
  z-index: 50;
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--bg-elevated);
  /* Stronger, always-on affordance so it reads as a tappable wallet button. */
  border: 1px solid var(--gold-dim, #d4a530);
  color: var(--text);
  padding: 8px 12px 8px 14px;
  border-radius: 999px;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.18s ease;
  backdrop-filter: blur(10px);
  box-shadow: 0 0 0 1px rgba(247, 201, 72, 0.08), 0 4px 14px rgba(0, 0, 0, 0.35);
  &:hover {
    border-color: var(--gold);
    box-shadow: 0 0 16px var(--gold-glow);
    transform: translateY(-1px);
    .pill-caret { transform: translateX(2px); color: var(--gold); }
  }
  .wallet-ico { font-size: 0.95rem; line-height: 1; }
  .balance-num { color: var(--gold); }
  .balance-unit { color: var(--text-muted); font-size: 0.72rem; }
  .pill-caret { color: var(--text-muted); font-size: 1.1rem; line-height: 1; transition: transform 0.18s ease, color 0.18s ease; }
}

/* Widescreen: the top-right corner is far from the centered content column and
   easy to miss — align the pill to the middle-top, matching the layout container. */
@media (min-width: 768px) {
  .float-pill {
    left: 50%;
    right: auto;
    transform: translateX(-50%);
    &:hover { transform: translateX(-50%) translateY(-1px); }
  }
}

.mode-switch {
  position: fixed;
  top: 18px;
  left: 18px;
  z-index: 50;
  display: flex;
  gap: 2px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-light);
  border-radius: 999px;
  padding: 3px;
  backdrop-filter: blur(10px);

  .mode-link {
    color: var(--text-muted);
    text-decoration: none;
    font-size: 0.78rem;
    font-weight: 700;
    letter-spacing: 1px;
    padding: 5px 14px;
    border-radius: 999px;
    transition: all 0.18s ease;
    &:hover { color: var(--text); }
    &.active {
      background: rgba(247, 201, 72, 0.14);
      color: var(--gold);
      box-shadow: 0 0 8px var(--gold-glow);
    }
  }
}

.conn-dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--text-muted);
  &.connected { background: var(--green, #22c55e); box-shadow: 0 0 6px rgba(34, 197, 94, 0.6); }
  &.connecting { background: var(--blue); animation: pulse 1.4s ease-in-out infinite; }
  &.error { background: var(--red); }
}
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }

.corner-link {
  position: fixed;
  bottom: 14px;
  left: 18px;
  z-index: 40;
  color: var(--text-muted);
  text-decoration: none;
  font-size: 0.7rem;
  letter-spacing: 2px;
  text-transform: uppercase;
  padding: 4px 8px;
  border-radius: 6px;
  transition: color 0.18s;
  &:hover { color: var(--gold); }
}

.fade-enter-active, .fade-leave-active { transition: opacity 0.2s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
