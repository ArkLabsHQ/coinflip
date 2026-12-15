<template>
  <section class="wallet-positions" aria-label="Your pool positions">
    <div class="positions-title">
      <h2>Pool positions</h2>
      <button type="button" class="refresh" :disabled="!wallet || status === 'loading'" @click="refresh()">Refresh</button>
    </div>
    <p v-if="!wallet">Connect your wallet to check your shares.</p>
    <template v-else>
      <p v-if="status === 'error'" role="status">Couldn’t check your positions. Refresh to try again.</p>
      <p v-else-if="status === 'loading'" role="status">Checking your shares…</p>
      <p v-else-if="positions.length && positions.every(p => p.state === 'empty')">You don’t hold any shares yet. Open the pool to review its terms and deposit.</p>
      <p v-else>Pool shares are separate from your available balance.</p>
      <article v-for="row in positions" :key="row.id" :data-position="row.id">
        <div class="position-head">
          <h3>{{ row.name }} pool</h3>
          <a :href="row.href" target="_blank" rel="noopener noreferrer">{{ actionLabel(row) }} ↗</a>
        </div>
        <p v-if="row.withdrawOnly">Withdrawals only. These shares are separate from Elastic.</p>
        <template v-if="row.state === 'held'">
          <div class="net">
            <span>Estimated proceeds from pool</span>
            <strong>{{ sats(row.netSats) }}</strong>
          </div>
          <dl>
            <div><dt>Shares held</dt><dd>{{ row.shareUnits === undefined ? '—' : formatShares(row.shareUnits) }}</dd></div>
            <div v-if="row.heldSats !== undefined"><dt>Sats held with shares</dt><dd>{{ sats(row.heldSats) }}</dd></div>
            <div><dt>Cost of shares held</dt><dd>{{ sats(row.costSats) }}</dd></div>
            <div><dt>Estimated profit / loss</dt>
              <dd class="pnl" :class="{ up: (row.pnlSats ?? 0n) > 0n, down: (row.pnlSats ?? 0n) < 0n }">{{ sats(row.pnlSats, true) }}</dd>
            </div>
          </dl>
          <p v-if="row.returnStatus === 'checking'" role="status">Checking what you paid…</p>
          <p v-else-if="row.netSats === undefined">Withdrawal value is unavailable until the pool can be priced.</p>
          <p v-else-if="row.pnlSats === undefined">We couldn’t verify the cost of all your shares.</p>
          <p v-else>Profit or loss uses the withdrawal value after pool fees, less what you paid for these shares.</p>
          <p v-if="row.heldSats" class="held-sats">Redeem each lot in full to release its held sats. These are separate from share value and profit or loss.</p>
        </template>
        <p v-else-if="row.state === 'unavailable' && status !== 'loading'" role="status">Couldn’t check your shares in this pool.</p>
        <p v-else-if="row.state === 'empty' && !positions.every(p => p.state === 'empty')">No shares held</p>
      </article>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { Wallet } from '@arkade-os/sdk'
import { useWalletPositions, type WalletPoolPosition } from '@/composables/useWalletPositions'
import { formatShares } from '@/utils/formatShares'

const props = defineProps<{ wallet: Wallet | null }>()
const { positions, status, refresh } = useWalletPositions(computed(() => props.wallet), computed(() => !!props.wallet))
function actionLabel(row: WalletPoolPosition) {
  if (row.state === 'pending') return 'Resume transfer'
  if (row.withdrawOnly) return 'Withdraw'
  return row.state === 'held' ? 'Manage' : 'View pool'
}
function sats(amount?: bigint, signed = false) {
  return amount === undefined ? '—' : (signed && amount > 0n ? '+' : '') + amount.toLocaleString() + ' sats'
}
</script>

<style scoped>
.positions-title, .position-head, dl > div { display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
h2, h3, p, dl, dd { margin: 0; }
h2 { font-size: 1.25rem; }
h3 { font-size: 1.05rem; overflow-wrap: anywhere; }
p { color: var(--text-muted); line-height: 1.45; font-size: .88rem; }
button, a { color: var(--gold); background: transparent; padding: 0; border: 0; cursor: pointer; font: inherit; font-size: .9rem; font-weight: 600; min-height: 42px; display: inline-flex; align-items: center; white-space: nowrap; }
button:disabled { opacity: .6; }
article { margin-top: 16px; padding: 8px 16px 14px; border-radius: 14px; background: var(--bg-elevated); border: 1px solid var(--border); }
article p { font-size: .82rem; }
.held-sats { margin-top: 6px; }
.net { margin: 10px 0 14px; font-size: .86rem; color: var(--text-muted); }
.net strong { color: var(--text); font-size: 1.55rem; display: block; overflow-wrap: anywhere; }
dl { border-top: 1px solid var(--border); margin: 0 0 10px; padding-top: 12px; font-size: .9rem; }
dl > div { margin: 0 0 8px; align-items: baseline; }
dt { color: var(--text-muted); }
dd { font-weight: 600; text-align: right; overflow-wrap: anywhere; }
.up { color: var(--green); }
.down { color: var(--red); }
</style>
