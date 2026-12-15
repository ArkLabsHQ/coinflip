<template>
  <div class="trace">
    <div class="intro">
      <div>
        <h3>One proof, different rolls</h3>
        <p>Real <a :href="drandProofUrl(round, 'evmnet')" target="_blank" rel="noopener noreferrer">evmnet round 22,936,000 ↗</a> · Two sample tickets · No funds</p>
      </div>
      <button class="verify" type="button" :disabled="checking || verified" @click="verify">
        {{ checking ? 'Checking proof…' : verified ? '✓ Signature verified' : 'Verify signature' }}
      </button>
    </div>
    <p class="feedback" role="status">
      {{ feedback || 'Verify the saved proof in this browser using the evmnet group key.' }}
    </p>
    <div class="choices" role="group" aria-label="Sample input">
      <button v-for="name in examples" :key="name" type="button" :aria-pressed="sample === name"
        @click="sample = name">{{ name }}</button>
    </div>

    <div aria-live="polite">
      <p class="sample-info" v-if="practice">Practice hashes only the verified signature. Everyone playing the same practice round gets the same roll.</p>
      <p class="sample-info" v-else>Both tickets pick heads for 500 sats. Only the last byte of the ticket ID changes, from <b>43</b> to <b>44</b> in hex. In Live, the entire ticket is fixed before publication.</p>
      <ol v-if="digest" class="pipeline">
        <li><span>SHA-256 input</span><strong>{{ practice ? 'Signature' : 'Tag + proof + ticket + slot' }}</strong></li>
        <li><span>First hash byte</span><strong>0x{{ digest.slice(0, 2) }} = {{ first }}</strong></li>
        <li><span>Remainder</span><strong>{{ first }} % 64 = {{ roll }}</strong></li>
        <li><span>Displayed roll</span><strong>{{ roll + 1 }} of 64 · {{ roll % 2 ? 'Tails' : 'Heads' }}</strong></li>
      </ol>
      <p v-else-if="hashError" role="alert">This browser couldn’t calculate SHA-256. You can still check the inputs below.</p>
      <p v-else>Calculating the sample…</p>
    </div>
    <details>
      <summary>Inspect the exact bytes</summary>
      <p>Concatenate the fields in this order as raw bytes. The domain tag is UTF-8. Decode the other fields from hex first.</p>
      <dl>
        <div v-if="!practice"><dt>Domain tag</dt><dd><code>{{ tag }}</code></dd></div>
        <div><dt>Signature · 64 bytes</dt><dd><code>{{ signature }}</code></dd></div>
        <div v-if="!practice"><dt>Ticket · 58 bytes</dt><dd><code>{{ ticket.slice(0, -2) }}<mark>{{ ticket.slice(-2) }}</mark></code></dd></div>
        <div v-if="!practice"><dt>Slot · 1 byte</dt><dd><code>00</code></dd></div>
        <div v-if="digest"><dt>SHA-256 · 32 bytes</dt><dd><code><mark>{{ digest.slice(0, 2) }}</mark>{{ digest.slice(2) }}</code></dd></div>
      </dl>
      <p v-if="!practice">The ticket packs the payout key (32 bytes), stake (4), game code (1), scheduled time (5) and ID (16). Each vault admits one ticket at a time, so its slot is zero. Live hashes the signature itself, before the separate hash used for drand’s public randomness field.</p>
      <p>A byte has 256 possible values. Dividing by 64 gives four ways to get each remainder, so this step adds no bias. Coinflip uses even remainders for heads and odd ones for tails. The display adds one to the remainder.</p>
      <div class="links">
        <a :href="settlement" target="_blank" rel="noopener noreferrer">Settlement contract ↗</a>
        <a :href="repo + 'packages/lib/src/beacon-receipt.ts#L60-L72'" target="_blank" rel="noopener noreferrer">Live calculation ↗</a>
        <a :href="repo + 'src/composables/usePracticeDraw.ts'" target="_blank" rel="noopener noreferrer">Practice calculation ↗</a>
      </div>
    </details>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { hex } from '@scure/base'
import { drandProofUrl } from '@/services/drandChain'

defineProps<{ repo: string; settlement: string }>()

// Published vector used in packages/e2e/src/beacon-receipt.unit.test.ts.
// Synthetic Direct tickets use the scheduled time and slot 0, not a queued order.
const round = 22936000
const signature = '0da66d02924dc2a9ae06fe60b5239afba88d0d839fab40c57f40d0f56336fa220d4619940f87043a239eb80bc266c12606cbc158fc34f2d46f685f393f595f32'
const tag = 'coinflip/evmnet/v1'
const prefix = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798f40100000070ce116b00' + '43'.repeat(15)
const examples = ['Ticket A', 'Ticket B', 'Practice'] as const
const sample = ref<typeof examples[number]>('Ticket A')
const practice = computed(() => sample.value === 'Practice')
const ticket = computed(() => prefix + (sample.value === 'Ticket A' ? '43' : '44'))
const hashes = ref<string[]>([])
const digest = computed(() => hashes.value[examples.indexOf(sample.value)])
const first = computed(() => parseInt(digest.value.slice(0, 2), 16))
const roll = computed(() => first.value % 64)
const hashError = ref(false)
const checking = ref(false)
const verified = ref(false)
const feedback = ref('')

// Rebuild the contract's byte sequence independently of the receipt library.
onMounted(async () => {
  try {
    const domain = new TextEncoder().encode(tag)
    const proof = hex.decode(signature)
    const live = (id: string) => new Uint8Array([...domain, ...proof, ...hex.decode(prefix + id), 0])
    hashes.value = await Promise.all([live('43'), live('44'), new Uint8Array(proof)].map(async input =>
      hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', input)))))
  } catch { hashError.value = true }
})

async function verify() {
  checking.value = true
  feedback.value = ''
  try {
    const { verifyEvmnet } = await import('@arkade-os/spellbook/evmnet')
    verified.value = verifyEvmnet(round, signature)
    feedback.value = verified.value
      ? 'Valid signature for this round. The sample tickets are illustrative and have no settlement transaction.'
      : 'The signature did not match this round. Do not rely on the sample.'
  } catch {
    feedback.value = 'The verifier could not run. Try again when the page can load the verifier.'
  } finally { checking.value = false }
}
</script>

<style scoped>
.trace { background: #171d33; border: 1px solid #354060; border-radius: 16px; padding: 22px 24px; }
.intro, .choices, .links { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
.intro { justify-content: space-between; }
h3 { font-size: 1.28rem; }
a { color: var(--brass); text-underline-offset: .25em; font-weight: 600; }
p { color: #bdc7df; line-height: 1.5; margin-top: 5px; font-size: .94rem; }
button { min-height: 40px; border-radius: 8px; border: 1px solid transparent; background: none; padding: 7px 16px; color: var(--muted); cursor: pointer; }
.verify { border-color: #467e78; color: var(--green-lit); background: #16373f; font-weight: 600; }
.verify:disabled { cursor: default; }
.feedback { color: var(--muted); font-size: .85rem; }
.choices { display: inline-flex; gap: 3px; margin-top: 20px; padding: 4px; background: #0e1426; border-radius: 10px; }
.choices button[aria-pressed=true] { color: #281c07; background: var(--brass); font-weight: 650; }
.choices button:hover:not([aria-pressed=true]) { color: white; }
.sample-info { margin-block: 12px 16px; }
.pipeline { list-style: none; margin: 0 0 18px; padding: 0; display: grid; grid-template-columns: 1.3fr 1fr 1fr 1fr; gap: 26px; }
li { position: relative; display: grid; align-content: center; gap: 6px; border: 1px solid #3a4765; border-radius: 10px; padding: 12px; background: #202a46; }
li:last-child { background: #16373f; border-color: #315e65; color: var(--green-lit); }
li + li::before { content: '→'; position: absolute; width: 26px; text-align: center; right: 100%; top: 50%; transform: translateY(-50%); color: var(--brass); }
span, dt { color: #bdc7df; font-size: .84rem; }
strong { font-size: 1rem; font-variant-numeric: tabular-nums; }
details { border-top: 1px solid var(--line); }
summary { color: var(--brass); cursor: pointer; font-weight: 600; padding-top: 14px; }
dl { margin-block: 14px; }
dl div { display: grid; grid-template-columns: 145px minmax(0,1fr); gap: 4px; padding-block: 5px; }
dd { margin: 0; }
code { font: .88rem/1.5 monospace; overflow-wrap: anywhere; }
mark { background: var(--brass); color: #281c07; }
.links { font-size: .88rem; margin-top: 16px; }
@media (max-width: 760px) {
  .trace { padding: 15px; }
  .choices { width: 100%; flex-wrap: nowrap; }
  .choices button { flex: 1; padding-inline: 3px; font-size: .86rem; }
  .pipeline { grid-template-columns: 1fr; gap: 17px; }
  li { grid-template-columns: 1fr 1.45fr; align-items: center; padding: 10px; }
  strong { font-size: .9rem; text-align: right; }
  li + li::before { content: '↓'; top: -11px; left: calc(50% - 13px); }
  dl div { grid-template-columns: 1fr; }
}
</style>
