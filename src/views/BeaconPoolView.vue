<template>
  <main class="casino-content">
    <header class="casino-page-heading">
      <div>
        <h1>{{ awaitingActivation ? 'Elastic pool' : archivedPool ? archiveName + ' archive' : viewingSaved ? 'Saved vault' : 'Liquidity pool' }}</h1>
        <p v-if="awaitingActivation">The existing Direct pool is still active. <a class="casino-link" href="/pool">Open Direct →</a></p>
        <p v-else-if="retirement">All shares have been redeemed. You can still check receipts and recover saved transfers.</p>
        <p v-else-if="archivedPool">This pool has closed. You can redeem spendable shares with the original wallet. <a class="casino-link" href="/pool">Open active pool →</a></p>
        <p v-else-if="viewingSaved">Your wallet found this vault on Arkade using its saved details. New deposits and wagers are closed.</p>
        <p v-else-if="setupPending">The current pool has no funding yet.</p>
        <p v-else-if="elastic">One share token covers the treasury and four game vaults. Every game contributes to your return.</p>
        <p v-else-if="paired">Both vaults share one token. Your shares track the combined results of every game.</p>
        <p v-else>Provide Bitcoin for live wagers and own a share of the pool.</p>
        <button v-if="viewingSaved && setupPending" type="button" class="casino-text-button saved-return" :disabled="pending || renewing" @click="showSaved = false">← Back to current pool</button>
      </div>
      <span class="casino-tag">
        <span class="casino-dot" :class="{ 'is-live': !poolNotice && liquidityAvailable && !liquidityBusy && !status?.admissionPause }"></span>
        {{ poolLabel }}
      </span>
    </header>

    <div class="casino-layout">
      <section v-if="poolNotice" class="casino-panel casino-pool-waiting" :class="{ 'is-full-width': !showActions }">
        <div role="status">
          <h2>{{ poolNotice.title }}</h2>
          <p>{{ poolNotice.detail }}</p>
        </div>
        <div v-if="setupPending && status?.savedVault && !viewingSaved && !statusError" class="saved-access">
          <h3>Previous vault</h3>
          <p>Your wallet has a saved vault. Check its wagers and shares directly on Arkade.</p>
          <button type="button" class="casino-secondary" @click="showSaved = true">View saved vault</button>
        </div>
        <RouterLink v-if="setupPending && !viewingSaved && !statusError" class="casino-link" to="/">Play practice games</RouterLink>
        <button v-else-if="poolNotice.retry" type="button" class="casino-secondary" @click="retryPool">Retry</button>
        <a v-if="recoveryReview" class="casino-link" :href="poolLink(recoveryReview.id, '/pool')">Review {{ recoveryReview.id === 'primary' ? 'Main' : recoveryReview.id }} pool →</a>
      </section>
      <div v-else-if="status" class="casino-pool-overview">
        <div class="casino-pool-hero">
          <h2>{{ viewingSaved ? 'Saved vault equity' : 'Pool equity' }}</h2>
          <p v-if="elastic && !status.poolEvidence">Syncing…</p>
          <p v-else>{{ formatAmount(status.navSats) }} <small>sats</small></p>
          <div v-if="status.games" class="vault-allocation" role="group" aria-label="Pool allocation">
            <div class="vault-total">
              <span>Treasury <strong>{{ status.bankCashSats === undefined ? '—' : formatAmount(status.bankCashSats) + ' sats' }}</strong></span>
              <span>{{ status.activeCount ?? '—' }} of 4 funded</span>
            </div>
            <dl>
              <div v-for="(game, i) of status.games" :key="i">
                <dt>Vault {{ slot(i) }}</dt>
                <dd>{{ game.head ? formatAmount(game.navSats) + ' sats' : '—' }}</dd>
                <dd :class="{ 'is-open': game.available && !game.busy }">
                  {{ !game.head ? 'Syncing' : !game.navSats ? 'Parked' : game.draw?.delayed ? 'Delayed' :
                    game.busy ? 'In play' : game.available ? 'Open' : 'Paused' }}
                </dd>
              </div>
            </dl>
          </div>
          <dl class="casino-board-meta">
            <div><dt>Shares issued</dt><dd>{{ formatShares(status.supply) }}</dd></div>
            <div><dt>House edge</dt><dd>{{ percentage(status.edgeBps) }}</dd></div>
            <div v-if="!viewingSaved"><dt>Stake ceiling</dt><dd>{{ formatAmount(status.maxStakeSats) }} sats</dd></div>
          </dl>
        </div>

        <section class="casino-pool-position">
          <h2>Your position</h2>
          <p v-if="!wallet">Open your wallet to see the shares available to redeem.</p>
          <PoolPosition v-else :market="status" :format-shares="formatShares" />
          <p v-if="wallet && heldLotSats" class="casino-muted">
            {{ formatAmount(heldLotSats) }} sats are held with your shares, separate from the share value and profit or loss.
            Redeem each lot in full to return all its held sats to your spendable balance.
          </p>
          <details v-if="status.games" class="casino-asset schedules">
            <summary>Vault outputs and renewals</summary>
            <VaultRenewal v-if="status.renewal" :renewal="status.renewal" :saved="viewingSaved" label="Treasury" />
            <template v-for="(game, i) of status.games" :key="i">
              <VaultRenewal v-if="game.renewal" :renewal="game.renewal" :saved="viewingSaved" :label="'Vault ' + slot(i)" />
            </template>
          </details>
          <VaultRenewal v-else-if="status.renewal" :renewal="status.renewal" :saved="viewingSaved" :label="paired ? 'First vault output and renewal' : undefined" />
          <VaultRenewal v-if="status.peer?.renewal" :renewal="status.peer.renewal" :saved="viewingSaved" label="Second vault output and renewal" />
          <details class="casino-asset">
            <summary>Share token</summary>
            <div>
              <code>{{ status.shareAssetId }}</code>
              <button type="button" class="casino-text-button" aria-label="Copy share asset ID" @click="copy(status.shareAssetId, 'Share asset ID')">Copy</button>
            </div>
          </details>
        </section>
      </div>

      <section class="casino-panel casino-controls" :aria-labelledby="showActions ? 'pool-action-heading' : undefined">
        <div v-if="showActions" class="casino-panel-heading">
          <h2 id="pool-action-heading">{{ poolNotice || liquidityOrder ? 'Pool transfer' : 'Manage shares' }}</h2>
          <div v-if="!poolNotice && !liquidityOrder" class="casino-toggle" role="group" aria-label="Pool action">
            <button type="button" :aria-pressed="!withdrawing" :disabled="pending || renewing || !!status?.admissionPause" @click="setAction(false)">Deposit</button>
            <button type="button" :aria-pressed="withdrawing" :disabled="pending || renewing" @click="setAction(true)">Withdraw</button>
          </div>
        </div>

        <div v-if="liquidityOrder" class="casino-recovery">
          <div role="status">
            <p><strong>{{ transferLabel }}</strong></p>
            <p v-if="liquidityOrder.cashRelease">Collect the withdrawal sats into your spendable balance.</p>
            <p v-else-if="!liquidityOrder.confirmed">Check the saved request to finish funding it.</p>
            <p v-else-if="!remainingSeconds">If the request is still open, you can return the funds to your wallet.</p>
            <p v-else-if="liquidityOrder.cashOnly">This withdrawal uses treasury cash at settlement. Your signed minimum still applies.</p>
            <p v-else>The pool can fill this request while your wallet is offline. Your minimum still applies.</p>
          </div>
          <p v-if="liquidityOrder.confirmed && remainingSeconds && !liquidityOrder.cashRelease" class="casino-muted">
            {{ remainingSeconds }}s left to fill
          </p>
          <dl v-if="!liquidityOrder.cashRelease" class="casino-quote">
            <div>
              <dt>{{ liquidityOrder.kind === 'deposit' ? 'Deposit' : 'Shares to redeem' }}</dt>
              <dd>{{ transferAmount(liquidityOrder.amount, liquidityOrder.kind === 'withdraw') }}</dd>
            </div>
            <div>
              <dt>Minimum return</dt>
              <dd>{{ transferAmount(liquidityOrder.minimum, liquidityOrder.kind === 'deposit') }}</dd>
            </div>
          </dl>
          <button type="button" class="casino-secondary" :disabled="pending || !!checkingTransfer || !wallet" @click="recover">
            {{ pending ? progress || 'Checking…' : transferAction }}
          </button>
          <button type="button" class="casino-text-button" @click="copy(liquidityOrder.orderTxid, 'Request transaction ID')">
            Copy request ID
          </button>
        </div>
        <div v-else-if="transferPending" class="casino-recovery">
          <p>A pool transfer still needs to finish.</p>
          <button type="button" class="casino-secondary" :disabled="pending || !wallet" @click="recover">
            {{ pending ? progress || 'Recovering…' : 'Resume pool transfer' }}
          </button>
        </div>

        <form v-if="!poolNotice && !liquidityOrder" class="casino-form" @submit.prevent="submit">
          <div v-if="withdrawing && readyLots.length" class="casino-stack">
            <label for="pool-share-lot">Share lot</label>
            <select id="pool-share-lot" v-model="selectedLotKey" class="casino-share-lot" :disabled="pending || renewing">
              <option v-for="lot in readyLots" :key="lotKey(lot)" :value="lotKey(lot)">
                {{ formatShares(lot.shares) }} shares · {{ lot.txid.slice(0, 8) }}:{{ lot.vout }}
              </option>
            </select>
          </div>
          <div class="casino-stack">
            <label for="pool-amount">{{ withdrawing ? 'Shares to redeem' : 'Amount to deposit' }}</label>
            <div class="casino-amount">
              <input id="pool-amount" v-model="amount" :inputmode="withdrawing ? 'decimal' : 'numeric'" autocomplete="off" :disabled="pending || renewing" placeholder="0" />
              <span>{{ withdrawing ? 'shares' : 'sats' }}</span>
            </div>
            <div v-if="withdrawing && selectedLot" class="casino-amount-actions">
              <button type="button" :disabled="pending || renewing" @click="amount = formatShares(selectedLot.shares, false)">Max this lot</button>
            </div>
          </div>

          <div v-if="cashOnlyOffered" class="cash-exit">
            <label>
              <input v-model="cashConsent" type="checkbox" :disabled="pending || renewing" />
              Accept a cash-only withdrawal
            </label>
            <p>A game vault is unavailable. You can wait for full pricing or redeem part of the share supply against treasury cash.</p>
            <p>Redeemed shares give up their claim on any funds still in game vaults at payout. This can permanently reduce your return.</p>
          </div>
          <dl class="casino-quote">
            <div v-if="cashOnly && status?.bankCashSats"><dt>Treasury cash</dt><dd>{{ formatAmount(status.bankCashSats) }} sats</dd></div>
            <div v-if="cashOnly && fullQuote"><dt>At full equity</dt><dd>{{ formatAmount(fullQuote.outcome) }} sats</dd></div>
            <div><dt>Fee kept by the pool</dt><dd>{{ feePreview }}</dd></div>
            <div><dt>{{ cashOnly ? 'Minimum cash payout' : withdrawing ? 'Estimated payout' : 'Estimated shares' }}</dt><dd>{{ outcomePreview }}</dd></div>
          </dl>
          <p v-if="cashOnly" class="casino-muted">The pool returns idle vault funds to the treasury before payment. You may receive more than this minimum.</p>
          <p v-if="!withdrawing" class="casino-muted">
            <strong v-if="depositAmount">Minimum balance {{ formatAmount(BigInt(depositAmount) + POOL_RESERVE_SATS) }} sats.</strong>
            At least {{ formatAmount(POOL_RESERVE_SATS) }} extra sats go into the new share lot. Redeem the lot in full to release its held sats.
          </p>
          <p v-else-if="releasedLotSats !== undefined && quote" class="casino-muted">
            Full redemption releases {{ formatAmount(releasedLotSats) }} sats held with this lot, plus the pool payout.
            <strong>Estimated total to wallet {{ formatAmount(releasedLotSats + quote.outcome) }} sats.</strong>
          </p>
          <p v-else-if="selectedLotSats" class="casino-muted">
            {{ formatAmount(selectedLotSats) }} sats are held with this lot. Redeem it in full to release them all.
          </p>
          <p v-if="withdrawing && quote?.outcome === 0n" class="casino-muted">Increase the share amount to reach a whole-sat payout.</p>
          <p v-if="quoteChanged" class="casino-message" role="status">The pool quote changed. Review it before signing.</p>
          <p v-if="elastic && review" class="casino-muted">
            The treasury collects funds from idle vaults. If your minimum isn't met within two minutes, you can reclaim your {{ withdrawing ? 'shares' : 'deposit' }}.
          </p>
          <button type="submit" class="casino-primary" :disabled="button.disabled">{{ button.label }}</button>
          <button v-if="review" type="button" class="casino-secondary" :disabled="pending" @click="review = undefined">Cancel review</button>
        </form>

        <WalletRenewal v-if="wallet" :wallet="wallet" :minimum-sats="(withdrawing ? 0 : depositAmount ?? 0) + Number(POOL_RESERVE_SATS)"
          :share-asset-id="status?.shareAssetId || undefined" :renew-shares="renewShares" :needed="!poolNotice && (needsRenewal || !!renewShares)"
          :disabled="pending || !!status?.pending || transferPending" @busy="renewing = $event" @renewed="afterRenewal" />
        <p v-if="actionError" class="casino-message is-error" role="alert">{{ actionError }}</p>
        <p v-else-if="!poolNotice && !liquidityOrder && status?.cashOnlyReady && !withdrawing" class="casino-message" role="status">
          Deposits are paused. Choose Withdraw to review a partial cash-only exit.
        </p>
        <p v-else-if="!poolNotice && !liquidityOrder && elastic && liquidityBusy && !cashOnlyOffered" class="casino-message" role="status">
          Full-value transfers reopen when all active games have settled.
        </p>
        <p v-else-if="!poolNotice && !cashOnlyOffered && status?.settlementDelayed" class="casino-message" role="status">{{ status.reason }}</p>
        <p v-else-if="!poolNotice && !elastic && liquidityBusy && !liquidityOrder" class="casino-message" role="status">
          {{ paired ? 'You can transfer shares once both vaults are idle.' : canQueue ? 'You can queue a transfer while the current batch settles.' : 'A batch is settling. Transfers reopen once the pool is ready.' }}
        </p>
        <p v-else-if="!poolNotice && status?.admissionPause" class="casino-message" role="status">
          New wagers and deposits are paused. You can still withdraw shares when the pool is ready.
        </p>
        <p v-else-if="!poolNotice && !cashOnlyOffered && status?.reason" class="casino-message" role="status">{{ status.reason }}</p>
        <a v-if="!poolNotice && recoveryReview" class="casino-link" :href="poolLink(recoveryReview.id, '/pool')">Review {{ recoveryReview.id === 'primary' ? 'Main' : recoveryReview.id }} pool →</a>
        <p v-if="!poolNotice && !liquidityOrder" class="casino-muted casino-form-note">{{ withdrawing ? 'Share value changes with the pool’s results.' : 'Shares gain value when the pool wins and can lose value when players win.' }}</p>
        <div v-if="txid" class="casino-transaction" role="status">
          <strong>{{ completion }}</strong>
          <code>{{ txid }}</code>
          <button type="button" class="casino-text-button" @click="copy(txid, 'Transaction ID')">Copy transaction ID</button>
        </div>
        <p v-if="copied" class="casino-muted" aria-live="polite">{{ copied }}</p>
      </section>
    </div>

    <LiveDrawStatus v-if="status?.draw && !poolNotice" :saved="viewingSaved" :draw="status.draw" :snapshot="status.poolEvidence?.snapshot" />
    <LiveDrawStatus v-if="status?.peer?.draw && !poolNotice" :saved="viewingSaved" :draw="status.peer.draw" :snapshot="status.peer.evidence?.snapshot" />
    <template v-for="(game, i) in status?.games" :key="i">
      <LiveDrawStatus v-if="game.draw && !poolNotice" :saved="viewingSaved" :draw="game.draw" :snapshot="game.evidence?.snapshot" :label="'Vault ' + slot(i) + ' draw'" />
    </template>
    <PoolActivity v-if="!archivedPool && !status?.savedVault && (retirement || !status || (status.poolHead && (!elastic || status.poolEvidence)))" :retired="retirement" :head="status?.poolHead" :evidence="status?.poolEvidence" :nav-sats="status?.navSats" :supply="status?.supply" />

    <section v-if="!retirement" class="casino-ledger" aria-labelledby="pool-rules-heading">
      <div class="casino-section-heading">
        <div>
          <h2 id="pool-rules-heading">How shares work</h2>
          <p>Each share is a claim on a fraction of the pool’s Bitcoin.</p>
        </div>
        <RouterLink class="casino-link" to="/how-it-works">View pool rules</RouterLink>
      </div>
      <div class="casino-pool-rules">
        <p>The pool keeps the fees shown in each quote. Higher multipliers lower the maximum stake to limit what the pool can lose.</p>
        <p>Pool capital is at risk. Redeem shares at their current value when the pool is ready.</p>
      </div>
    </section>
  </main>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { walletTable } from '@/store/modules/ark/walletRuntime'
import VaultRenewal from '@/components/arcade/VaultRenewal.vue'
import PoolPosition from '@/components/arcade/PoolPosition.vue'
import PoolActivity from '@/components/arcade/PoolActivity.vue'
import LiveDrawStatus from '@/components/arcade/LiveDrawStatus.vue'
import { formatAmount, needsCoinRenewal, parseSats, percentage, useBeaconTable, type TableAction } from '@/composables/useBeaconTable'
import { formatShares, shareDecimal } from '@/utils/formatShares'
import { totalShareLotSats } from '@/utils/shareLotSats'
import type { QueuedLiquidity, ShareLotOutpoint } from '@/services/beaconLiquidity'
import { requestRetiredPoolCheck, type RetiredPoolActivity } from '@/services/poolCheck'
import { archivedPool, poolId, poolLink } from '@/services/arcadeLane'
import { canReviewRecovery, otherPoolsKey, usePoolReview } from '@/services/otherPools'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip/token-vault'
import { POOL_SHARE_UNITS_PER_SAT } from 'arkade-coinflip'
import { POOL_RESERVE_SATS } from 'arkade-coinflip/dist/pool-protocol.js'

const WalletRenewal = defineAsyncComponent(() => import('@/components/arcade/WalletRenewal.vue'))

const emit = defineEmits<{ 'open-wallet': [] }>()
const router = useRouter()
const {
  status, statusError, actionError, pending, progress, initialized, wallet, balance, owner,
  refresh, afterRenewal, perform, copied, copy, connect,
} = useBeaconTable()
const archiveName = poolId === 'primary' ? 'Main' : poolId === 'direct' ? 'Direct' : 'North'
const awaitingActivation = archivedPool && poolId === 'elastic'
const elastic = computed(() => status.value?.receiptVault?.beacon.elasticDirect === 1)
const slot = (i: number) => 'ABCD'[i]
const paired = computed(() => status.value?.receiptVault?.beacon.pairedDirect === 1)
const liquidityAvailable = computed(() => status.value?.liquidityReady ?? status.value?.available)
const liquidityBusy = computed(() => status.value?.liquidityBusy ?? status.value?.busy)
const renewing = ref(false)
const withdrawing = ref(archivedPool)
const cashConsent = ref(false)
const cashOnlyOffered = computed(() => elastic.value && withdrawing.value && !!status.value?.cashOnlyReady &&
  !!status.value.bankCashSats && !status.value.savedVault && !archivedPool)
const cashOnly = computed(() => cashOnlyOffered.value && cashConsent.value)
watch([cashOnlyOffered, owner, () => status.value?.shareAssetId], () => { cashConsent.value = false })
const amount = ref('')
const review = ref<string>()
const quoteChanged = ref(false)
const txid = ref('')
const completion = ref('')
const savedOrder = shallowRef<QueuedLiquidity>()
const finishedOrderId = ref('')
let activeAsset = ''
const checkingTransfer = shallowRef<symbol>()
let transferGeneration = 0
onScopeDispose(() => { transferGeneration++ })
const now = ref(Date.now())
const liquidityOrder = computed(() => {
  const order = savedOrder.value
  return wallet.value && order?.orderTxid !== finishedOrderId.value ? order : undefined
})
const transferPending = computed(() => {
  const order = status.value?.liquidityOrder
  return !!liquidityOrder.value || (!!status.value?.liquidityPending && (!order || order.orderTxid !== finishedOrderId.value))
})
const remainingSeconds = computed(() => Math.max(0, (liquidityOrder.value?.expires ?? 0) - Math.floor(now.value / 1000)))
const transferLabel = computed(() => {
  const order = liquidityOrder.value
  if (order?.cashRelease) return 'Withdrawal verified'
  if (!order?.confirmed) return 'Transfer funding needs confirmation'
  if (!remainingSeconds.value) return 'Transfer deadline reached'
  return order.kind === 'deposit' ? 'Deposit queued' : order.cashOnly ? 'Cash-only withdrawal queued' : 'Withdrawal queued'
})
const transferAction = computed(() => {
  if (liquidityOrder.value?.cashRelease) return 'Collect sats'
  if (!liquidityOrder.value?.confirmed) return 'Resume funding'
  return remainingSeconds.value ? 'Check transfer' : 'Recover expired transfer'
})
watch(() => status.value?.shareAssetId, asset => {
  if (!asset) return
  if (activeAsset && asset !== activeAsset) resetTransfer()
  activeAsset = asset
})
watch(status, market => {
  // A missing public snapshot says nothing about another tab's completion.
  // Only a wallet read can positively report an empty or direct journal.
  const order = market?.liquidityOrder
  if (!order && market?.liquidityRevision !== undefined) savedOrder.value = undefined
  if (!order || !wallet.value || !owner.value || order.orderTxid === finishedOrderId.value) return
  const saved = savedOrder.value
  if (!saved || saved.orderTxid !== order.orderTxid || !saved.confirmed || (order.confirmed && (!saved.cashRelease || order.cashRelease))) {
    savedOrder.value = order
  }
})
watch([() => liquidityOrder.value?.orderTxid, () => liquidityOrder.value?.confirmed && !liquidityOrder.value.cashRelease, wallet, owner],
  ([id, confirmed, connected, key], _, cleanup) => {
    if (!id || !connected || !key) return
    const tick = () => { now.value = Date.now() }
    tick()
    const clock = confirmed ? setInterval(tick, 1_000) : undefined
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      if (!active) return
      if (!document.hidden) await checkTransfer()
      if (active) timer = setTimeout(poll, 3_000)
    }
    if (confirmed) timer = setTimeout(poll, 1_000)
    cleanup(() => {
      active = false
      clearInterval(clock)
      clearTimeout(timer)
    })
  })
const reviewPool = usePoolReview(inject(otherPoolsKey, {}), status)
const retirement = shallowRef<RetiredPoolActivity>()
const retry = ref(0)
const retirementKey = computed(() => {
  const market = status.value
  if (!statusError.value && market?.missingSnapshot === 'indexing' && !market.available && !market.poolHead && !market.poolEvidence) {
    return JSON.stringify(market.receiptVault)
  }
  return undefined
})
watch([retirementKey, retry], ([key], _, cleanup) => {
  retirement.value = undefined
  const descriptor = status.value?.receiptVault
  if (!key || !descriptor) return
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const recheck = () => {
    if (document.hidden) timer = setTimeout(recheck, 30_000)
    else retry.value++
  }
  const cancel = requestRetiredPoolCheck(descriptor, report => {
    if (!active || retirementKey.value !== key) return
    if (report) retirement.value = report
    else timer = setTimeout(recheck, 30_000)
  })
  cleanup(() => {
    active = false
    clearTimeout(timer)
    cancel?.()
  })
}, { immediate: true })

async function retryPool() {
  const key = retirementKey.value
  await refresh()
  if (key && key === retirementKey.value && !retirement.value) retry.value++
}

const recoveryReview = computed(() => {
  if (pending.value || transferPending.value || renewing.value || review.value || txid.value || actionError.value) return
  if (canReviewRecovery(status.value, !!statusError.value, initialized.value, !!wallet.value)) return reviewPool()
  return undefined
})
const showSaved = ref(false)
const setupPending = computed(() => status.value?.missingSnapshot === 'unconfigured' || status.value?.savedVault === 'unconfigured')
const viewingSaved = computed(() => !!status.value?.savedVault && (!setupPending.value || showSaved.value))
watch([owner, wallet, () => status.value?.shareAssetId, () => status.value?.savedVault], () => {
  showSaved.value = false
  if (review.value) setAction(!!status.value?.admissionPause)
})
const poolNotice = computed(() => {
  const market = status.value
  if (awaitingActivation) {
    return { label: 'Pending', title: 'Awaiting activation', detail: 'Wagers and transfers open here after the new treasury and game vaults are verified.' }
  }
  if (market?.missingSnapshot === 'recovering') {
    return { label: 'Connecting', title: 'Checking pool', detail: 'Your saved request is available while the pool connects.' }
  }
  if (statusError.value || market?.missingSnapshot === 'offline') {
    return { label: 'Connection issue', title: 'Couldn’t reach the pool', detail: statusError.value || market?.reason, retry: true }
  }
  if (!market) {
    return { label: 'Connecting', title: 'Checking pool', detail: 'Reading the latest pool state.' }
  }
  if (setupPending.value && !viewingSaved.value) {
    return { label: 'Setup pending', title: 'Waiting for pool funding', detail: 'The operator needs to verify a draw and fund the pool.' }
  }
  if (retirement.value) {
    const shares = formatShares(BigInt(retirement.value.sharesBurned))
    const payout = formatAmount(BigInt(retirement.value.finalWithdrawalSats))
    return { label: 'Pool closed', title: 'Final withdrawal verified',
      detail: `The last provider redeemed ${shares} shares for ${payout} sats. The pool has no remaining equity or outstanding shares.` }
  }
  if (archivedPool && !wallet.value) {
    return { label: 'Closed', title: 'Archived pool', detail: 'Open the wallet that holds the shares to check for a redemption.' }
  }
  if (market.missingSnapshot === 'indexing' && !market.cashOnlyReady) {
    return { label: 'Sync pending', title: 'Syncing pool state', detail: market.reason, retry: true }
  }
  if (!market.shareAssetId) {
    return { label: 'Unavailable', title: 'Pool unavailable', detail: market.reason, retry: true }
  }
  return null
})
const poolLabel = computed(() => {
  if (poolNotice.value) return poolNotice.value.label
  if (status.value?.cashOnlyReady) return 'Cash-only exits'
  if (status.value?.settlementDelayed) return 'Settlement delayed'
  if (status.value?.admissionPause === 'recovery-only') return 'Recovery only'
  if (status.value?.admissionPause) return 'Wagers paused'
  if (liquidityBusy.value) return elastic.value ? 'Games in progress' : 'Settling a batch'
  return liquidityAvailable.value ? 'Pool active' : 'Transfers paused'
})
const showActions = computed(() => !poolNotice.value || transferPending.value || !!txid.value || !!actionError.value)
const lotKey = (lot: ShareLotOutpoint) => `${lot.txid}:${lot.vout}`
const heldLotSats = computed(() => status.value && totalShareLotSats(status.value.shareLots))
const readyLots = computed(() => status.value?.shareLots.filter(lot => lot.ready) ?? [])
const agingLots = computed(() => status.value?.shareLots.filter(lot => !lot.ready) ?? [])
const chosenLotKey = ref('')
const selectedLot = computed(() => readyLots.value.find(lot => lotKey(lot) === chosenLotKey.value) ?? readyLots.value[0])
const selectedLotSats = computed(() => selectedLot.value && totalShareLotSats([selectedLot.value]))
const selectedLotKey = computed({
  get: () => selectedLot.value ? lotKey(selectedLot.value) : '',
  set: (key: string) => {
    chosenLotKey.value = key
    cashConsent.value = false
    amount.value = ''
    review.value = undefined
    quoteChanged.value = false
    actionError.value = ''
  },
})
const depositAmount = computed(() => parseSats(amount.value))
const depositNeedsFunding = computed(() => !withdrawing.value && balance.value !== null &&
  (balance.value === 0 || (depositAmount.value !== undefined && depositAmount.value + Number(POOL_RESERVE_SATS) > balance.value)))
const renewShares = computed(() => withdrawing.value ? agingLots.value[0]?.shares : undefined)
const needsRenewal = computed(() => !withdrawing.value && needsCoinRenewal(status.value?.funding, depositAmount.value))
const withdrawalAmount = computed(() => {
  const parsed = /^(\d{0,7})(?:\.(\d{0,6}))?$/.exec(amount.value.trim().replace(shareDecimal, '.'))
  if (!parsed) return 0n
  const [, whole, fraction = ''] = parsed
  return BigInt(whole || '0') * POOL_SHARE_UNITS_PER_SAT + BigInt(fraction.padEnd(6, '0'))
})
const canQueue = computed(() => status.value?.receiptVault?.beacon.atomicLiquidity === 1 &&
  (paired.value ? cashOnly.value || !!liquidityAvailable.value && (withdrawing.value || !status.value?.admissionPause)
    : !status.value?.admissionPause && (!withdrawing.value || withdrawalAmount.value !== status.value.supply)))
function quoteAt(navSats?: number) {
  const market = status.value
  if (!market || market.supply === 0n || !navSats || navSats <= 0) return undefined

  if (withdrawing.value) {
    const shares = withdrawalAmount.value
    if (!selectedLot.value || shares <= 0n || shares > selectedLot.value.shares || shares > market.supply) return undefined
    const { feeSats, payoutSats } = quoteVaultWithdrawal(BigInt(navSats), market.supply, shares, market.withdrawalFeeBps)
    return { fee: feeSats, outcome: payoutSats }
  }
  if (depositAmount.value === undefined) return undefined
  const { feeSats, mintedShares } = quoteVaultDeposit(BigInt(navSats), market.supply, BigInt(depositAmount.value), market.depositFeeBps)
  return { fee: feeSats, outcome: mintedShares }
}
const fullQuote = computed(() => quoteAt(status.value?.navSats))
const quote = computed(() => !cashOnly.value ? fullQuote.value : withdrawalAmount.value === status.value?.supply
  ? undefined : quoteAt(status.value?.bankCashSats))
const releasedLotSats = computed(() => withdrawing.value && quote.value && quote.value.outcome > 0n &&
  withdrawalAmount.value === selectedLot.value?.shares ? selectedLotSats.value : undefined)
const feePreview = computed(() => {
  if (quote.value) return `${formatAmount(quote.value.fee)} sats`
  if (!status.value) return '—'
  return percentage(withdrawing.value ? status.value.withdrawalFeeBps : status.value.depositFeeBps)
})
const outcomePreview = computed(() => {
  if (!quote.value) return '—'
  return withdrawing.value ? `${formatAmount(quote.value.outcome)} sats` : `${formatShares(quote.value.outcome)} shares`
})
const quoteKey = computed(() => quote.value && JSON.stringify({
  action: withdrawing.value ? 'withdraw' : 'deposit',
  cashOnly: cashOnly.value,
  comparedPayout: cashOnly.value ? fullQuote.value?.outcome.toString() : undefined,
  input: withdrawing.value ? String(withdrawalAmount.value) : depositAmount.value,
  fee: String(quote.value.fee),
  outcome: String(quote.value.outcome),
  asset: status.value?.shareAssetId,
  lot: withdrawing.value ? selectedLotKey.value : undefined,
  lotValue: withdrawing.value ? selectedLot.value?.value : undefined,
}))
watch(quoteKey, (key) => {
  if (review.value && review.value !== key) {
    review.value = undefined
    quoteChanged.value = true
  }
})
watch(amount, () => { quoteChanged.value = false; actionError.value = '' })
watch(() => status.value?.admissionPause, (pause) => {
  if (pause && !withdrawing.value) setAction(true)
})
watch([wallet, owner], () => {
  setAction(!!status.value?.admissionPause)
  resetTransfer()
  activeAsset = ''
})

const button = computed(() => {
  if (renewing.value) return { disabled: true, label: 'Renewing wallet coins…' }
  if (pending.value) return { disabled: true, label: progress.value || 'Waiting for wallet…' }
  if (transferPending.value) return { disabled: true, label: 'Transfer in progress' }
  if (cashOnlyOffered.value && !cashOnly.value) return { disabled: true, label: 'Full-value withdrawals paused' }
  if (status.value?.settlementDelayed && !cashOnly.value) return { disabled: true, label: 'Transfers paused' }
  if (liquidityBusy.value && !canQueue.value) return { disabled: true, label: elastic.value ? 'Waiting for games…' : 'Settling a batch…' }
  if (status.value?.admissionPause && !withdrawing.value) return { disabled: true, label: 'Deposits paused' }
  if ((!liquidityAvailable.value && !cashOnly.value) || poolNotice.value) return { disabled: true, label: 'Transfers paused' }
  if (!initialized.value) return { disabled: false, label: 'Set up wallet' }
  if (!wallet.value) return { disabled: false, label: 'Connect wallet' }
  if (!withdrawing.value && balance.value === null) return { disabled: true, label: 'Syncing balance…' }
  if (depositNeedsFunding.value) {
    return { disabled: false, label: 'Fund wallet' }
  }
  if (renewShares.value && !selectedLot.value) {
    return { disabled: true, label: 'Renew share lot first' }
  }
  if (needsRenewal.value) return { disabled: true, label: 'Renew wallet coins first' }
  if (elastic.value && withdrawing.value && withdrawalAmount.value === status.value?.supply && !status.value.finalWithdrawalReady) {
    return { disabled: true, label: cashOnly.value ? 'Leave some shares outstanding' : 'Waiting for all vaults to renew' }
  }
  if (!quote.value || quote.value.outcome <= 0n) return { disabled: true, label: withdrawing.value ? 'Enter a valid share amount' : 'Enter a valid deposit' }
  if (cashOnly.value) return { disabled: false, label: review.value ? 'Confirm cash-only withdrawal' : 'Review cash-only withdrawal' }
  return { disabled: false, label: review.value ? (withdrawing.value ? 'Confirm withdrawal' : 'Confirm deposit') : (withdrawing.value ? 'Review withdrawal' : 'Review deposit') }
})

function setAction(value: boolean) {
  withdrawing.value = value
  cashConsent.value = false
  chosenLotKey.value = ''
  amount.value = ''
  review.value = undefined
  quoteChanged.value = false
  actionError.value = ''
}

function transferAmount(value: string, shares: boolean) {
  const amount = BigInt(value)
  return shares ? `${formatShares(amount)} shares` : `${formatAmount(amount)} sats`
}

function resetTransfer() {
  transferGeneration++
  checkingTransfer.value = undefined
  savedOrder.value = undefined
  finishedOrderId.value = ''
  txid.value = ''
}

function currentTransferContext() {
  const generation = transferGeneration, connected = wallet.value, key = owner.value
  return () => generation === transferGeneration && wallet.value === connected && owner.value === key
}

function finishTransfer(result: { txid: string; refunded: boolean }, order?: QueuedLiquidity) {
  if (order) {
    finishedOrderId.value = order.orderTxid
    savedOrder.value = undefined
  }
  actionError.value = ''
  txid.value = result.txid
  completion.value = result.refunded ? 'Pool transfer refunded' :
    order?.kind === 'deposit' ? 'Deposit complete' : order?.kind === 'withdraw' ? 'Withdrawal complete' : 'Pool transfer complete'
}

async function checkTransfer(manual = false) {
  const order = liquidityOrder.value, connected = wallet.value
  if (!order?.confirmed || order.cashRelease || !connected || pending.value || checkingTransfer.value) return
  const current = currentTransferContext()
  const check = Symbol()
  checkingTransfer.value = check
  if (manual) actionError.value = ''
  try {
    const result = await walletTable(connected).checkLiquidity(connected, order.revision)
    if (result && current() && liquidityOrder.value?.revision === order.revision) {
      finishTransfer(result, order)
      void refresh()
    }
  } catch (error) {
    if (manual && current() && liquidityOrder.value?.revision === order.revision) {
      actionError.value = error instanceof Error ? error.message : 'Couldn’t check the saved transfer.'
      void refresh()
    }
  } finally {
    if (checkingTransfer.value === check) checkingTransfer.value = undefined
  }
}

async function recover() {
  const order = liquidityOrder.value
  if (order?.confirmed && !order.cashRelease && order.expires * 1000 > Date.now()) return checkTransfer(true)
  const revision = order?.revision ?? status.value?.liquidityRevision
  if (!revision) return refresh()
  const current = currentTransferContext()
  const result = await perform((connected, api) => api.resumeLiquidity(connected, revision), 'Recovering pool transfer…', true)
  // perform refreshes before returning. Another tab may already have funded
  // a replacement. Never dismiss its controls or attribute this fill to it.
  const latest = liquidityOrder.value?.revision ?? status.value?.liquidityRevision
  if (result && current() && (!latest || latest === revision)) finishTransfer(result, order)
}

async function submit() {
  if (button.value.disabled) return
  if (!initialized.value) {
    await router.push({ path: '/setup', query: { returnTo: '/pool' } })
    return
  }
  if (!wallet.value) {
    await connect().catch(() => undefined)
    if (!wallet.value) emit('open-wallet')
    return
  }
  if (depositNeedsFunding.value) {
    emit('open-wallet')
    return
  }
  const key = quoteKey.value
  const minimum = quote.value?.outcome
  if (!key || minimum === undefined) return
  if (review.value !== key) {
    review.value = key
    quoteChanged.value = false
    return
  }
  const isWithdrawal = withdrawing.value
  const lot = selectedLot.value
  const shares = withdrawalAmount.value
  const sats = depositAmount.value ?? 0
  let action: TableAction<string | QueuedLiquidity>
  if (isWithdrawal) {
    if (!lot) return
    action = cashOnly.value
      ? (connected, api) => api.withdrawTable(connected, shares, minimum, lot, true)
      : (connected, api) => api.withdrawTable(connected, shares, minimum, lot)
  } else {
    if (sats === 0) return
    action = (connected, api) => api.depositTable(connected, sats, minimum)
  }
  const current = currentTransferContext()
  const queued = canQueue.value
  review.value = undefined
  txid.value = ''
  const result = await perform(action, queued ? 'Funding transfer request…' : isWithdrawal ? 'Withdrawing…' : 'Depositing…', !queued)
  if (result && current()) {
    cashConsent.value = false
    if (typeof result === 'string') {
      txid.value = result
      completion.value = isWithdrawal ? 'Withdrawal complete' : 'Deposit complete'
    } else {
      savedOrder.value = result
    }
    amount.value = ''
  }
}
</script>

<style scoped>
.vault-allocation { padding: 3px 0 16px; font-size: .86rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.vault-total { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 5px 16px; }
.vault-total strong { margin-left: 5px; font-weight: 600; color: var(--ink); }
.vault-allocation dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(104px, 100%), 1fr)); gap: 8px; margin-top: 12px; }
.vault-allocation dl > div { background: #192139; border-radius: 9px; padding: 10px 12px; }
.vault-allocation dd:first-of-type { margin: 3px 0; color: var(--ink); font-weight: 600; }
.vault-allocation .is-open { color: #77e7c0; }
.cash-exit { padding: 14px; border: 1px solid #6c5842; border-radius: 10px; background: #2b2630; }
.cash-exit label { display: flex; align-items: start; gap: 9px; color: #ffda84; cursor: pointer; }
.cash-exit input { accent-color: #ffcd64; width: 18px; height: 18px; flex: none; }
.cash-exit p { margin-top: 9px; font-size: .84rem; line-height: 1.45; color: #dfd6d3; }
.casino-controls:empty { display: none; }
.saved-access { width: 100%; padding-top: 16px; border-top: 1px solid var(--line); }
.saved-access h3 { font-weight: 650; }
.saved-access button, .saved-return { margin-top: 12px; }
.casino-pool-waiting { display: grid; align-content: start; justify-items: start; gap: 14px; }
.casino-pool-waiting.is-full-width { grid-column: 1 / -1; }
.casino-pool-waiting h2 { font-size: 1.23rem; font-weight: 650; letter-spacing: -.034em; }
.casino-pool-waiting p { color: var(--muted); margin-top: 5px; }
</style>
