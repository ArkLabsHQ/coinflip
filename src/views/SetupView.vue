<template>
  <div class="splash-page">
    <div v-if="!mode" class="splash-hero">
      <RouterLink class="setup-home" to="/" aria-label="CoinFlip home">₿</RouterLink>
      <h1 class="splash-title">
        {{ isBankrollSetup ? 'Your pool shares' : 'Set up your wallet' }}
      </h1>
      <p v-if="isFundedSetup" class="splash-tagline">
        Join the community bankroll, manage your shares, or play against the
        pool. Your wallet holds the keys and signs each contribution or wager.
      </p>
      <p v-else-if="isBankrollSetup" class="splash-tagline">
        Create or restore a wallet to watch an existing bankroll and see the
        shares you own. You can explore the practice pool without a wallet.
      </p>
      <p v-else class="splash-tagline">Sign {{ isLiquiditySetup ? 'pool deposits and withdrawals' : 'wagers' }} with an Arkade wallet in this browser. Save a backup to keep access to your funds and recovery paths.</p>

      <div class="splash-cta">
        <button class="btn-gold btn-lg" @click="mode = 'create'">
          {{ isFundedSetup ? 'Create wallet for bankroll' : isBankrollSetup ? 'Create wallet to watch a bankroll' : isLiquiditySetup ? 'Create wallet for the pool' : 'Create wallet to play' }}
        </button>
        <button class="btn-text" @click="mode = 'restore'">
          I already have a key
        </button>
      </div>

      <div class="splash-footer">
        <router-link :to="isBankrollSetup ? '/bankroll?view=practice' : isLiquiditySetup ? '/pool' : '/'" class="link-muted">{{ isBankrollSetup ? 'Practice without a wallet' : isLiquiditySetup ? 'Back to the pool' : 'Back to the table' }}</router-link>
        <router-link to="/how-it-works" class="link-muted">How it works</router-link>
        <span class="dot">&middot;</span>
        <a href="https://github.com/ArkLabsHQ/coinflip" target="_blank" rel="noopener" class="link-muted">Open source</a>
      </div>
    </div>

    <!-- The two existing flows (create / restore) live in their own card
         when picked, so the splash hero gets the full canvas. -->
    <div v-else class="setup-card casino-card-glow">
      <div class="setup-brand">
        <span class="brand-icon">&#x20BF;</span>
      </div>
      <h1 class="setup-title">{{ mode === 'create' ? 'Create wallet' : 'Restore wallet' }}</h1>
      <p class="setup-subtitle text-muted">
        {{ mode === 'create' ? 'A fresh keypair, stored in your browser only.' : 'Paste your recovery phrase (or nsec) to recover an existing wallet.' }}
      </p>

      <!-- Create flow -->
      <div v-if="mode === 'create'" class="setup-form">
        <div class="warning-box">
          Your recovery phrase will be shown once. Save it securely!
        </div>
        <button class="btn-gold btn-lg" @click="createWallet" style="width:100%">
          Generate Wallet
        </button>
        <button class="btn-outline" @click="mode = ''" style="width:100%">Back</button>
      </div>

      <!-- Restore flow -->
      <div v-if="mode === 'restore'" class="setup-form">
        <input class="input" type="text" v-model="privateKey" placeholder="Recovery phrase or nsec…" />
        <div v-if="error" class="error-msg">{{ error }}</div>
        <button class="btn-primary btn-lg" :disabled="!privateKey" @click="restoreWallet" style="width:100%">
          Restore
        </button>
        <button
          v-if="credentialBackupSupported"
          class="btn-outline"
          @click="importFromBrowser"
          style="width:100%"
        >
          Import from browser
        </button>
        <button class="btn-outline" @click="mode = ''" style="width:100%">Back</button>
      </div>
    </div>

    <!-- Private Key Modal -->
    <transition name="fade">
      <div v-if="showPrivateKey" class="overlay">
        <div class="setup-card casino-card-glow modal-card">
          <h2 class="modal-title text-gold">Your Recovery Phrase</h2>
          <p class="modal-desc text-muted">Save these 12 words securely, in order. They are the only way to recover your wallet!</p>
          <div class="key-box" @click="copyKey">
            <ol class="mnemonic-grid">
              <li v-for="(word, i) in phraseWords" :key="i" class="mnemonic-word">{{ word }}</li>
            </ol>
            <span class="key-hint">Click to copy all</span>
          </div>
          <!-- Optional extra backup: the browser's password manager (Chromium + HTTPS). -->
          <button
            v-if="credentialBackupSupported && !savedToBrowser"
            class="btn-outline"
            @click="saveToBrowser"
            style="width:100%"
          >
            Also save to browser
          </button>
          <p v-else-if="savedToBrowser" class="browser-saved-note">&#x2713; Sent to your browser &mdash; check your saved passwords to confirm</p>
          <label class="checkbox-label">
            <input type="checkbox" v-model="hasBackedUp" />
            I have safely stored my recovery phrase
          </label>
          <button class="btn-gold btn-lg" :disabled="!hasBackedUp" @click="onConfirm" style="width:100%">
            Continue
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<script lang="ts">
import { defineComponent, ref, computed } from 'vue'
import { useStore } from 'vuex'
import { useRoute, useRouter } from 'vue-router'
import { setupDestination, setupReturnTo } from '@/router/guard'
import { copyToClipboard } from '@/utils/clipboard'
import {
  isCredentialBackupSupported,
  saveWalletToBrowser,
  importWalletFromBrowser,
} from '@/utils/credentialBackup'

export default defineComponent({
  name: 'SetupView',
  setup() {
    const store = useStore()
    const router = useRouter()
    const route = useRoute()
    const returnTo = computed(() => setupReturnTo(route.query.returnTo))
    const isBankrollSetup = computed(() => returnTo.value === '/bankroll')
    const isLiquiditySetup = computed(() => returnTo.value === '/pool')
    const isFundedSetup = computed(() => isBankrollSetup.value && route.query.poolView === 'pool')
    const destination = computed(() => setupDestination(route.query.returnTo, route.query.poolView))
    const mode = ref('')
    const privateKey = ref('')
    const error = ref('')
    const showPrivateKey = ref(false)
    const newPrivateKey = ref('')
    const hasBackedUp = ref(false)
    // The recovery phrase split into words for the numbered backup grid.
    const phraseWords = computed(() => newPrivateKey.value.trim().split(/\s+/).filter(Boolean))

    // Optional browser-password-manager backup (Chromium + HTTPS only). Evaluated
    // once — support can't change mid-session. Hidden entirely when unsupported.
    const credentialBackupSupported = isCredentialBackupSupported()
    const savedToBrowser = ref(false)

    async function createWallet() {
      await store.dispatch('createNewWallet')
      // New wallets are mnemonic-backed; show the recovery phrase as the backup.
      newPrivateKey.value = store.getters.walletMnemonic
      showPrivateKey.value = true
    }

    async function restoreWallet() {
      try {
        await store.dispatch('restoreWallet', privateKey.value)
        router.push(destination.value)
      } catch {
        error.value = 'Invalid recovery phrase or key'
      }
    }

    async function copyKey() {
      await copyToClipboard(newPrivateKey.value)
    }

    function onConfirm() {
      if (hasBackedUp.value) {
        showPrivateKey.value = false
        router.push(destination.value)
      }
    }

    // Save the recovery phrase (or the legacy nsec) to the browser's password
    // manager — a synced, one-tap-restorable backup ALONGSIDE the written phrase.
    async function saveToBrowser() {
      const secret = store.getters.walletMnemonic || store.getters.walletPrivateKeyEncoded
      const id = store.getters.walletPublicKey
      if (!secret || !id) return
      try {
        savedToBrowser.value = await saveWalletToBrowser(secret, id)
      } catch {
        // store() can reject (e.g. the user dismisses the browser's own save
        // prompt) — leave the button available so they can retry.
      }
    }

    // Pull a previously-saved secret from the browser picker and run it straight
    // through the existing restore path (mnemonic / nsec / hex all accepted).
    async function importFromBrowser() {
      try {
        const secret = await importWalletFromBrowser()
        if (!secret) return // unsupported, nothing stored, or picker dismissed
        privateKey.value = secret
        await restoreWallet()
      } catch {
        error.value = 'Could not import from your browser'
      }
    }

    return {
      mode, privateKey, error,
      isBankrollSetup, isFundedSetup, isLiquiditySetup,
      showPrivateKey, newPrivateKey, hasBackedUp, phraseWords,
      credentialBackupSupported, savedToBrowser,
      createWallet, restoreWallet, copyKey, onConfirm,
      saveToBrowser, importFromBrowser,
    }
  },
})
</script>

<style scoped>
.setup-card {
  max-width: 440px;
  width: 100%;
  text-align: center;
  padding: 44px 36px;
}

.setup-brand {
  margin-bottom: 20px;
}

.brand-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  font-size: 1.8rem;
  font-weight: 800;
  color: var(--gold);
  background: rgba(247, 201, 72, 0.08);
  border: 1.5px solid rgba(247, 201, 72, 0.15);
  border-radius: 16px;
}

.setup-title {
  font-size: 1.5rem;
  font-weight: 700;
  margin-bottom: 6px;
  color: var(--text);
}

.setup-subtitle {
  font-size: 0.9rem;
  margin-bottom: 36px;
}

.splash-page {
  /* See casino.scss: `dvh` is the visible viewport on mobile. The last of the
     four shells that used `vh`; leaving it would keep forcing a taller-than-
     visible splash on phones. */
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 20px 56px;
  background: #111c21;
}
.splash-hero {
  max-width: 560px;
  width: 100%;
  text-align: center;
}
.setup-home {
  display: inline-grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border: 1px solid #e8ba72;
  border-radius: 50%;
  color: #e8ba72;
  font-size: 1.4rem;
  text-decoration: none;
  margin-bottom: 20px;
}
.splash-title {
  font: 400 clamp(2.4rem, 8vw, 3.75rem)/1 'Instrument Serif', Georgia, serif;
  letter-spacing: -0.02em;
  color: var(--text);
  margin: 0 0 18px;
}
.splash-tagline {
  font-size: 1rem;
  line-height: 1.55;
  color: var(--text-dim);
  margin: 0 auto 32px;
  max-width: 460px;
}
.splash-cta {
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: center;
  margin-bottom: 22px;
}
.splash-cta .btn-gold {
  width: 100%;
  max-width: 340px;
  font-size: 1rem;
  padding: 15px 24px;
  background: #e8ba72;
}
.btn-text {
  background: none;
  border: none;
  color: #a7b9b9;
  font-size: 0.85rem;
  cursor: pointer;
  padding: 6px 10px;
  font-family: inherit;
}
.btn-text:hover { color: var(--gold); }
.splash-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 10px;
  font-size: 0.78rem;
  color: var(--text-muted);
}
.splash-footer .dot { color: var(--text-muted); opacity: 0.5; }
.link-muted {
  color: #a7b9b9;
  text-decoration: none;
}
.link-muted:hover { color: var(--gold); }

@media (max-width: 560px) {
  .splash-tagline { font-size: 0.92rem; }
}

.setup-form {
  margin-top: 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.warning-box {
  background: rgba(247, 201, 72, 0.06);
  border: 1px solid rgba(247, 201, 72, 0.12);
  color: var(--gold);
  padding: 14px 16px;
  border-radius: 10px;
  font-size: 0.85rem;
  line-height: 1.4;
}

.error-msg {
  color: var(--red);
  font-size: 0.8rem;
}

.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.80);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  padding: 16px;
  backdrop-filter: blur(4px);
}

.modal-card {
  animation: slideUp 0.3s ease;
}

.modal-title {
  font-size: 1.15rem;
  font-weight: 700;
  margin-bottom: 4px;
}

.modal-desc {
  font-size: 0.85rem;
  margin-bottom: 16px;
}

.key-box {
  background: var(--bg);
  border: 1px solid var(--border-light);
  border-radius: 10px;
  padding: 16px;
  margin-bottom: 16px;
  cursor: pointer;
  transition: all 0.2s;
  word-break: break-all;
}

.key-box:hover {
  border-color: var(--blue);
  box-shadow: 0 0 0 3px var(--blue-glow);
}

.key-box code {
  font-size: 0.8rem;
  display: block;
  margin-bottom: 8px;
  line-height: 1.5;
}

.mnemonic-grid {
  list-style: none;
  counter-reset: word;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px 10px;
  margin: 0 0 10px;
  padding: 0;
  text-align: left;
}
.mnemonic-word {
  counter-increment: word;
  font-family: monospace;
  font-size: 0.8rem;
  color: var(--text);
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.mnemonic-word::before {
  content: counter(word);
  color: var(--text-muted);
  font-size: 0.65rem;
  min-width: 14px;
  text-align: right;
}
.key-hint {
  font-size: 0.7rem;
  color: var(--text-muted);
}

.browser-saved-note {
  font-size: 0.8rem;
  color: var(--gold);
  text-align: center;
  margin: 0;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.85rem;
  color: var(--text-muted);
  justify-content: center;
  margin-bottom: 4px;
}

.checkbox-label input {
  accent-color: var(--gold);
  width: 16px;
  height: 16px;
}

@keyframes slideUp {
  from { opacity: 0; transform: translateY(16px); }
  to { opacity: 1; transform: translateY(0); }
}
</style>
