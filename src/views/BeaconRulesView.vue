<template>
  <main class="casino-content casino-docs">
    <header class="casino-page-heading">
      <div>
        <h1>How it works</h1>
        <p>Each live wager has a public draw, a fixed payout rule and an Arkade transaction.</p>
      </div>
    </header>

    <section class="casino-docs-section">
      <h2>From wager to result</h2>
      <ol>
        <li><strong>Choose a game and stake.</strong> Your wallet signs a ticket that fixes your selection, stake and payout destination.</li>
        <li v-if="directOnly"><strong>An available vault accepts your ticket.</strong> The table selects a vault before your wallet signs. A single Arkade transaction funds the wager and commits it to a future drand round.</li>
        <li v-else><strong>Your ticket joins the queue.</strong> The pool can accept up to six wagers together. When it accepts a batch, it locks in the tickets and a future round from the vault’s drand chain.</li>
        <li><strong>drand publishes its signed round.</strong> The compiled Arkade contract checks the signature and calculates the result and payout for each accepted wager.</li>
      </ol>
      <p>The table shows the gross payout including your stake. If you lose, the pool keeps your stake.</p>
      <p>Practice uses the next live evmnet round and spends no sats. Your browser checks the signature before showing a result. Open the numbered link beside the result to see the proof. If verification fails, Retry same draw checks the original round.</p>
      <p>While a funded wager settles, select Practice or another game to keep playing. The live ticket stays above the game. Select View result to see its verified outcome.</p>
    </section>

    <section class="casino-docs-section">
      <h2>Can I play a friend?</h2>
      <p>Open <RouterLink class="casino-link" to="/?game=coin">Coinflip</RouterLink>, choose <strong>Challenge a friend</strong> and share the invite. Your opponent takes the other side when they join. Both browsers verify the same future Quicknet round before showing the winner. Duels are practice only and use no sats.</p>
      <p>The first person to join gets the open seat. Anyone else with the link can watch. Rooms last 15 minutes from creation or joining and disappear if the server restarts.</p>
    </section>

    <section v-if="directOnly" class="casino-docs-section">
      <h2>Why is my wager waiting?</h2>
      <p>Direct has two vaults. Each accepts one wager at a time, so one can take a wager while the other settles. The selected vault must have enough equity to cover your payout. If wagers compete for the same vault, your wallet pays only if its transaction is accepted.</p>
      <p>If you lose your connection during submission, reopen Games with the same browser and wallet to check the original wager.</p>
    </section>

    <section v-else class="casino-docs-section">
      <h2>Why is my wager still queued?</h2>
      <p>The pool needs enough funds to pay every winner. This table starts with the oldest eligible ticket, then looks for a group that fits the payout limit. A large potential win can leave a ticket waiting while several smaller wagers go through.</p>
      <p>You can queue while a batch settles. An unaccepted ticket becomes refundable after 45 seconds. Once accepted, your ticket stays in its original draw. If settlement is more than 12 seconds late, that pool pauses new wagers until the batch clears.</p>
      <p>Each pool holds its balance and accepted tickets together. Skipping a draw would let someone discard a winning ticket. If another pool is open, select it above the games for a new wager. Your existing ticket and shares stay with the original pool.</p>
      <p>Return to Games in the original pool with the same browser and wallet. The page checks funded tickets automatically while it’s visible. Select <strong>Resume pending wager</strong> to finish interrupted funding, help settle the draw or recover an unfilled stake.</p>
    </section>

    <section class="casino-docs-section">
      <h2>What wins?</h2>
      <p>Each Arcade ticket draws one of 64 equally likely results. The same game options are available in Live and Practice. The table shows your chance of winning and the payout after the house edge and rounding down to whole sats. Larger potential payouts reduce the maximum stake.</p>
      <dl class="arcade-rules">
        <div><dt>Slots</dt><dd>Choose three of a kind, a match on the first two reels, or any pair including three of a kind. These options win on 4, 16 or 40 of the 64 possible combinations.</dd></div>
        <div><dt>Coinflip</dt><dd>Call heads or tails. Each side wins half the draws.</dd></div>
        <div><dt>Dice</dt><dd>Roll below your target. Read the dice as a row and column in an eight-by-eight grid. The first pair, 1 and 1, gives 1. The last, 8 and 8, gives 64.</dd></div>
        <div><dt>Wheel</dt><dd>Cover one, two or four adjacent pockets on the eight-pocket wheel. You win if the arrow stops on any pocket you covered.</dd></div>
        <div><dt>Rocket</dt><dd>Pick your multiplier before launch. The rocket must reach the target. There is no mid-flight cash-out.</dd></div>
        <div><dt>Lottery</dt><dd>Pick one ball or a group of 4, 8, 16 or 32 consecutive numbers. You win if the drawn ball is in your selection. Each winning ticket pays its own prize.</dd></div>
      </dl>
    </section>

    <section class="casino-docs-section">
      <h2>Verify a draw</h2>
      <p>Choose <strong>Your wagers</strong> under Recent plays to check the last 12 completed wagers saved by this wallet in this browser. The browser saves their IDs and checks the actual payments against Arkade when you open the list.</p>
      <p>Open a receipt below the table or find it by wager transaction ID. Your browser can verify the drand signature and reproduce the draw and quoted payout from the round, signature, wager ticket and batch slot.</p>
      <p>Follow the receipt’s beacon link for the original proof. Verify an evmnet signature with BLS on BN254 or a Quicknet signature with BLS12-381, using the corresponding drand group key. The round randomness is the SHA-256 hash of those signature bytes. Choose Verify settlement on a receipt to check admission checkpoints and payout outputs directly with Arkade. Anyone can do this without a wallet.</p>
    </section>

    <section class="casino-docs-section">
      <h2>Provide liquidity</h2>
      <p>A deposit earns pool shares at the pool’s current equity per share, after the deposit fee. Pool wins raise share value and player payouts reduce it. The pool retains deposit and withdrawal fees.</p>
      <p v-if="directOnly">One share token covers both vaults. The pool page combines their equity and game results. Deposits and withdrawals use that shared balance when both vaults are idle. An unfilled request can be refunded after its deadline.</p>
      <p>Your withdrawal redeems shares from one spendable lot. Share value can change before redemption. The pool shows a quote before sending a transaction so you can review the fees and estimated payout.</p>
      <p>Partial withdrawals pay the fixed withdrawal fee into the pool. Redeeming all outstanding shares closes the pool and pays out its remaining equity without a withdrawal fee.</p>
      <RouterLink class="casino-link" to="/pool">View the liquidity pool</RouterLink>
    </section>

    <section class="casino-docs-section">
      <h2>Renewal and recovery</h2>
      <p>If a wager does not finish, open the table in the same browser with the original wallet to resume the pending order. Accepted orders must settle against the chosen round. Keep the wallet’s recovery phrase backed up.</p>
      <p>Your own coins and share lots may need a new Arkade batch before they can fund a wager or withdrawal. Review the fee, the amount returning to your wallet and any share units, then sign. To renew a share lot, open the pool and choose Withdraw. Renewal never places a wager or sells your shares.</p>
      <p>After checking the vault, your browser saves its rules so the wallet can check pending transfers against Arkade if the casino API is down. The contract fixes the draw chain and the payout destination. A pending paired liquidity order can be refunded through Arkade after its deadline.</p>
      <p v-if="directOnly">The <a class="casino-link" href="/lanes/primary/pool">Main archive</a>, <a class="casino-link" href="/lanes/north/pool">North archive</a> and <a class="casino-link" href="/lanes/direct/pool">original Direct archive</a> preserve vault details and receipts. CoinFlip has stopped its keepers for those vaults. Connect the original wallet to check your shares and redeem them while the vault and share outputs remain spendable.</p>
      <p>The Arkade operator’s key is used for both contract emulation and Arkade cosigning. Correct enforcement depends on that signer running the contract checks. The Arkade operator and executor must remain available for offchain recovery and timely renewal of virtual outputs. Settlement also depends on the vault’s drand chain publishing the chosen round.</p>
    </section>
  </main>
</template>

<script setup lang="ts">
import { directOnly } from '@/services/arcadeLane'
</script>
