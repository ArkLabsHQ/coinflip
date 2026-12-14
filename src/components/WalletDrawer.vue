<template>
  <transition name="drawer-overlay">
    <div v-if="open" class="drawer-backdrop" @click.self="close" />
  </transition>
  <transition name="drawer">
    <aside v-if="open" class="wallet-drawer" role="dialog" aria-label="Wallet" @keydown.esc="dismiss">
      <header class="drawer-header">
        <div>
          <div class="balance-eyebrow">Available balance<span v-if="networkName" class="network">{{ networkName === 'mutinynet' ? 'MutinyNet' : networkName }}</span></div>
          <div class="balance-amount" :title="balanceLabel" :aria-label="balanceLabel" aria-live="polite">
            {{ headerBalance }}
            <span class="balance-unit">sats</span>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="close-btn" @click="tab = 'settings'" aria-label="Settings" title="Wallet settings" :aria-pressed="tab === 'settings'">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h7m5 0h4M4 12h2m5 0h9M4 18h9m5 0h2"/><circle cx="13.5" cy="6" r="2.5"/><circle cx="8.5" cy="12" r="2.5"/><circle cx="15.5" cy="18" r="2.5"/></svg>
          </button>
          <button type="button" class="close-btn" @click="close" aria-label="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
        </div>
      </header>

      <div v-if="arkStatus !== 'connected'" class="conn-banner" :class="arkStatus">
        <span class="spinner" v-if="arkStatus === 'connecting'" />
        <span class="dot" v-else :class="arkStatus" />
        <span class="conn-text">{{ connText }}</span>
        <button v-if="arkStatus === 'error' || arkStatus === 'disconnected'" class="btn-outline btn-xs" @click="reconnect">
          Retry
        </button>
      </div>

      <div v-if="boardingBalance > 0" class="boarding-status">
        <span class="boarding-dot"></span>
        {{ boardingBalance.toLocaleString() }} sats boarding
        <span class="text-muted">&mdash; {{ hasConfirmedBoarding ? 'settling into Ark' : 'awaiting confirmation' }}</span>
      </div>

      <div class="drawer-tabs" role="group" aria-label="Wallet sections">
        <button :class="['tab', { active: tab === 'receive' }]" :aria-pressed="tab === 'receive'" @click="tab = 'receive'">Receive</button>
        <button :class="['tab', { active: tab === 'send' }]" :aria-pressed="tab === 'send'" @click="tab = 'send'">Send</button>
        <button :class="['tab', { active: tab === 'activity' }]" :aria-pressed="tab === 'activity'" @click="tab = 'activity'">Activity</button>
        <button :class="['tab', { active: tab === 'pools' }]" :aria-pressed="tab === 'pools'" @click="tab = 'pools'">Pools</button>
      </div>

      <div class="drawer-body">
        <section v-if="tab === 'receive'" class="section-body">
          <div class="recv-qr-block">
            <div class="receive-heading">
              <h2>{{ awaitingAddress ? 'Lightning address' : selectedPayload?.label || 'Receive sats' }}</h2>
              <button type="button" class="method-btn" :aria-expanded="copySheetOpen" :disabled="!copyOptions.length"
                @click="copySheetOpen = !copySheetOpen">
                Change method
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg>
              </button>
            </div>
            <div v-if="copySheetOpen" class="copy-sheet" role="group" aria-label="Payment method">
              <button v-for="opt in copyOptions" :key="opt.id" type="button" class="copy-sheet-item"
                :aria-pressed="opt.id === selectedPayload?.id && !awaitingAddress" @click="selectPayload(opt)">
                {{ opt.label }}
                <span v-if="opt.id === selectedPayload?.id && !awaitingAddress" aria-hidden="true">✓</span>
              </button>
            </div>
            <div v-if="addressFailed" class="address-error" role="status">
              <span>Lightning address unavailable. You can still receive directly.</span>
              <button type="button" class="method-btn" @click="retryAddress">Retry</button>
            </div>
            <template v-if="qrValue && selectedPayload">
              <button type="button" class="qr-frame" :aria-label="'Copy ' + selectedPayload.label" @click="copyText(selectedPayload.value)">
                <QrCode :value="qrValue" :size="206" title="Tap to copy" />
              </button>
              <div v-if="selectedPayload.id === 'lnurl'" class="receive-address">
                <strong>{{ selectedPayload.value.split('@')[0] }}</strong><wbr>@{{ selectedPayload.value.split('@')[1] }}
              </div>
              <div v-else class="receive-short" :title="selectedPayload.value">
                {{ selectedPayload.value.length > 39 ? selectedPayload.value.slice(0, 18) + '…' + selectedPayload.value.slice(-13) : selectedPayload.value }}
              </div>
              <p v-if="selectedPayload.id === 'lnurl'" class="hint">Reuse this address for Lightning payments on MutinyNet.</p>
              <p v-else-if="selectedPayload.id === 'invoice'" class="hint">Lightning invoice for {{ Number(depositAmount).toLocaleString() }} sats</p>
              <div class="qr-actions">
                <button class="btn-primary" type="button" @click="copyText(selectedPayload.value)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M15 5V4a2 2 0 0 0-2-2H5a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2h1"/></svg>
                  {{ selectedPayload.id === 'invoice' ? 'Copy invoice' : selectedPayload.id === 'unified' ? 'Copy request' : 'Copy address' }}
                </button>
                <a v-if="qrIsUri" class="btn-outline" :href="qrValue">Open in wallet</a>
              </div>
            </template>
            <div v-else class="qr-skeleton" role="status">{{ awaitingAddress ? 'Checking your address…' : 'Connecting…' }}</div>
            <button type="button" class="method-btn amount-toggle" v-if="!depositInvoice" :disabled="!ready"
              :aria-expanded="showAmountForm" @click="showAmountForm = !showAmountForm">
              {{ showAmountForm ? 'Cancel invoice' : 'Request a fixed amount' }}
            </button>
            <div v-if="showAmountForm && !depositInvoice" class="amt-form">
              <div class="input-row">
                <input class="input" type="number" v-model.number="depositAmount" placeholder="Amount in sats" aria-label="Amount to receive in sats"
                  min="1" step="1" :disabled="!ready || depositLoading" />
                <button class="btn-primary btn-sm" :disabled="!depositAmount || !Number.isSafeInteger(depositAmount) || depositAmount < 1 || depositLoading || !ready" @click="createLnDeposit">
                  {{ depositLoading ? 'Creating…' : 'Create invoice' }}
                </button>
              </div>
              <div class="hint">Enter the sats you want to receive. The invoice includes the solver fee.</div>
            </div>
            <div v-if="depositInvoice" class="amt-form">
              <div class="status-badge" :class="depositStatus">{{ depositStatusText }}</div>
              <button class="btn-outline btn-sm" @click="resetDeposit">New invoice</button>
            </div>
          </div>

          <div v-if="boardingBalance || hasRecoverable" class="recv-block">
            <div class="block-label">On-chain status</div>
            <div v-if="hasUnconfirmedBoarding" class="info-banner">
              <span class="info-icon">⏳</span>
              <span class="info-text">
                {{ unconfirmedBoardingAmount.toLocaleString() }} sats deposited on-chain — waiting for confirmation before they can be settled into Ark.
              </span>
            </div>
            <!-- Info banner: recoverable VTXOs (sub-dust or expired sweeps)
                 the user can reclaim by settling. -->
            <div v-if="hasRecoverable" class="info-banner alt">
              <span class="info-icon">↺</span>
              <span class="info-text">
                {{ recoverableAmount.toLocaleString() }} sats recoverable from prior sub-dust outputs or expired sweeps — settle to reclaim them.
              </span>
            </div>
            <button v-if="hasUnsettledFunds && ready" class="btn-primary btn-sm" :disabled="settleLoading" @click="settleFunds">
              {{ settleLoading ? 'Settling…' : settleReasonLabel }}
            </button>
          </div>
        </section>

        <!-- ── Send (unified single input) ────────────────────────── -->
        <section v-if="tab === 'send'" class="section-body">
          <div v-if="sendStatus !== 'success'">
            <label for="wallet-pay-to" class="send-title">Send to</label>
            <textarea id="wallet-pay-to" class="input send-input" v-model="sendInput" rows="2" :disabled="!ready"
                      placeholder="Paste a Lightning invoice / address, LNURL, Ark address, or Bitcoin address"></textarea>

            <!-- Detected rail -->
            <div v-if="sendInput.trim()" class="detect-row">
              <span class="detect-chip" :class="sendDetected.kind">{{ sendKindLabel }}</span>
              <span v-if="sendDetected.kind === 'lightning' && sendDetected.amountSats > 0" class="hint">
                {{ sendDetected.amountSats.toLocaleString() }} sats
              </span>
            </div>

            <!-- Amount only when the destination needs it (Ark / on-chain) -->
            <div v-if="sendNeedsAmount" class="input-row">
              <input class="input" type="number" v-model.number="sendAmount" aria-label="Amount to send in sats" placeholder="Amount (sats)" min="0" :disabled="!ready" />
              <button class="btn-outline btn-sm" @click="sendSetMax">MAX</button>
            </div>

            <div v-if="sendStatus === 'pending'" class="status-badge pending">{{ sendStatusText }}</div>
            <div v-else-if="sendStatus === 'error'" class="status-badge error">{{ sendStatusText }}</div>

            <button class="btn-primary" :disabled="!canSend"
                    :title="!ready ? 'Connecting to Ark…' : ''" @click="doSend">
              {{ sendLoading ? 'Sending…' : sendButtonLabel }}
            </button>

            <div v-if="sendInput.trim() && sendDetected.kind === 'unknown'" class="hint error-hint">
              Unrecognized destination — paste a Lightning invoice/address, LNURL, Ark, or Bitcoin address.
            </div>
            <div v-else-if="sendDetected.kind === 'lightning' && sendDetected.amountSats === 0" class="hint error-hint">
              Amountless invoices aren't supported — use one with a fixed amount.
            </div>
          </div>
          <div v-else class="swap-result">
            <div class="status-badge success">{{ sendStatusText }}</div>
            <button class="btn-outline btn-sm" @click="resetSend">New Payment</button>
          </div>
        </section>

        <WalletActivity v-if="tab === 'activity'" :wallet="wallet" :history="activityHistory" :network="networkName"
          :status="activityStatus" @copy="copyText" @retry="retryActivity" />
        <WalletPositions v-if="tab === 'pools'" :wallet="wallet" />

        <!-- ── Settings ───────────────────────────────────────────── -->
        <section v-if="tab === 'settings'" class="settings-section">
          <h2>Wallet settings</h2>
          <button class="btn-outline" @click="showKey = true">Back Up Wallet</button>
          <button class="btn-outline" :disabled="resyncing" @click="resyncWallet">
            {{ resyncing ? 'Resyncing…' : 'Resync Wallet Data' }}
          </button>
          <p class="text-muted resync-hint">Clears cached balance/VTXOs and re-syncs from the server. Keeps your key — use after a node/chain reset.</p>
          <button class="btn-outline" @click="copyDiagnostics">Copy Diagnostics</button>
          <p class="text-muted resync-hint">Copies recent errors + app/network info to your clipboard, so you can paste them when reporting a problem. No keys or funds are included.</p>
          <button class="btn-danger" @click="showDeleteConfirm = true">Delete Wallet</button>
          <div class="server-info text-muted mono">
            <div>Network: {{ info?.network || '—' }} <span class="net-note">(set by server)</span></div>
            <div>Ark: {{ arkServer }}</div>
            <div>Status: {{ arkStatus }}</div>
          </div>
        </section>
      </div>

      <!-- Private Key Modal -->
      <transition name="fade">
        <div v-if="showKey" class="overlay" @click.self="showKey = false">
          <div class="modal-card casino-card-glow">
            <h3 class="modal-title text-gold">Wallet Backup</h3>
            <p class="modal-desc text-muted">Save your recovery phrase or key somewhere secure.</p>
            <div class="key-display" @click="copyText(privateKey)">
              <ol v-if="phraseWords.length" class="mnemonic-grid">
                <li v-for="(word, i) in phraseWords" :key="i" class="mnemonic-word">{{ word }}</li>
              </ol>
              <code v-else class="mono">{{ privateKey }}</code>
              <span class="address-action">Click to copy</span>
            </div>
            <button
              v-if="credentialBackupSupported && !savedToBrowser"
              class="btn-outline"
              @click="saveToBrowser"
            >
              Also save to browser
            </button>
            <p v-else-if="savedToBrowser" class="browser-saved-note">&#x2713; Sent to your browser &mdash; check your saved passwords to confirm</p>
            <button class="btn-outline" @click="showKey = false">Close</button>
          </div>
        </div>
      </transition>

      <!-- Delete Confirm Modal -->
      <transition name="fade">
        <div v-if="showDeleteConfirm" class="overlay" @click.self="showDeleteConfirm = false">
          <div class="modal-card casino-card-glow">
            <h3 class="modal-title text-red">Delete Wallet</h3>
            <p class="modal-desc text-muted">This cannot be undone. Type DELETE to confirm.</p>
            <input class="input" type="text" v-model="deleteConfirmText" placeholder="DELETE" />
            <div class="modal-actions">
              <button class="btn-outline" @click="showDeleteConfirm = false">Cancel</button>
              <button class="btn-danger" :disabled="deleteConfirmText !== 'DELETE'" @click="deleteWallet">Delete</button>
            </div>
          </div>
        </div>
      </transition>

      <transition name="toast">
        <div v-if="toastMsg" class="toast" role="status" :class="toastType">{{ toastMsg }}</div>
      </transition>
    </aside>
  </transition>
</template>

<script lang="ts">
import { defineComponent, computed, ref, watch, onUnmounted } from 'vue'
import { useStore } from 'vuex'
import { useRouter } from 'vue-router'
import { isValidArkAddress, type Activity } from '@arkade-os/sdk'
import { createLnDeposit as doLnDeposit, waitForDeposit, sendPayment } from '@/services/swaps'
import { invoiceSats } from '@/services/invoice'
import { useBoardingConfirmation } from '@/composables/useBoardingConfirmation'
import { copyToClipboard } from '@/utils/clipboard'
import { isCredentialBackupSupported, saveWalletToBrowser } from '@/utils/credentialBackup'
import { detectLnurlInput, resolveLnurlToInvoice } from '@/utils/lnurl'
import { encodeBip21 } from '@/utils/bip21'
import { getSDKWallet } from '@/store/modules/ark/walletRuntime'
import { MUTINYNET_OPERATOR } from '@/services/mutinynet'
import WalletActivity from './WalletActivity.vue'
import WalletPositions from './WalletPositions.vue'
import { getErrorMessage, friendlyError } from '@/utils/errors'
import { logDiag, formatDiagnostics } from '@/utils/diagnosticsLog'
import QrCode from '@/components/QrCode.vue'

type SendKind = 'empty' | 'lightning' | 'lnurl' | 'ark' | 'onchain' | 'unknown'
interface SendTarget { kind: SendKind; amountSats: number; address: string }

/**
 * Classify a pasted send destination into a rail, mirroring the Arkade
 * wallet's single-input flow. Order of detection:
 *   1. BIP21 (extracts ark, lightning, amount params)
 *   2. BOLT11 invoice (lnbc / lntb / lnbcrt / lnbs prefix)
 *   3. Lightning Address (`user@host`) / LNURL (bech32) / HTTPS LNURL
 *   4. Ark address
 *   5. On-chain Bitcoin address
 */
function detectSend(raw: string): SendTarget {
  const s = (raw || '').trim()
  if (!s) return { kind: 'empty', amountSats: 0, address: '' }

  if (/^bitcoin:/i.test(s)) {
    const body = s.replace(/^bitcoin:/i, '')
    const qIdx = body.indexOf('?')
    const addr = qIdx >= 0 ? body.slice(0, qIdx) : body
    const params = new URLSearchParams(qIdx >= 0 ? body.slice(qIdx + 1) : '')
    const ark = params.get('ark')
    const ln = params.get('lightning')
    const amtBtc = params.get('amount')
    const amountSats = amtBtc ? Math.round(parseFloat(amtBtc) * 1e8) : 0
    if (ark && isValidArkAddress(ark)) return { kind: 'ark', amountSats, address: ark }
    if (ln) return { kind: 'lightning', amountSats: invoiceSats(ln), address: ln }
    if (addr) return { kind: 'onchain', amountSats, address: addr }
    return { kind: 'unknown', amountSats: 0, address: '' }
  }
  // BOLT11 — preserve as-is; if the input has a `lightning:` prefix, strip it
  // so the parser sees the raw invoice.
  const lnStripped = s.replace(/^lightning:/i, '').trim()
  if (/^ln(bc|tb|bcrt|bs)/i.test(lnStripped)) {
    return { kind: 'lightning', amountSats: invoiceSats(lnStripped), address: lnStripped }
  }
  // Lightning Address / LNURL-pay — `user@host`, `LNURL1...`, or `https://...`.
  // We don't resolve here (network call); the send flow does it on click.
  const lnurl = detectLnurlInput(s)
  if (lnurl) return { kind: 'lnurl', amountSats: 0, address: lnurl.raw }
  if (isValidArkAddress(s)) {
    return { kind: 'ark', amountSats: 0, address: s }
  }
  if (/^(bc1|tb1|bcrt1|[123mn])/.test(s)) {
    return { kind: 'onchain', amountSats: 0, address: s }
  }
  return { kind: 'unknown', amountSats: 0, address: s }
}

export default defineComponent({
  name: 'WalletDrawer',
  components: { QrCode, WalletActivity, WalletPositions },
  props: {
    open: { type: Boolean, default: false },
  },
  emits: ['update:open'],
  setup(props, { emit }) {
    const store = useStore()
    const router = useRouter()

    // Connection state
    const arkStatus = computed(() => store.state.ark.status as string)
    const ready = computed(() => arkStatus.value === 'connected')
    const balanceKnown = computed(() => ready.value && store.state.ark.balanceSynced === true &&
      store.getters['ark/formattedBalance'] !== undefined && store.getters['ark/formattedBalance'] !== null)
    const headerBalance = computed(() => balanceKnown.value ? String(store.getters['ark/formattedBalance']) : '—')
    const balanceLabel = computed(() => balanceKnown.value ? `${headerBalance.value} sats available` : 'Wallet balance unknown until connected and synchronized')
    const connText = computed(() => {
      switch (arkStatus.value) {
        case 'connecting': return 'Connecting to Ark server…'
        case 'error': return store.state.ark.lastError?.message || 'Connection error'
        case 'disconnected': return 'Disconnected'
        default: return ''
      }
    })

    async function reconnect() {
      try { await store.dispatch('ark/checkConnection') } catch { /* shown via banner */ }
    }
    // Computed bindings to store
    const arkAddress = computed(() => store.getters['ark/address'])
    const arkServer = computed(() => store.state.ark.server)
    const info = computed(() => store.state.ark.info)
    // Prefer the BIP39 recovery phrase for mnemonic-backed wallets; fall back to
    // the nsec for key-only wallets (both back up the same key).
    const privateKey = computed(() => store.getters.walletMnemonic || store.getters.walletPrivateKeyEncoded || store.state.wallet.privateKey)
    // Render a 12/24-word recovery phrase as a numbered grid; nsec/hex
    // (any other word count) falls back to the plain code display.
    const phraseWords = computed(() => {
      const w = (privateKey.value || '').trim().split(/\s+/).filter(Boolean)
      return w.length === 12 || w.length === 24 ? w : []
    })
    const boardingAddress = computed(() => store.getters['ark/boardingAddress'])
    const boardingBalance = computed(() => Number(store.getters['ark/boardingBalance'] || BigInt(0)))
    // Things that need a settle round-trip to become usable:
    //   - CONFIRMED boarding UTXOs (still on-chain — settling lifts them
    //     into a spendable VTXO via a batch round).
    //   - RECOVERABLE VTXOs (subdust outputs from a prior settle, or VTXOs
    //     swept past their batch expiry — settling claims them back).
    // Pre-confirmed VTXOs are ALREADY spendable (wallet.available counts
    // them), so showing 'Settle' for those was misleading — the user
    // doesn't gain anything by settling them mid-session.
    const hasConfirmedBoarding = computed(() => Number(store.state.ark.walletBalance?.boarding?.confirmed ?? 0) > 0)
    const hasUnconfirmedBoarding = computed(() => Number(store.state.ark.walletBalance?.boarding?.unconfirmed ?? 0) > 0)
    const tab = ref<'receive' | 'send' | 'activity' | 'pools' | 'settings'>('receive')
    // Watch deposits while the receiving address is visible, even without websocket events.
    useBoardingConfirmation(
      () => props.open && ready.value && (tab.value === 'receive' || hasUnconfirmedBoarding.value),
      () => store.dispatch('ark/refreshBalance'),
    )
    const hasRecoverable = computed(() => Number(store.state.ark.walletBalance?.recoverable ?? 0) > 0)
    const recoverableAmount = computed(() => Number(store.state.ark.walletBalance?.recoverable ?? 0))
    const unconfirmedBoardingAmount = computed(() => Number(store.state.ark.walletBalance?.boarding?.unconfirmed ?? 0))
    const hasUnsettledFunds = computed(() => hasConfirmedBoarding.value || hasRecoverable.value)
    const settleReasonLabel = computed(() => {
      if (hasConfirmedBoarding.value && hasRecoverable.value) return 'Settle on-chain + recoverable'
      if (hasConfirmedBoarding.value) return 'Settle Into Ark'
      if (hasRecoverable.value) return 'Claim recoverable'
      return 'Settle'
    })
    const wallet = computed(() => ready.value && arkAddress.value ? getSDKWallet() : null)
    const activityHistory = computed<Activity[]>(() => store.getters['ark/activityHistory'] || [])
    const activityStatus = computed(() => store.getters['ark/activityStatus'] || 'idle')
    const networkName = computed<string | null>(() => info.value?.network ?? null)
    const address = ref<{ address: string; lnurl: string }>()
    const loadingAddress = ref(false)
    const addressFailed = ref(false)
    const addressAttempt = ref(0)
    const selectedPayloadId = ref('')
    const copySheetOpen = ref(false)
    const showAmountForm = ref(false)
    const awaitingAddress = computed(() => !selectedPayloadId.value && loadingAddress.value)
    function retryAddress() {
      selectedPayloadId.value = ''
      addressAttempt.value++
    }

    // Only Receive may allocate a username. Never switch an explicitly selected payment method underneath the user.
    watch([wallet, () => props.open && tab.value === 'receive', networkName, arkServer, addressAttempt],
      async ([current, viewing, network, operator], _, cleanup) => {
        address.value = undefined
        addressFailed.value = false
        loadingAddress.value = false
        if (!current || !viewing || network !== 'mutinynet' || operator !== MUTINYNET_OPERATOR) return
        const request = new AbortController()
        cleanup(() => request.abort())
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
        loadingAddress.value = true
        try {
          const { receiveLightningAddress } = await import('@/services/walletReceive')
          signal.throwIfAborted()
          const result = await receiveLightningAddress(current, signal)
          signal.throwIfAborted()
          address.value = result
        } catch {
          if (!request.signal.aborted) addressFailed.value = true
        } finally {
          if (!request.signal.aborted) loadingAddress.value = false
        }
      }, { immediate: true, flush: 'sync' })

    const copyOptions = computed(() => {
      const out: { id: string; label: string; value: string }[] = []
      if (!ready.value) return out
      if (address.value) out.push({ id: 'lnurl', label: 'Lightning address', value: address.value.address })
      const uri = encodeBip21({ btc: boardingAddress.value || undefined, ark: arkAddress.value || undefined })
      if (uri) out.push({ id: 'unified', label: 'Arkade or on-chain', value: uri })
      if (arkAddress.value) out.push({ id: 'ark', label: 'Arkade address', value: arkAddress.value })
      if (boardingAddress.value) out.push({ id: 'onchain', label: 'On-chain address', value: boardingAddress.value })
      if (depositInvoice.value) out.push({ id: 'invoice', label: 'Lightning invoice', value: depositInvoice.value })
      return out
    })
    const selectedPayload = computed(() => awaitingAddress.value ? null :
      copyOptions.value.find(o => o.id === selectedPayloadId.value) ?? copyOptions.value[0] ?? null)
    const qrValue = computed(() => {
      const option = selectedPayload.value
      if (option?.id === 'lnurl' && address.value) return 'lightning:' + address.value.lnurl
      if (option?.id === 'invoice') return 'lightning:' + option.value
      return option?.value ?? ''
    })
    const qrIsUri = computed(() => /^(bitcoin|ark|lightning):/i.test(qrValue.value))
    function selectPayload(opt: { id: string }) {
      selectedPayloadId.value = opt.id
      copySheetOpen.value = false
    }

    // The Activity tab's history is heavy (the SDK re-derives it from chain —
    // an esplora /outspends per boarding tx), so load it lazily, only when that
    // tab is actually viewed. The cached list (state.activityHistory) renders
    // instantly; this refreshes it. Receive / Send / Settings cost nothing.
    function loadActivityIfViewing() {
      if (props.open && tab.value === 'activity' && ready.value) {
        store.dispatch('ark/refreshHistory').catch(() => { /* transient */ })
      }
    }
    watch([tab, ready], loadActivityIfViewing)
    // Manual retry from the Activity error state.
    function retryActivity() {
      store.dispatch('ark/refreshHistory').catch(() => { /* surfaced via activityStatus */ })
    }

    // Live Activity: the SDK contract-watcher commits a new walletBalance on
    // every vtxo_received / vtxo_spent. When that happens while the Activity
    // tab is open, refresh the history in place so a settled flip appears
    // without the user reopening the tab. Other tabs / idle sessions stay
    // zero-fetch (loadActivityIfViewing is gated on tab === 'activity').
    watch(() => store.state.ark.walletBalance, loadActivityIfViewing)

    // ── Deposit state ─────────────────────────────────────────────
    const depositAmount = ref<number | null>(null)
    const depositInvoice = ref('')
    const depositLoading = ref(false)
    const depositStatus = ref<'pending' | 'success' | 'expired' | 'error'>('pending')
    const depositStatusText = ref('Waiting for payment…')
    let depositCleanup: (() => void) | null = null
    let depositGeneration = 0

    async function createLnDeposit() {
      if (!depositAmount.value) return
      depositLoading.value = true
      const generation = ++depositGeneration
      try {
        const result = await doLnDeposit(depositAmount.value)
        if (generation !== depositGeneration) return
        depositInvoice.value = result.invoice
        selectPayload({ id: 'invoice' })
        depositStatus.value = 'pending'
        depositStatusText.value = 'Waiting for payment…'

        depositCleanup?.()
        const waiting = new AbortController()
        depositCleanup = () => waiting.abort()
        waitForDeposit(result.swap, waiting.signal).then(() => {
          depositStatus.value = 'success'
          depositStatusText.value = 'Payment claimed into your wallet'
          showToast('Lightning deposit complete!')
          store.dispatch('ark/refreshBalance')
        }).catch((err) => {
          if (waiting.signal.aborted) return
          depositStatus.value = 'error'
          depositStatusText.value = getErrorMessage(err)
        })
      } catch (err) {
        if (generation === depositGeneration) showToast(err instanceof Error ? err.message : 'Failed to create swap', 'error')
      } finally {
        if (generation === depositGeneration) depositLoading.value = false
      }
    }

    function resetDeposit() {
      depositGeneration++
      if (selectedPayloadId.value === 'invoice') selectedPayloadId.value = ''
      depositLoading.value = false
      depositInvoice.value = ''
      depositAmount.value = null
      depositStatus.value = 'pending'
      depositStatusText.value = 'Waiting for payment…'
      if (depositCleanup) { depositCleanup(); depositCleanup = null }
    }

    // ── Send state (single auto-detecting input) ──────────────────
    const sendInput = ref('')
    const sendAmount = ref<number | null>(null)
    const sendLoading = ref(false)
    const sendStatus = ref<'idle' | 'pending' | 'success' | 'error'>('idle')
    const sendStatusText = ref('')

    const sendDetected = computed<SendTarget>(() => detectSend(sendInput.value))
    const sendNeedsAmount = computed(() =>
      sendDetected.value.kind === 'ark' ||
      sendDetected.value.kind === 'onchain' ||
      sendDetected.value.kind === 'lnurl',
    )
    const sendKindLabel = computed(() => {
      switch (sendDetected.value.kind) {
        case 'lightning': return '⚡ Lightning invoice'
        case 'lnurl': return '⚡ Lightning address'
        case 'ark': return 'Ark'
        case 'onchain': return 'On-chain'
        case 'unknown': return 'Unrecognized'
        default: return ''
      }
    })
    const sendButtonLabel = computed(() => {
      const k = sendDetected.value.kind
      if (k === 'lightning') return 'Pay Invoice'
      if (k === 'lnurl') return 'Pay Lightning Address'
      return 'Send'
    })
    const canSend = computed(() => {
      if (!ready.value || sendLoading.value) return false
      const d = sendDetected.value
      if (d.kind === 'lightning') return d.amountSats > 0
      if (d.kind === 'ark' || d.kind === 'onchain' || d.kind === 'lnurl') return Number.isSafeInteger(sendAmount.value) && (sendAmount.value ?? 0) > 0
      return false
    })

    function sendSetMax() {
      const balance = store.getters['ark/balance'] || BigInt(0)
      sendAmount.value = Math.max(0, Number(balance) - 300)
    }

    async function doSend() {
      const d = sendDetected.value
      if (!canSend.value) return
      sendLoading.value = true
      sendStatus.value = 'pending'
      sendStatusText.value =
        d.kind === 'lightning' ? 'Paying via Lightning…' :
        d.kind === 'lnurl' ? 'Resolving Lightning address…' :
        'Sending…'
      try {
        if (d.kind === 'lnurl') {
          // LNURL-pay: hit the recipient's endpoint, get a BOLT11 for the
          // amount we want, then send via the same Arkade-to-Lightning swap as a
          // pasted invoice. The "Resolving…" → "Paying…" transition gives
          // the user feedback during the extra HTTP roundtrip.
          const input = detectLnurlInput(d.address)
          if (!input) throw new Error('Could not parse Lightning address')
          const { invoice } = await resolveLnurlToInvoice(input, sendAmount.value as number)
          sendStatusText.value = 'Paying via Lightning…'
          await sendPayment(invoice)
          sendStatusText.value = 'Lightning payment settled'
        } else if (d.kind === 'lightning') {
          await sendPayment(d.address)
          sendStatusText.value = 'Lightning payment settled'
        } else if (d.kind === 'onchain') {
          await sendPayment(d.address, sendAmount.value as number)
          sendStatusText.value = 'On-chain payment settled'
        } else {
          const txid = await store.dispatch('ark/sendBitcoin', {
            address: d.address, amount: sendAmount.value,
          })
          sendStatusText.value = `Sent! TX ${txid.slice(0, 12)}…`
        }
        sendStatus.value = 'success'
        showToast('Sent!')
        store.dispatch('ark/refreshBalance')
      } catch (err) {
        sendStatus.value = 'error'
        sendStatusText.value = err instanceof Error ? err.message : 'Send failed'
        showToast(sendStatusText.value, 'error')
      } finally {
        sendLoading.value = false
      }
    }

    function resetSend() {
      sendInput.value = ''
      sendAmount.value = null
      sendStatus.value = 'idle'
      sendStatusText.value = ''
    }

    const settleLoading = ref(false)
    async function settleFunds() {
      settleLoading.value = true
      try {
        const txid = await store.dispatch('ark/settle')
        showToast(`Settled! TX: ${txid.slice(0, 12)}…`)
      } catch (err) {
        // Log the RAW arkd message (e.g. INVALID_VTXO_SCRIPT) for diagnostics, but
        // show the user a plain-English explanation when we recognize it.
        const raw = getErrorMessage(err)
        logDiag('error', 'settle', raw)
        const friendly = friendlyError(raw)
        showToast(friendly === raw ? `Reclaim failed: ${raw}` : friendly, 'error')
      } finally {
        settleLoading.value = false
      }
    }

    // ── Settings ──────────────────────────────────────────────────
    const showKey = ref(false)
    const showDeleteConfirm = ref(false)
    const deleteConfirmText = ref('')
    const resyncing = ref(false)

    // Optional browser-password-manager backup of the recovery phrase (Chromium +
    // HTTPS only; hidden otherwise). `privateKey` above already resolves to the
    // phrase or the nsec — exactly what restoreWallet() accepts back.
    const credentialBackupSupported = isCredentialBackupSupported()
    const savedToBrowser = ref(false)
    async function saveToBrowser() {
      const secret = privateKey.value
      const id = store.getters.walletPublicKey
      if (!secret || !id) return
      try {
        savedToBrowser.value = await saveWalletToBrowser(secret, id)
      } catch {
        // store() can reject if the user dismisses the browser's save prompt —
        // leave the button available to retry.
      }
    }
    // Reset the saved-note whenever the backup modal reopens.
    watch(showKey, (open) => { if (open) savedToBrowser.value = false })

    async function deleteWallet() {
      await store.dispatch('clearWallet')
      showDeleteConfirm.value = false
      deleteConfirmText.value = ''
      emit('update:open', false)
      router.push('/setup')
    }

    async function resyncWallet() {
      if (resyncing.value) return
      resyncing.value = true
      try {
        await store.dispatch('ark/resyncWallet')
      } catch (e) {
        console.warn('resync failed:', e)
      } finally {
        resyncing.value = false
      }
    }

    // ── Toast ─────────────────────────────────────────────────────
    const toastMsg = ref('')
    const toastType = ref<'success' | 'error'>('success')
    function showToast(msg: string, type: 'success' | 'error' = 'success') {
      // Every error toast is captured in the diagnostics log so it's copyable
      // later even after the toast fades. Errors linger longer so they're readable.
      if (type === 'error') logDiag('error', 'wallet', msg)
      toastMsg.value = msg
      toastType.value = type
      const shown = msg
      setTimeout(() => { if (toastMsg.value === shown) toastMsg.value = '' }, type === 'error' ? 8000 : 3000)
    }

    // Copy recent errors + app/network context to the clipboard for bug reports.
    // No keys/funds — just the pubkey PREFIX (identifies the wallet, not spendable).
    async function copyDiagnostics() {
      const header: Record<string, string> = {
        url: typeof location !== 'undefined' ? location.href : '',
        network: info.value?.network || '—',
        ark: arkServer.value || '—',
        status: String(arkStatus.value || '—'),
        wallet: (store.getters.walletPublicKey || '').slice(0, 16),
        ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      }
      if (await copyToClipboard(formatDiagnostics(header))) showToast('Diagnostics copied!')
      else showToast('Copy failed — open the log and copy manually', 'error')
    }

    async function copyText(text: string) {
      if (await copyToClipboard(text)) showToast('Copied!')
      else showToast('Couldn’t copy. Check your clipboard permissions.', 'error')
    }

    function close() { emit('update:open', false) }
    function dismiss() {
      if (showKey.value) showKey.value = false
      else if (showDeleteConfirm.value) showDeleteConfirm.value = false
      else if (copySheetOpen.value) copySheetOpen.value = false
      else close()
    }
    function clearReceive() {
      resetDeposit()
      selectedPayloadId.value = ''
      copySheetOpen.value = false
      showAmountForm.value = false
      showKey.value = false
      showDeleteConfirm.value = false
      deleteConfirmText.value = ''
    }
    watch(arkAddress, clearReceive)
    watch(() => props.open, async isOpen => {
      if (!isOpen) {
        clearReceive()
        tab.value = 'receive'
        return
      }
      if (arkStatus.value === 'connected') {
        store.dispatch('ark/refreshBalance').catch(() => { /* transient */ })
        loadActivityIfViewing()
      } else if (arkStatus.value !== 'connecting') {
        await reconnect()
      }
    }, { immediate: true })
    onUnmounted(() => {
      if (depositCleanup) depositCleanup()
    })

    return {
      close, dismiss, reconnect,
      arkStatus, ready, connText, arkServer, info, headerBalance, balanceLabel,
      arkAddress, privateKey, phraseWords, boardingAddress, boardingBalance,
      hasUnsettledFunds, settleReasonLabel, hasConfirmedBoarding,
      hasUnconfirmedBoarding, unconfirmedBoardingAmount,
      hasRecoverable, recoverableAmount,
      wallet, activityHistory, activityStatus, retryActivity, networkName,
      addressFailed, awaitingAddress, retryAddress,
      tab,
      depositAmount, depositInvoice, depositLoading, depositStatus, depositStatusText,
      showAmountForm, copySheetOpen, copyOptions,
      selectPayload, selectedPayload, qrValue, qrIsUri,
      sendInput, sendAmount, sendLoading, sendStatus, sendStatusText,
      sendDetected, sendNeedsAmount, sendKindLabel, sendButtonLabel, canSend,
      sendSetMax, doSend, resetSend,
      settleLoading,
      createLnDeposit, resetDeposit, settleFunds,
      showKey, showDeleteConfirm, deleteConfirmText, deleteWallet,
      credentialBackupSupported, savedToBrowser, saveToBrowser,
      resyncing, resyncWallet,
      copyText, toastMsg, toastType, copyDiagnostics,
    }
  },
})
</script>

<style scoped lang="scss">
.mnemonic-grid {
  list-style: none;
  counter-reset: word;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px 10px;
  margin: 0;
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
.drawer-backdrop {
  position: fixed; inset: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
  z-index: 200;
}
.drawer-overlay-enter-active, .drawer-overlay-leave-active { transition: opacity 0.25s ease; }
.drawer-overlay-enter-from, .drawer-overlay-leave-to { opacity: 0; }

.wallet-drawer {
  --bg: #111629;
  --bg-elevated: #1b223b;
  --border: #313b57;
  --border-light: #445170;
  --text: #f6f7ff;
  --text-muted: #b6c0dc;
  --text-dim: #c4cce1;
  --green: #71e6c1;
  --red: #ff91a9;
  --gold: #ffcf65;
  --blue: #a4caff;
  --gutter: clamp(16px, 5vw, 26px);
  position: fixed; inset: 0 0 0 auto; width: min(440px, 100vw);
  background: var(--bg); color: var(--text); border-left: 1px solid var(--border);
  z-index: 201; font-family: "Outfit Variable", system-ui, sans-serif;
  display: flex; flex-direction: column; font-variant-numeric: tabular-nums;
  overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--border-light) var(--bg);
  box-shadow: -8px 0 32px rgb(3 5 15 / 40%);
  :deep(:is(a, button, input, textarea, summary):focus-visible) { outline: 2px solid var(--gold); outline-offset: 3px; }
  :deep(button) { font-family: inherit; }
  button:disabled { opacity: .58; cursor: not-allowed; }
  button:not(:disabled):active { transform: scale(.97); }
  h2, .send-title { font-size: 1.24rem; margin: 0; font-weight: 650; }
  .text-muted { color: var(--text-muted); }
}
.drawer-enter-active, .drawer-leave-active { transition: transform .22s cubic-bezier(.2, .8, .2, 1); }
.drawer-enter-from, .drawer-leave-to { transform: translateX(100%); }
.drawer-header {
  padding: max(24px, env(safe-area-inset-top)) var(--gutter) 18px;
  display: flex; align-items: flex-start; justify-content: space-between; gap: 6px;
  > div:first-child { min-width: 0; }
}
.balance-eyebrow { color: var(--text-muted); font-weight: 500; font-size: .88rem; display: flex; align-items: center; flex-wrap: wrap; gap: 3px 8px; }
.network { color: var(--green); font-size: .78rem; }
.balance-amount { font-size: clamp(1.7rem, 8.5vw, 2.45rem); font-weight: 750; line-height: 1.12; color: var(--text); margin-top: 6px; overflow-wrap: anywhere; }
.balance-unit { font-size: .95rem; font-weight: 500; color: var(--text-muted); }
.header-actions { display: flex; margin: -4px -8px 0 0; }
.close-btn, .method-btn {
  display: inline-flex; align-items: center; justify-content: center; background: none;
  border: none; padding: 0; min-height: 42px; cursor: pointer; color: var(--text-muted);
}
.close-btn { width: 40px; border-radius: 12px; }
.close-btn[aria-pressed=true], .close-btn:hover { background: var(--bg-elevated); color: var(--gold); }
.close-btn svg, .method-btn svg, .qr-actions svg { width: 22px; height: 22px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.conn-banner {
  margin: 12px 16px 0;
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 0.8rem;
  display: flex; align-items: center; gap: 10px;
  border: 1px solid var(--border);

  &.connecting { background: rgba(56, 189, 248, 0.06); border-color: rgba(56, 189, 248, 0.3); color: var(--blue); }
  &.error { background: rgba(239, 68, 68, 0.06); border-color: rgba(239, 68, 68, 0.3); color: var(--red); }
  &.disconnected { background: rgba(148, 163, 184, 0.06); color: var(--text-muted); }
}
.spinner {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid currentColor; border-top-color: transparent;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.conn-text { flex: 1; }

.boarding-status {
  margin: 12px 16px 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 0.78rem;
  background: rgba(247, 201, 72, 0.06);
  color: var(--gold);
  display: flex; align-items: center; gap: 8px;
}
.boarding-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--gold); animation: pulse 1.8s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }

.drawer-tabs {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px;
  padding: 0 var(--gutter); border-bottom: 1px solid var(--border); background: var(--bg); position: sticky; top: 0; z-index: 1;
}
.drawer-tabs .tab {
  min-width: 0; background: transparent; border: 0; border-bottom: 3px solid transparent;
  color: var(--text-muted); padding: 13px 0; font-size: clamp(.85rem, 3.95vw, .97rem); font-weight: 600; cursor: pointer;
  &:hover { color: var(--text); }
  &.active { color: var(--gold); border-bottom-color: var(--gold); }
}
.drawer-body { padding: 16px var(--gutter) max(28px, env(safe-area-inset-bottom)); flex: 1; }
.recv-block { padding: 14px; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 12px; }
.block-label { font-weight: 600; }
.recv-qr-block { display: flex; flex-direction: column; align-items: center; text-align: center; }
.receive-heading, .address-error {
  display: flex; width: 100%; justify-content: space-between; align-items: center; gap: 8px; text-align: left;
}
.method-btn { font-size: .9rem; font-weight: 600; gap: 5px; color: var(--gold); white-space: nowrap; }
.method-btn svg { width: 15px; height: 15px; }
.method-btn[aria-expanded=true] svg { transform: rotate(180deg); }
.qr-frame, .qr-skeleton {
  margin: 17px 0 20px; width: 240px; height: 240px; display: grid; place-items: center;
  background: #fff; padding: 0; border: 0; border-radius: 19px; cursor: pointer;
}
.qr-skeleton { color: var(--text-muted); background: var(--bg-elevated); cursor: default; }
.receive-address { font-size: 1.03rem; color: var(--text-muted); overflow-wrap: anywhere; line-height: 1.25; max-width: 100%; }
.receive-address strong { font-size: 1.12rem; font-weight: 650; color: var(--text); }
.receive-short { font-size: .88rem; font-family: ui-monospace, monospace; overflow-wrap: anywhere; max-width: 100%; }
.recv-qr-block p { margin: 8px 0 0; line-height: 1.4; }
.address-error { font-size: .86rem; background: var(--bg-elevated); padding: 10px 14px; border-radius: 12px; margin-top: 6px; }
.qr-actions { display: flex; width: 100%; gap: 10px; margin: 22px 0 4px; }
.qr-actions :is(a,button) {
  flex: 1; display: inline-flex; justify-content: center; align-items: center; gap: 7px; padding: 13px 4px;
  text-decoration: none; line-height: 1.2; font-size: clamp(.84rem, 3.9vw, .96rem); min-height: 48px;
}
.qr-actions svg { width: 17px; height: 17px; }
.copy-sheet { width: 100%; padding: 3px 14px; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 12px; }
.copy-sheet-item {
  display: flex; align-items: center; justify-content: space-between; width: 100%; min-height: 44px;
  padding: 10px 0; text-align: left; background: transparent; border: 0; font: inherit; font-size: .94rem;
  color: var(--text); cursor: pointer;
  + button { border-top: 1px solid var(--border); }
  &:hover, &[aria-pressed=true] { color: var(--gold); }
}
.amt-form { display: flex; flex-direction: column; gap: 10px; width: 100%; margin-top: 10px; }
.amount-toggle { margin-top: 6px; }

/* Unified send input + detected-rail chip. */
.send-input {
  margin-top: 10px; resize: none;
  word-break: break-all;
  line-height: 1.4;
}
.detect-row { display: flex; align-items: center; gap: 10px; }
.detect-chip {
  font-size: 0.68rem; font-weight: 700; letter-spacing: 0.5px;
  text-transform: uppercase;
  padding: 3px 10px; border-radius: 6px;
  background: var(--bg-elevated); border: 1px solid var(--border-light); color: var(--text-muted);
  &.lightning { color: var(--gold); border-color: var(--gold); background: rgba(247, 201, 72, 0.08); }
  &.ark { color: var(--blue); border-color: var(--blue); background: rgba(56, 189, 248, 0.08); }
  &.onchain { color: var(--text); border-color: var(--text-muted); }
  &.unknown { color: var(--red); border-color: var(--red); background: rgba(239, 68, 68, 0.06); }
}
.error-hint { color: var(--red); }

.section-body { display: flex; flex-direction: column; gap: 12px; }
.hint { font-size: .88rem; color: var(--text-muted); }
.input {
  width: 100%;
  background: var(--bg-elevated); border: 1px solid var(--border-light);
  color: var(--text); min-width: 0; padding: 12px 14px;
  border-radius: 10px; font-size: 1rem; font-family: inherit;
  &:disabled { opacity: 0.5; cursor: not-allowed; }
}
.input-row { display: flex; gap: 8px; .input { flex: 1; } }

/* Info banner for boarding/unconfirmed / recoverable hints next to the
   Settle button. Two visual variants: default (yellow, "wait") + alt
   (blue, "action available"). */
.info-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 6px;
  margin-top: 10px;
  margin-bottom: 8px;
  font-size: 0.78rem;
  line-height: 1.4;
  background: rgba(234, 179, 8, 0.08);
  border: 1px solid rgba(234, 179, 8, 0.35);
  color: var(--text-dim);
}
.info-banner.alt {
  background: rgba(56, 189, 248, 0.08);
  border-color: rgba(56, 189, 248, 0.35);
}
.info-icon { font-size: 0.95rem; line-height: 1; }
.info-text { flex: 1; min-width: 0; }

.btn-primary, .btn-outline, .btn-danger {
  border-radius: 11px; padding: 13px 16px; font-size: .95rem; font-weight: 600;
  cursor: pointer; border: 1px solid; transition: transform .12s ease-out;
}
.btn-primary { background: linear-gradient(#ffda80, #ffbf4a); color: #281a05; border-color: var(--gold); }
.btn-outline { background: var(--bg-elevated); color: var(--text); border-color: var(--border-light); }
.btn-outline:hover:not(:disabled) { border-color: var(--gold); }
.btn-danger { background: transparent; color: var(--red); border-color: var(--red); }
.btn-sm { padding: 10px 12px; font-size: .88rem; }
.btn-xs { padding: 6px 10px; font-size: .85rem; }
.status-badge {
  display: inline-block; padding: 6px 12px; border-radius: 8px;
  font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;
  &.pending { background: rgba(56, 189, 248, 0.12); color: var(--blue); }
  &.success { background: rgba(34, 197, 94, 0.12); color: var(--green); }
  &.expired, &.error { background: rgba(239, 68, 68, 0.12); color: var(--red); }
}

.swap-result { display: flex; flex-direction: column; gap: 12px; align-items: stretch; }

.settings-section { display: flex; flex-direction: column; gap: 12px; }
.resync-hint { font-size: .86rem; line-height: 1.4; margin: -4px 0 4px; }
.net-note { opacity: 0.7; }

@media (max-width: 360px) {
  .wallet-drawer .receive-heading h2 { font-size: 1.06rem; }
  .method-btn { font-size: .84rem; }
  .qr-actions { gap: 7px; }
  .qr-actions .btn-primary svg { display: none; }
  .mnemonic-grid { grid-template-columns: repeat(2, 1fr); }
}
@media (prefers-reduced-motion: reduce) {
  .drawer-enter-active, .drawer-leave-active, .drawer-overlay-enter-active, .drawer-overlay-leave-active { transition: none; }
}
.server-info {
  overflow-wrap: anywhere; margin-top: 16px; padding: 12px; border-radius: 10px;
  background: var(--bg-elevated); font-size: 0.72rem; line-height: 1.6;
}

.overlay {
  position: fixed; inset: 0; background: rgba(0, 0, 0, 0.65);
  display: flex; align-items: center; justify-content: center;
  z-index: 300; padding: 24px;
}
.modal-card { background: var(--bg); border: 1px solid var(--border); border-radius: 14px; padding: 24px; max-width: 420px; width: 100%; max-height: 90dvh; overflow-y: auto; }
.modal-title { margin: 0 0 8px; font-size: 1.2rem; }
.modal-desc { font-size: 0.85rem; margin: 0 0 16px; }
.modal-actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 16px; }
.key-display {
  background: var(--bg-elevated); border: 1px solid var(--border-light);
  border-radius: 10px; padding: 12px; cursor: pointer; margin: 12px 0;
  code { font-size: 0.75rem; word-break: break-all; }
  /* The copy hint here reused .address-action, which is only styled under
     .address-box — so it rendered at default (large, left) size. Style it here. */
  .address-action { display: block; margin-top: 8px; text-align: center; font-size: 0.68rem; color: var(--text-muted); }
}
.browser-saved-note { font-size: 0.8rem; color: var(--gold); text-align: center; margin: 0 0 12px; }

.fade-enter-active, .fade-leave-active { transition: opacity 0.2s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

.toast {
  position: fixed; bottom: 24px; right: 24px;
  background: var(--bg-elevated); border: 1px solid var(--border-light);
  border-radius: 10px; padding: 10px 16px; font-size: 0.85rem;
  z-index: 400;
  /* Wrap + cap so a long raw error (e.g. INVALID_VTXO_SCRIPT …) stays on-screen
     instead of overflowing off the left edge; scroll if it's really long. */
  max-width: min(92vw, 420px);
  white-space: normal; word-break: break-word; line-height: 1.35;
  max-height: 40vh; overflow-y: auto;
  &.error { border-color: var(--red); color: var(--red); }
  &.success { border-color: var(--green); color: var(--green); }
}
.toast-enter-active, .toast-leave-active { transition: all 0.3s; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(20px); }
</style>
