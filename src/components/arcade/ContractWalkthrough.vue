<template>
  <section class="walkthrough" aria-label="Elastic contract walkthrough">
    <div class="top">
      <div role="group" aria-label="Transaction flow" class="choices">
        <button v-for="name in flows" :key="name" type="button" :aria-pressed="flow === name"
          @click="flow = name">{{ name }}</button>
      </div>
      <span class="example">MutinyNet Elastic · Worked example</span>
    </div>

    <div class="map" aria-live="polite">
      <ol :key="flow" class="route">
        <li v-for="(step, index) in steps" :key="step.title">
          <div class="illustration">
            <svg viewBox="0 0 96 84" fill="none" aria-hidden="true">
              <g v-if="step.icon === 'wallet'">
                <path d="M10 28L70 9l2 36H10Z" fill="#6c509c" stroke="#ad98f1" stroke-width="2"/>
                <rect x="8" y="26" width="79" height="49" rx="9" fill="#5b4c97" stroke="#beaaff" stroke-width="2"/>
                <circle cx="40" cy="27" r="20" fill="#ffcc61" stroke="#ffe199" stroke-width="2"/>
                <path d="M34 16h8c9 0 9 10 1 10h-9 10c8 0 8 11-2 11h-8m3-21v21m6-24v3m0 21v3" stroke="#a55e12" stroke-linecap="round" stroke-width="3"/>
                <rect x="8" y="35" width="79" height="40" rx="8" fill="#8872d4" stroke="#cab9ff" stroke-width="2"/>
                <path d="M18 45h34" stroke="#ccbbff" stroke-linecap="round" stroke-width="3"/>
                <rect x="62" y="45" width="28" height="19" rx="6" fill="#483878" stroke="#cdbefe" stroke-width="2"/>
                <circle cx="72" cy="54.5" r="3" fill="#ffde8a"/>
              </g>
              <g v-else-if="step.icon === 'draw'" stroke="#84e7d1" stroke-width="3">
                <path d="M16 57a37 37 0 1 1 64 0M26 51a25 25 0 1 1 44 0" opacity=".6"/>
                <circle cx="48" cy="39" r="13" fill="#195768"/>
                <path d="M41 39l5 5 9-10" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M42 54L32 76h32L54 54m-17 9h22"/>
              </g>
              <g v-else-if="step.icon === 'shares'" stroke="#92e7d9" stroke-width="2.5" stroke-linejoin="round">
                <path d="M8 54l40 23 40-23-40-21Z" fill="#165464"/>
                <path d="M8 41l40 23 40-23-40-21Z" fill="#237e85"/>
                <path d="M8 28l40 23 40-23L48 7Z" fill="#45b4aa"/>
                <path d="M31 28l17 10 17-10-17-9Z" fill="#aafbea"/>
              </g>
              <g v-else>
                <rect x="12" y="12" width="72" height="66" rx="10" fill="#344269"/>
                <rect x="11" y="7" width="72" height="66" rx="10" fill="#66769e" stroke="#c5d5ff" stroke-width="2"/>
                <rect x="18" y="14" width="58" height="52" rx="7" fill="#2d385d" stroke="#9bafd9" stroke-width="2"/>
                <path d="M76 25v6m0 18v6" stroke="#d4dfff" stroke-width="6" stroke-linecap="round"/>
                <circle cx="46" cy="40" r="17" stroke="#ffcd69" stroke-width="4"/>
                <path d="M46 19v42M25 40h42" stroke="#ffcd69" stroke-width="4" stroke-linecap="round"/>
                <circle cx="46" cy="40" r="7" fill="#ffe5aa"/>
              </g>
            </svg>
          </div>
          <div class="step-copy">
            <h3><span>{{ index + 1 }}</span>{{ step.title }}</h3>
            <strong>{{ step.value }}</strong>
            <p>{{ step.body }}</p>
          </div>
        </li>
      </ol>
    </div>
    <div class="math">
      <div v-if="flow === 'Wager'" role="group" aria-label="Coinflip result" class="choices">
        <button type="button" :aria-pressed="!lost" @click="lost = false">Win</button>
        <button type="button" :aria-pressed="lost" @click="lost = true">Loss</button>
      </div>
      <div v-if="flow === 'Withdraw'" role="group" aria-label="Shares redeemed" class="choices">
        <button type="button" :aria-pressed="!final" @click="final = false">10%</button>
        <button type="button" :aria-pressed="final" @click="final = true">All shares</button>
      </div>
      <p v-if="flow === 'Wager'">
        <strong :class="lost ? 'loss' : 'profit'">{{ lost ? 'You lose 500 sats' : 'You win 490 sats' }}</strong>
        {{ lost ? 'The pool gains your stake.' : '500 × 1.98 = 990 sats back, including your stake.' }}
      </p>
      <p v-else-if="flow === 'Deposit'"><strong>50 sats stay in the pool</strong>Shares minted = 9,950 × existing supply ÷ 100,000.</p>
      <p v-else-if="flow === 'Partial fill'"><strong>20,001 shares returned</strong>19,999 sats of equity − 150 sats in fees = 19,849 sats.</p>
      <p v-else-if="final && flow === 'Withdraw'"><strong>Zero shares left</strong>All five controls burn. The five 330-sat reserves return to the operator.</p>
      <p v-else-if="flow === 'Withdraw'"><strong>75 sats stay in the pool</strong>10,000 sats of equity − 75 sats in fees = 9,925 sats.</p>
      <p v-else><strong>Same stake, same round</strong>Renewal extends the output’s lifetime. It cannot change a draw or settle a wager.</p>
      <a :href="currentCode.href" target="_blank" rel="noopener noreferrer">{{ currentCode.label }} ↗</a>
    </div>
    <details class="trace">
      <summary>Trace the transaction inputs and outputs</summary>
      <p>Each example starts with 100,000 sats of equity. The treasury and all four vaults hold 20,000 sats each during play. For deposits and standard withdrawals, the treasury holds all equity. Each contract also holds a 330-sat reserve.</p>
      <div v-for="tx in transactions" :key="tx.name" class="transaction">
        <h4>{{ tx.name }}</h4>
        <div class="sides">
          <div v-for="(coins, side) in { Inputs: tx.inputs, Outputs: tx.outputs }" :key="side">
            <b>{{ side }}</b>
            <div v-for="[name, amount] in coins" :key="name" class="coin">
              <span>{{ name }}</span><strong>{{ amount.toLocaleString('en-US') }} sats</strong>
            </div>
          </div>
        </div>
        <p>{{ tx.rule }}</p>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{ game: string; bank: string }>()
const flows = ['Wager', 'Deposit', 'Withdraw', 'Partial fill', 'Renew'] as const
const flow = ref<typeof flows[number]>('Wager')
const lost = ref(false)
const final = ref(false)
const currentCode = computed(() => ({
  Wager: { label: 'direct() → settleDraw()', href: props.game + '#L124-L204' },
  Deposit: { label: 'liquidity()', href: props.bank + '#L90-L114' },
  Withdraw: { label: 'liquidity()', href: props.bank + '#L114-L174' },
  'Partial fill': { label: 'carry() → liquidity()', href: props.bank + '#L79-L152' },
  Renew: { label: 'renew()', href: props.game + '#L206' },
}[flow.value]))

type Coin = [name: string, sats: number]
type ExampleTx = { name: string; inputs: Coin[]; outputs: Coin[]; rule: string }
const transactions = computed<ExampleTx[]>(() => {
  const a: Coin = ['Vault A', 20_330]
  const funded: Coin = ['Vault A · funded', 20_830]
  const bank: Coin = ['Treasury', 100_330]
  const reserves: Coin[] = Array.from('ABCD', id => ['Parked vault ' + id, 330])
  const order: Coin = ['Order + LP shares', 330]
  const active: Coin[] = [funded, ...Array.from('BCD', (id): Coin => ['Vault ' + id, 20_330])]
  switch (flow.value) {
    case 'Wager': return [
      { name: '1 · Admission', inputs: [a, ['Wallet', 500]], outputs: [funded],
        rule: 'Vaults B–D stay independent. Packet 35 marks A as funded. Packets 36 and 37 commit the ticket and round.' },
      { name: '2 · Settlement', inputs: [funded],
        outputs: lost.value ? [['Vault A · idle', 20_830]] : [['Vault A · idle', 19_840], ['Winner', 990]],
        rule: 'Packet 45 publishes the signature. Settlement clears the ticket and round, returns Control A and keeps the LP supply unchanged.' },
    ]
    case 'Deposit': return [{
      name: 'Fill deposit', inputs: [bank, ['Deposit order', 10_330]],
      outputs: [['Treasury', 110_330], ['Wallet + new shares', 330]],
      rule: 'The order includes 330 sats for the share output and enforces a minimum return. The treasury records the new share supply in packet 32.',
    }]
    case 'Partial fill': return [{
      name: 'Redeem while Vault A waits for the draw',
      inputs: [['Treasury', 20_330], order, ...active],
      outputs: [['Treasury', 481], ['Wallet + 20,001 shares', 20_179], ...active],
      rule: 'The treasury keeps 1 sat of equity, the 150-sat fee and its reserve. The wallet receives 19,849 sats plus its 330-sat carrier. The four replacement outputs keep their controls, balances and pending game records.',
    }]
    case 'Withdraw': return [{
      name: final.value ? 'Final redemption' : 'Partial redemption',
      inputs: final.value ? [bank, order, ...reserves] : [bank, order],
      outputs: final.value ? [['Reserve destination', 1_650], ['Wallet', 100_330]]
        : [['Treasury', 90_405], ['Wallet', 10_255]],
      rule: final.value ? 'The last LP gets all equity plus the order’s 330 sats. No vault continues.'
        : 'The wallet gets 9,925 sats plus the order’s 330 sats. The treasury keeps the fee.',
    }]
    default: return [{
      name: 'Renew a funded vault', inputs: [funded], outputs: [['Replacement A', 20_830]],
      rule: 'The output ID and expiry change. The script, control, accounting and packets 36 and 37 carry over intact.',
    }]
  }
})

const steps = computed(() => {
  switch (flow.value) {
    case 'Wager': return [
      { icon: 'wallet', title: 'Choose heads', value: '500 sats at 1.98×', body: 'Your wallet signs the pick, stake and payout address. Coinflip wins on 32 of 64 rolls. The example uses a 1% edge.' },
      { icon: 'vault', title: 'Lock the ticket', value: 'Wallet + Vault A', body: 'One offchain transaction spends an idle vault and your inputs, adds the stake and fixes a future drand round. Vaults B–D remain independent.' },
      { icon: 'draw', title: 'Settle the draw', value: lost.value ? 'Tails · 0 sats back' : 'Heads · 990 sats back', body: 'The contract verifies the evmnet proof and calculates the roll. Settlement pays any prize and returns the rest to the same vault.' },
    ]
    case 'Deposit': return [
      { icon: 'wallet', title: 'Fund an order', value: '10,000 sats', body: 'Set a minimum number of shares, a receiving address and a deadline. Your order locks funds until the fill or a refund.' },
      { icon: 'vault', title: 'Price the pool', value: '100,000 sats of equity', body: 'The keeper returns idle funds to the treasury. Once all four vaults are parked, the treasury and your order can be spent together.' },
      { icon: 'shares', title: 'Receive shares', value: '9,950 sats toward shares', body: 'A 0.5% deposit fee stays in the pool. Your shares cover all four vaults. Pool equity rises to 110,000 sats.' },
    ]
    case 'Partial fill': return [
      { icon: 'shares', title: 'Allow a partial fill', value: '40,000 shares requested', body: 'You sign for 40,000 of the 100,000 shares. You set a minimum of 39,699 sats for the full request.' },
      { icon: 'vault', title: 'Price all four vaults', value: '1 sat per share', body: 'The treasury has 20,000 sats and the vaults have 80,000. Vault A also holds a pending 500-sat stake, excluded from equity. The treasury keeps at least 1 sat.' },
      { icon: 'wallet', title: 'Redeem 19,999 shares', value: '19,849 sats after fees', body: 'The minimum scales to 39,699 × 19,999 ÷ 40,000, rounded up to 19,849 sats. The remaining shares return to your wallet. Vault A keeps its ticket and draw.' },
    ]
    case 'Withdraw': return [
      { icon: 'shares', title: 'Lock your shares', value: final.value ? '100% of all shares' : '10% of all shares', body: 'Choose a spendable lot. The order fixes how many shares to redeem, your minimum payout, destination and deadline.' },
      { icon: 'vault', title: 'Redeem together', value: '100,000 sats of equity', body: 'With all vaults parked, the treasury contract checks the price and the exact number of shares burned. The final redemption also spends the four parked vaults.' },
      { icon: 'wallet', title: final.value ? 'Close the pool' : 'Receive sats', value: final.value ? '100,000 sats' : '9,925 sats', body: final.value ? 'Redeeming the entire outstanding supply pays all remaining equity with no withdrawal fee.' : 'A partial redemption leaves the 0.75% fee in the pool. The treasury holds the remaining equity.' },
    ]
    default: return [
      { icon: 'vault', title: 'Watch expiry', value: 'A funded vault', body: 'Each virtual transaction output (VTXO) has a lifetime. The Executor watches for the renewal window, even while a wager is pending.' },
      { icon: 'draw', title: 'Check the state', value: 'One replacement', body: 'The renewal path checks the vault’s control asset, value, share supply and pending ticket. A keeper can help if the Executor falls behind.' },
      { icon: 'vault', title: 'Follow the output', value: 'Same contract', body: 'The replacement keeps the same rules. The pool page shows the current output and renewal status. A watch alone does not confirm renewal.' },
    ]
  }
})
</script>

<style scoped>
.walkthrough { background: var(--surface); border-radius: 18px; border: 1px solid #354060; overflow: hidden; }
.top, .math, .choices { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.top, .math { background: #1d243d; padding: 18px 24px; }
.top { justify-content: space-between; border-bottom: 1px solid var(--line); }
.choices { display: inline-flex; gap: 4px; background: #10152a; border-radius: 10px; padding: 4px; }
.choices button { min-height: 38px; padding: 6px 16px; background: none; border: 1px solid transparent; border-radius: 7px; color: var(--muted); font-weight: 600; cursor: pointer; }
.choices button:hover { color: white; }
.choices button[aria-pressed=true] { border-color: #ffce6d; background: #ffce6d; color: #281c07; }
.example { color: var(--muted); font-size: .88rem; }
.map { background: radial-gradient(ellipse at 50% 10%, #2f3c61a1, transparent 70%), #151a2e; }
.route { list-style: none; padding: 28px 0; display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); margin: 0; }
li { position: relative; text-align: center; padding-inline: clamp(14px, 2.3vw, 36px); }
.illustration { width: 96px; height: 88px; margin: auto; }
svg { width: 100%; filter: drop-shadow(0 6px 6px #0e112199); }
li + li::before, li + li::after { content: ''; position: absolute; top: 42px; right: calc(50% + 63px); }
li + li::before { width: calc(100% - 126px); border-top: 2px dashed #667ba4; }
li + li::after { height: 9px; width: 9px; transform: translateY(-4px) rotate(45deg); border: solid var(--brass); border-width: 2px 2px 0 0; }
h3 { display: flex; align-items: center; justify-content: center; gap: 8px; margin: 14px 0 8px; font-size: 1.15rem; }
h3 span { color: var(--brass); font-size: .8rem; border-radius: 50%; width: 22px; line-height: 22px; background: #4a3b2a; }
strong { font-weight: 600; color: var(--green-lit); }
p { color: #c1cbe1; font-size: .94rem; line-height: 1.48; margin: 7px auto 0; max-width: 38ch; }
.math { border-top: 1px solid #354060; }
.math p { margin: 0; max-width: none; flex: 1 1 290px; }
.math strong { color: var(--ink); margin-right: 6px; }
.math .loss { color: #ff9aa9; }
.math .profit { color: var(--green-lit); }
.math a { color: var(--brass); font: 600 .82rem/1.5 monospace; text-underline-offset: .27em; }
.math button { font-size: .87rem; }
.trace { padding: 0 clamp(14px, 2.5vw, 24px); background: #141a2f; border-top: 1px solid #354060; }
.trace summary { padding-block: 15px; color: var(--brass); cursor: pointer; font-weight: 600; }
.trace p { margin: 0; max-width: 90ch; }
.transaction { padding: 16px 0; }
.transaction + .transaction { border-top: 1px solid var(--line); }
.sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr)); gap: 10px 24px; padding: 10px 0; }
.sides > div { background: var(--surface); padding: 10px 14px; border-radius: 10px; }
.sides b { color: var(--muted); font-size: .82rem; }
.coin { display: flex; justify-content: space-between; gap: 8px; margin-top: 6px; font-size: .92rem; }
.coin strong { font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 740px) {
  .top, .math { padding: 14px; gap: 10px; }
  .top { justify-content: center; }
  .top .choices { display: grid; grid-template-columns: repeat(4,1fr); gap: 2px; width: 100%; }
  .top button { padding: 4px 2px; font-size: clamp(.78rem, 3.35vw, .93rem); min-width: 0; }
  .example { font-size: .8rem; }
  .route { grid-template-columns: 1fr; gap: 22px; padding: 20px 14px; }
  li { text-align: left; padding: 0; display: grid; grid-template-columns: clamp(46px, 13vw, 76px) auto; gap: 14px; }
  .illustration { width: 100%; height: auto; margin: 0; }
  li + li::before { top: auto; bottom: calc(100% + 8px); right: auto; left: clamp(23px,6.5vw,38px); height: 24px; width: 0; border-top: none; border-left: 2px dashed #667ba4; }
  li + li::after { top: -18px; left: calc(clamp(23px,6.5vw,38px) - 4px); transform: rotate(135deg); }
  h3 { margin: 0 0 3px; justify-content: start; font-size: 1.03rem; }
  h3 span { text-align: center; }
  p { max-width: none; font-size: .88rem; margin-top: 4px; }
  .math .choices { flex: 1 0 auto; }
  .math button { flex: 1; }
  .math a { padding-block: 4px; }
}
</style>
