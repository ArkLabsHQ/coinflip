<template>
  <main class="casino-content guide">
    <header class="casino-page-heading">
      <div>
        <h1>How it works</h1>
        <p>Follow the sats from your wallet to the vault and back.</p>
      </div>
      <nav aria-label="On this page">
        <a href="#entropy">Randomness</a>
        <a href="#contracts">Contracts</a>
        <a href="#verify">Verify a draw</a>
        <a href="#games">Game rules</a>
        <a href="#recovery">Recovery</a>
      </nav>
    </header>

    <p v-if="elastic && archivedPool" class="notice">Elastic is awaiting activation. Live wagers and transfers are unavailable here.</p>
    <p v-else-if="!elastic && !directOnly" class="notice">The examples show paired Direct on MutinyNet. For a table that queues wagers, see
      <a href="#queue">queued tickets</a>.</p>
    <p v-else-if="archivedPool" class="notice">This table is archived. The examples cover <a href="/">the active Direct pool</a>.</p>
    <section v-if="elastic" id="contracts">
      <h2>Elastic bank and four game vaults</h2>
      <p class="lead">Paired Direct divides equity between two vaults. Elastic keeps cash in a treasury and opens up to four game slots as needed. One LP token shares the gains and losses of all four.</p>
      <div class="columns">
        <div>
          <div class="vault-map" aria-label="Elastic pool structure">
            <strong>Treasury · one LP token</strong>
            <p>↓ Open a slot · Return idle equity ↑</p>
            <div class="vaults slots">
              <div v-for="slot in 'ABCD'" :key="slot"><b>Vault {{ slot }}</b><span>One wager at a time</span></div>
            </div>
          </div>
          <p>Each slot starts parked with a 330-sat reserve. Opening it moves 2,500 to 1,000,000 sats from the treasury, at most half the available cash per split. Only idle slots can return equity.</p>
          <p>A stake starts at 500 sats. Both the stake and the possible net win must fit the selected vault’s exposure limit, at most 20% of its equity.</p>
          <RouterLink class="go" to="/pool">Inspect the treasury and vaults →</RouterLink>
        </div>
        <div class="source">
          <h3>What happens if one game stalls?</h3>
          <p>Your wallet and one open vault commit the stake and future round in a single transaction. A delayed proof holds that vault. Other eligible vaults can keep taking wagers.</p>
          <p><strong>No penalty for a delay.</strong> After admission, nobody needs the player online. Settlement still requires the original proof and pays the agreed result. A timeout cannot cancel the wager or forfeit the stake.</p>
          <a :href="vault" target="_blank" rel="noopener noreferrer">beacon_elastic_game.ark ↗</a>
          <small>direct · settle · settleFast · renew</small>
          <a :href="repo + 'contracts/beacon_elastic_bank.ark'" target="_blank" rel="noopener noreferrer">beacon_elastic_bank.ark ↗</a>
          <small>scale · liquidity · renew</small>
          <a :href="liquidity" target="_blank" rel="noopener noreferrer">beacon_elastic_liquidity.ark ↗</a>
          <small>fill · refund · renew</small>
        </div>
      </div>
      <ol class="checks">
        <li><h3>Full-value pricing</h3><p>Deposits and normal withdrawals wait until all four slots are parked. Your price uses total equity divided by outstanding shares, with the pool’s usual fees.</p></li>
        <li><h3>Optional cash-only exit</h3><p>If a game stalls, you can explicitly accept a discounted withdrawal. You receive your share of treasury cash at payment, less the fee. You permanently give up any claim those shares had on funds still in game vaults.</p></li>
        <li><h3>Final redemption</h3><p>Cash-only exits must leave shares outstanding. The final normal withdrawal burns all five control assets and pays all remaining equity without a withdrawal fee. The five reserves return separately to the operator.</p></li>
      </ol>
    </section>
    <ContractWalkthrough v-else :source="vault" />

    <section id="entropy">
      <h2>Where the randomness comes from</h2>
      <p class="lead">The unpredictable input, or entropy, comes from a future round of drand’s public evmnet beacon. The player and casino agree on the ticket before the signature is available. Neither needs to reveal a secret afterward.</p>
      <ol class="checks">
        <li><h3>Commit first</h3><p>The <a :href="vault + (elastic ? '#L99-L112' : '#L147-L160')" target="_blank" rel="noopener noreferrer">Direct admission</a> locks the ticket and round number together. A delayed draw must still use that round. The ticket ID distinguishes wagers, even on the same pick.</p></li>
        <li><h3>Combine signatures</h3><p>Every three seconds, drand nodes sign a round with separate key shares. Once enough nodes contribute, <a href="https://docs.drand.love/docs/cryptography/" target="_blank" rel="noopener noreferrer">threshold BLS</a> combines their contributions into one signature for that round.</p></li>
        <li><h3>Verify and hash</h3><p>Relays deliver the proof. The contract checks it against the fixed evmnet public key on BN254, then hashes it with the ticket and slot. The browser independently reproduces the calculation.</p></li>
      </ol>
      <EntropyTrace :repo="repo" :settlement="vault + (elastic ? '#L148-L174' : '#L196-L222')" />
      <p class="assumption">Fairness depends on fewer than the threshold of drand participants colluding to sign early, the signature scheme remaining secure and the Arkade operator enforcing the admission clock. A valid signature alone cannot prove when someone first saw it.</p>
    </section>

    <section v-if="!elastic" id="contracts">
      <h2>Two vaults, one pool</h2>
      <p class="lead">One vault can take your wager while the other settles. Deposits and withdrawals change the share price across both, so they require both vaults to be idle.</p>
      <div class="columns">
        <div>
          <div class="vault-map" aria-label="Vault controls and LP shares">
            <div class="vaults">
              <div><b>Vault A</b><span>Control A · 1 unit</span></div>
              <div><b>Vault B</b><span>Control B · 1 unit</span></div>
            </div>
            <div class="join" aria-hidden="true"></div>
            <strong>Shared LP token</strong>
            <p>Equity per share = combined net equity ÷ outstanding shares</p>
          </div>
          <p>When a player loses, the pool gains the stake. When a player wins, the pool loses the payout minus the stake. Pending stakes and the two 330-sat reserves do not count as equity.</p>
          <RouterLink class="go" to="/pool">Inspect the pool and your shares →</RouterLink>
        </div>
        <div class="source">
          <h3>What the contracts enforce</h3>
          <p>A control asset is a unique token held by a vault. Each game must send it back to the same script and preserve the share supply. This repeating rule is a <strong>recursive covenant</strong>.</p>
          <p>Control A authorizes new LP shares. Control B identifies the second vault. Both contracts check the price, supply and fees together. The final redemption destroys both controls.</p>
          <a :href="vault" target="_blank" rel="noopener noreferrer">beacon_arcade_fast.ark ↗</a>
          <small>direct · settle · settleFast · liquidity · renew</small>
          <a :href="liquidity" target="_blank" rel="noopener noreferrer">beacon_paired_liquidity.ark ↗</a>
          <small>fill · refund · renew</small>
          <a :href="repo + 'packages/lib/src/pool-game-vault.ts#L798-L848'" target="_blank" rel="noopener noreferrer">Asset issuance and activation ↗</a>
        </div>
      </div>
    </section>

    <section id="verify">
      <h2>Verify a draw</h2>
      <p class="lead">A receipt lets anyone check how a ticket resolved and whether Arkade paid the right address. No wallet is required to verify a public receipt.</p>
      <ol class="checks">
        <li><h3>Find the ticket</h3><p>Under <RouterLink to="/">Recent plays</RouterLink>, open a receipt or search by wager transaction ID. Your wagers shows up to 12 completed plays saved by your wallet in this browser.</p></li>
        <li><h3>Reproduce the roll</h3><p>Open the beacon link for the signed round. Your browser checks the signature, hashes the proof with your ticket and slot, then applies the game’s winning rule.</p></li>
        <li><h3>Check the payment</h3><p>Choose <strong>Verify settlement</strong>. The browser checks the admission checkpoints and payout outputs against Arkade. Use <strong>Copy receipt link</strong> to share the evidence.</p></li>
      </ol>
      <div class="trust">
        <h3>What you still trust</h3>
        <p>CoinFlip can delay or refuse new wagers. The fast path uses the casino intake key, but public settlement can use the same proof without that key. The Arkade operator still has to run the contract checks honestly and cosign. Bitcoin alone cannot enforce the LP ledger or redeem shares unilaterally.</p>
        <p><template v-if="elastic">All four games depend on the same operator, indexer and drand. A shared outage can disrupt every game. Even a cash-only exit needs a usable treasury and operator.</template><template v-else>Both vaults depend on the operator, indexer and drand. A missing proof can delay settlement and block LP transfers.</template> MutinyNet uses test sats. Read the <a href="https://blog.ethereum.org/en/2026/12/06/bn254-security-warning" target="_blank" rel="noopener noreferrer">BN254 security warning ↗</a>.</p>
      </div>
    </section>

    <section id="games">
      <h2>Six games, 64 possible rolls</h2>
      <p class="lead">Each roll is equally likely. The gross payout includes your stake and rounds down to whole sats after the house edge. A higher payout reduces the maximum stake.</p>
      <ul class="games">
        <li v-for="key in menu" :key="key">
          <GameIcon :game="key" />
          <div><h3><RouterLink :to="{ path: '/', query: { game: key } }">{{ games[key].label }} →</RouterLink></h3>
            <p>{{ rules[key] }}</p></div>
        </li>
      </ul>
      <details>
        <summary>Session P&amp;L, streaks and autoplay</summary>
        <p>Session P&amp;L adds each settled payout minus its stake across all six games in this tab. A 500-sat wager that pays 990 adds 490 sats. A loss subtracts 500. Unsettled wagers, refunds, transfers and fees outside the wager stay out of these totals. Streaks count consecutive wins or losses.</p>
        <p>Practice and each live wallet have separate totals. Reset clears only the displayed session. Reloading keeps your stats when tab storage is available.</p>
        <p>Autoplay repeats one fixed stake and pick for up to 100 rounds. Profit, net loss and streak limits start at zero for each run. Each new round waits for a verified result. A 500-sat stake with a 750-sat loss limit stops after a first loss because another loss could exceed the limit.</p>
        <p>Stop autoplay, hide this tab or leave the game to stop future bets. A wager already submitted can still settle. Autoplay never restarts on reload.</p>
      </details>
      <details>
        <summary>Live, practice and challenges</summary>
        <p>Live wagers spend wallet sats. Practice uses a real evmnet round without moving funds. The browser verifies the signature, hashes it and uses the first byte modulo 64. Open the numbered proof link to inspect the round. Retry same draw checks the original round.</p>
        <p>While a funded wager settles, switch to Practice. Your live ticket stays above the game. Choose View result to see its verified outcome.</p>
        <p>Open <RouterLink to="/?game=coin">Coinflip</RouterLink> and choose Challenge a friend. The first person joining takes the opposite side. Both browsers verify the same future Quicknet round. Duels are practice only. Others can watch. Rooms last 15 minutes from creation or joining and disappear if the server restarts.</p>
      </details>
    </section>

    <section id="recovery">
      <h2>Waiting and recovery</h2>
      <details v-if="!directOnly && !elastic" id="queue" open>
        <summary>Why is my wager still queued?</summary>
        <p>On a queued table, the <a :href="repo + 'contracts/beacon_wager.ark'">wager contract</a> holds your funded ticket. The <a :href="repo + 'contracts/beacon_arcade.ark'">batch contract</a> accepts up to six together. The table starts with the oldest eligible ticket and fills the remaining capacity with compatible wagers.</p>
        <p>Unaccepted tickets become refundable after 45 seconds. Once accepted they must settle on the agreed draw. A delay of more than 12 seconds pauses new wagers there. Switching pools leaves existing tickets and shares in their original pool.</p>
      </details>
      <details>
        <summary>My wager is taking longer than expected</summary>
        <p>Direct can accept one wager per vault. The selected vault must cover the exposure. If two people compete for the same vault, you only pay if your admission succeeds. Once accepted, the original round stays fixed.</p>
        <p>Reopen Games in the original browser and wallet. The visible page checks funded tickets automatically. Select Resume pending wager to finish interrupted funding, help settle the draw or recover an unfilled order.</p>
      </details>
      <details>
        <summary>My deposit or withdrawal hasn’t filled</summary>
        <p><template v-if="elastic">The keeper returns available idle equity before filling an order. It cannot change a normal withdrawal to cash-only or pay less than your minimum.</template><template v-else>An LP order waits for two idle vaults and must meet your minimum return.</template> Share value can change before redemption. After the deadline, an unfilled order’s <a :href="liquidity + (elastic ? '#L40-L54' : '#L42-L54')">refund path</a> returns your original sats or share lot to the destination you specified.</p>
        <p>Your browser saves the verified vault rules so the wallet can check pending transfers against Arkade during a casino API outage.</p>
      </details>
      <details>
        <summary>Which outputs need renewal?</summary>
        <p>The Executor watches vault outputs and pending LP orders. Renewal needs an available Arkade operator. Your own wallet signs renewals of ordinary coins and share lots. To renew a lot, open the pool and choose Withdraw. Check the fee, change and shares before signing.</p>
        <p>Renewal never places a wager or sells your shares. Back up your recovery phrase.</p>
      </details>
      <details v-if="directOnly">
        <summary>Where are older pools?</summary>
        <p>Open the <a href="/lanes/primary/pool">Main archive</a>, <a href="/lanes/north/pool">North archive</a> or <a href="/lanes/direct/pool">original Direct archive</a> for vault details and receipts. Their keepers have stopped. Use the original wallet to check shares and redeem them while both the vault and share outputs remain spendable.</p>
      </details>
    </section>
  </main>
</template>

<script setup lang="ts">
import { archivedPool, directOnly, poolId } from '@/services/arcadeLane'
import ContractWalkthrough from '@/components/arcade/ContractWalkthrough.vue'
import EntropyTrace from '@/components/arcade/EntropyTrace.vue'
import GameIcon from '@/components/arcade/GameIcon.vue'
import { games, menu } from '@/components/arcade/games'

const repo = 'https://github.com/ArkLabsHQ/coinflip/blob/master/'
const elastic = poolId === 'elastic'
const vault = repo + (elastic ? 'contracts/beacon_elastic_game.ark' : 'contracts/beacon_arcade_fast.ark')
const liquidity = repo + (elastic ? 'contracts/beacon_elastic_liquidity.ark' : 'contracts/beacon_paired_liquidity.ark')
const rules = {
  slots: 'Three of a kind, first two matching or any pair wins on 4, 16 or 40 of the 64 combinations respectively.',
  coin: 'Choose heads or tails. Each side wins on half the rolls.',
  dice: 'Roll below your target. A pair of dice selects a row and column in an eight-by-eight grid, from 1 to 64.',
  wheel: 'Cover one, two or four adjacent pockets on an eight-pocket wheel.',
  rocket: 'Pick a multiplier before launch. The rocket must reach your target. There is no mid-flight cash-out.',
  lottery: 'Pick one ball or 4, 8, 16 or 32 consecutive numbers. Each winning ticket pays its own prize.',
}
</script>

<style scoped>
.guide { max-width: 1100px; }
.guide nav { display: flex; flex-wrap: wrap; gap: 8px 18px; font-size: .92rem; }
.assumption { margin-top: 15px; font-size: .93rem; }
a { color: var(--brass); text-underline-offset: .25em; font-weight: 600; }
a:hover { color: #ffe4a8; text-decoration: underline; }
.notice { padding-bottom: 14px; }
section[id] { padding-block: 36px; scroll-margin-top: 20px; }
section[id] + section { border-top: 1px solid var(--line); }
h2 { font-size: clamp(1.45rem, 3vw, 2rem); letter-spacing: -.025em; margin-bottom: 9px; }
h3 { font-size: 1.12rem; font-weight: 650; }
p { color: #bdc7df; line-height: 1.55; margin: 6px 0 0; }
strong, b { color: var(--ink); }
.lead { max-width: 75ch; font-size: 1.02rem; }
.columns, .games, .checks { display: grid; gap: 24px; margin: 22px 0 0; padding: 0; }
.columns { grid-template-columns: repeat(2, minmax(0,1fr)); gap: 40px; }
.source p, .columns p { font-size: .96rem; margin-top: 12px; }
.go, .source a, details > a { display: inline-block; margin-top: 14px; }
.source a { display: block; font: 600 .92rem/1.5 monospace; overflow-wrap: anywhere; }
.source small { display: block; margin-top: 2px; color: var(--muted); }
.vault-map { text-align: center; padding: 22px; background: #161c31; border-radius: 14px; border: 1px solid var(--line); }
.vaults { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.slots { margin-top: 12px; }
.vaults > div { background: #222c48; padding: 12px 4px; border-radius: 8px; border: 1px solid #43567a; }
.vaults span { display: block; color: #a4cdfd; margin-top: 4px; font-size: .89rem; }
.join { width: 52%; height: 18px; border: 2px solid #798fba; border-top: 0; margin: 0 auto 18px; border-radius: 0 0 10px 10px; }
.join::after { content: ''; display: block; width: 2px; height: 15px; background: #798fba; margin: auto; transform: translateY(16px); }
.vault-map strong { display: inline-block; background: #16373f; color: var(--green-lit); border: 1px solid #315e65; padding: 9px 24px; border-radius: 8px; }
.vault-map p { font-size: .87rem; }
.games, .checks { grid-template-columns: repeat(3,minmax(0,1fr)); list-style: none; margin-bottom: 22px; }
.checks { counter-reset: step; }
.checks li { border-top: 2px solid #47587d; padding-top: 15px; counter-increment: step; }
.checks h3::before { content: '0' counter(step); color: var(--green-lit); font-size: .88rem; margin-right: 10px; }
.games li { display: flex; align-items: flex-start; gap: 12px; }
.games .game-icon { width: 42px; flex-shrink: 0; }
.games p, .checks p, .trust p { font-size: .92rem; }
details { border-bottom: 1px solid var(--line); }
summary { padding: 18px 0; font-size: 1.06rem; color: #d3ddf8; cursor: pointer; font-weight: 600; }
summary::marker { color: var(--brass); }
details[open] { padding-bottom: 20px; }
details p { max-width: 78ch; margin-top: 0; }
details p + p { margin-top: 10px; }
.trust { border-left: 3px solid var(--brass); padding: 6px 0 6px 20px; margin-top: 24px; }
@media (max-width: 980px) {
  .guide header { flex-direction: column; align-items: flex-start; }
  .columns { gap: 22px; }
  .games { grid-template-columns: 1fr 1fr; }
}
@media (max-width: 740px) {
  .guide nav { font-size: .85rem; gap: 10px 14px; }
  .columns, .checks, .games { grid-template-columns: 1fr; gap: 16px; }
  section[id] { padding-block: 24px; }
  .guide .vault-map { padding: 15px 10px; }
  .checks li { border: 0; padding-top: 0; }
  .trust { padding-left: 14px; }
}
</style>
