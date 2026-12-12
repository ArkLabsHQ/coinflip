<template>
  <div v-if="needed || working || state.status === 'recovery' || quote" class="wallet-renewal">
    <button v-if="state.status === 'recovery'" type="button" class="casino-secondary" :disabled="disabled || working"
      @click="resume">Resume wallet renewal</button>
    <button v-else type="button" class="casino-secondary" :disabled="disabled || working"
      @click="review">{{ renewShares ? 'Review share renewal' : 'Review wallet renewal' }}</button>
    <p v-if="working && !quote" role="status">{{ activity }}</p>
    <p v-else-if="error" class="casino-message is-error" role="alert">{{ error }}</p>
    <p v-else-if="state.status === 'recovery'" class="casino-muted">{{ state.error }}</p>
    <BankrollActionDialog v-if="quote" title="Review wallet renewal" confirm-label="Sign wallet renewal"
      :disabled="working || disabled" @close="close" @confirm="confirm">
      <p class="casino-muted">Renew {{ quote.inputs.length }} wallet {{ quote.inputs.length === 1 ? 'output' : 'outputs' }} to keep these sats available in Arkade.</p>
      <p v-if="quotedShares" class="casino-muted">The same {{ format(quotedShares) }} share units return to your wallet. This does not redeem your shares.</p>
      <dl>
        <div><dt>Selected balance</dt><dd>{{ format(quote.inputTotalSats) }} sats</dd></div>
        <div><dt>Batch fee</dt><dd>{{ format(quote.estimatedFeeSats) }} sats</dd></div>
        <div><dt>Returned to wallet</dt><dd>{{ format(quote.estimatedOutputSats) }} sats</dd></div>
      </dl>
      <p v-if="working" class="casino-muted" role="status">{{ activity }}</p>
    </BankrollActionDialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { poolInputPolicy } from 'arkade-coinflip/dist/pool-game-vault.js'
import BankrollActionDialog from '@/components/BankrollActionDialog.vue'
import { normalizePoolOperatorUrl } from '@/services/bankrollVaultObserver'
import { createFundedPoolInputRenewal } from '@/services/fundedPoolInputRenewal'
import type { FundedPoolInputRenewalDisplay, FundedPoolInputRenewalQuote } from '@/services/fundedPoolTypes'

const props = withDefaults(defineProps<{
  wallet: Wallet; minimumSats?: number; disabled?: boolean; needed?: boolean; shareAssetId?: string; renewShares?: bigint
}>(), { minimumSats: 330, needed: true })
const emit = defineEmits<{ renewed: []; busy: [boolean] }>()
const quote = shallowRef<FundedPoolInputRenewalQuote>()
const quotedShares = computed(() => quote.value?.inputs.flatMap(input => input.assets)
  .reduce((sum, asset) => sum + BigInt(asset.amount), 0n))
const error = ref('')
const working = ref(false)
const activity = ref('')
const ready: FundedPoolInputRenewalDisplay = { status: 'idle', error: null, intentId: null }
const state = shallowRef(ready)
const formatter = new Intl.NumberFormat()
const format = (value: string | bigint) => formatter.format(BigInt(value))
const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)
type Renewal = ReturnType<typeof createFundedPoolInputRenewal>
let service: Promise<Renewal>
let generation = 0
let signing = false

async function connect(wallet: Wallet, isCurrent: () => boolean) {
  const provider = wallet.arkProvider
  if (!('serverUrl' in provider) || typeof provider.serverUrl !== 'string') throw new Error('The wallet operator address is unavailable.')
  const network = wallet.network.name
  if (!network) throw new Error('The wallet network is unavailable.')
  const client = await arkade.Arkade.connect({ arkade: provider, indexer: wallet.indexerProvider, network: wallet.network })
  try {
    if (!isCurrent()) throw new Error('Wallet changed while loading renewal.')
    return createFundedPoolInputRenewal({
      wallet, beacon: true, shareAssetId: props.shareAssetId, minimumLifetimeSeconds: poolInputPolicy(client).minTTL, isCurrent,
      context: {
        publicKey: hex.encode(await wallet.identity.xOnlyPublicKey()),
        network, operatorUrl: normalizePoolOperatorUrl(provider.serverUrl),
      },
      onState: value => { if (isCurrent()) state.value = value },
    })
  } finally { await client.dispose() }
}

watch([() => props.wallet, () => props.shareAssetId], ([wallet], _prior, onCleanup) => {
  const token = ++generation
  const current = () => token === generation
  quote.value = undefined
  error.value = ''
  state.value = ready
  service = connect(wallet, current)
  const connection = service
  void connection.then(renewal => current() ? renewal.refresh() : undefined).catch(failure => {
    if (current()) error.value = message(failure)
  })
  onCleanup(() => {
    generation++
    void service.then(renewal => renewal.dispose(), () => undefined)
    working.value = false
    if (signing) { signing = false; emit('busy', false) }
  })
}, { immediate: true })

watch([() => props.minimumSats, () => props.renewShares], () => { if (!working.value) quote.value = undefined })

function close() {
  if (!working.value) quote.value = undefined
}

async function run(label: string, signs: boolean, action: (renewal: Renewal) => Promise<void>) {
  if (working.value || props.disabled) return
  working.value = true
  activity.value = label
  error.value = ''
  const token = generation
  signing = signs
  if (signing) emit('busy', true)
  try {
    let active: Renewal
    try { active = await service }
    catch {
      if (token !== generation) return
      active = await (service = connect(props.wallet, () => token === generation))
    }
    if (token === generation) await action(active)
  } catch (failure) {
    if (token === generation) error.value = message(failure)
  } finally {
    if (token === generation) {
      working.value = false
      if (signing) { signing = false; emit('busy', false) }
    }
  }
}

function review() {
  return run('Checking wallet outputs…', false, async renewal => {
    await renewal.refresh()
    if (state.value.status === 'recovery') return
    const token = generation
    const minimum = props.minimumSats
    const shares = props.renewShares
    const next = await renewal.prepare(shares ? { kind: 'shares', amount: shares } : { kind: 'plain', amount: BigInt(minimum) })
    if (token === generation && minimum === props.minimumSats && shares === props.renewShares) quote.value = next
  })
}

function confirm() {
  const accepted = quote.value
  if (!accepted) return
  return run('Confirming the Arkade batch…', true, async renewal => {
    const token = generation
    try { await renewal.confirm(accepted) }
    finally { if (token === generation) quote.value = undefined }
    if (token === generation) emit('renewed')
  })
}

function resume() {
  return run('Checking the saved Arkade batch…', true, async renewal => {
    const token = generation
    await renewal.recover()
    if (token === generation && state.value.status === 'idle') emit('renewed')
  })
}
</script>

<style scoped>
.wallet-renewal { display: grid; margin-top: 12px; gap: 8px; }
.wallet-renewal p { margin: 0; }
dl { display: grid; gap: 8px; margin: 16px 0 0; font-variant-numeric: tabular-nums; }
dl div { display: flex; justify-content: space-between; gap: 16px; }
dt { color: var(--text-dim); }
dd { margin: 0; }
</style>
