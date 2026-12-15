# Beacon Arcade

The Arcade offers six games. Each ticket fixes the game, selection, stake and payout destination before acceptance.

On MutinyNet, Elastic funds and admits each wager in a single Arkade transaction. Up to four game vaults settle independently and share one LP token. Before signing, the table requests an eligible vault for the chosen game and stake, then the wallet checks that vault against Arkade. If two signed wagers target the same output, only the accepted transaction debits its wallet. Once admitted, the ticket settles against its committed evmnet round without another player signature. See the [Direct admission flow](BEACON.md#direct-wager-admission).

Once Arkade confirms a ticket’s admission, the browser can show the result before the payout arrives. On evmnet it verifies the signature for the exact round and derives the roll from the committed ticket and its position in the batch. A pending payout means the draw is verified and the wallet is still checking the payment. Only an indexed settlement can confirm a win. If proof retrieval fails, the browser waits for the receipt.

If a vault is still funded 12 seconds after the draw, that vault reports **Settlement delayed**. Other open vaults can still accept eligible wagers. When the index has already recorded a spend, the browser keeps checking for payout details. You can leave the game with the ticket saved. The Games page checks confirmed tickets while it is visible. You can play in Practice meanwhile. An admitted ticket keeps its original round through retries and renewal.

If the operator rejects the draw signature scheme, the table pauses new wagers as soon as it receives that report. The keeper keeps trying the same round. A temporary delay getting a verified proof from drand uses the usual 12-second threshold.

After reopening the game, use **Copy wager ID** on the saved wager to keep a reference for receipt lookup. Keep this browser’s wallet and site data until settlement. The ID alone cannot resume an interrupted funding transaction.

Before funding a ticket, the table checks the receiving vault’s exposure limit and remaining capacity. At 1% edge and 20% exposure, a 500-sat single-ball Lottery ticket pays 31,680 sats on a win. The receiving vault must cover 31,180 sats of net exposure, so it needs at least 155,900 sats of equity. The combined pool can have more than that while no individual vault can cover the wager. Choosing more winning outcomes lowers the potential payout and can make a stake fit. The table never changes the odds automatically.

## Wallet

Open the balance in the top right. **Available balance** excludes the estimated value of your pool shares.

**Receive** opens with a reusable Lightning address on MutinyNet. The wallet looks up the name it owns at `lnurl.mutinynet.arkade.sh` and requests a random username when it has none. The server receives the public payment destinations and the signed registration. The wallet derives its registration credentials from the same identity when you restore it. Anyone you share the address with can recognize it again.

**Copy address** copies the readable name. The QR code and **Open in wallet** use the LNURL. **Change method** offers direct Arkade and on-chain addresses and a combined payment request. Those options remain available if the address service cannot confirm Lightning payments. Use **Request a fixed amount** for a one-time invoice.

**Activity** shows wallet movements immediately and checks the Arkade index for game stakes, payouts, refunds, pool deposits and withdrawals. A matched deposit or withdrawal shows the net change. Expand it to see the funding and return transactions. An entry that cannot be matched keeps its wallet label. Older entries load in groups of 24. A game can have a verified result while the underlying Arkade transaction still awaits settlement.

**Pools** shows positions held by this wallet. The estimated profit or loss is the withdrawal value after fees minus the original cost of those shares. It excludes previously redeemed shares. When the wallet cannot verify the cost or current value, it leaves the estimate blank. If you hold older Direct shares, connect that wallet at [Direct withdrawals](https://coinflip.mutinynet.arkade.sh/lanes/paired/pool). Those shares cannot be converted into Elastic shares.

Use the settings button next to the balance for backup, resync and diagnostics.

## Playing during a live draw

Once funding is confirmed and the order is saved, **Copy wager ID** is available while the game is still running. A locally verified draw can show the expected payout as pending. The game reports a win only after verifying the indexed settlement.

Elastic routes wagers to open vaults that can cover the selected payout. A submitted ticket stays with its original vault. If no vault qualifies, wait for a settlement, adjust the stake or switch to Practice.

If the evmnet relays miss the first proof request, the browser retries the same round once after 900 ms. Receipt checks keep running throughout. A verified settlement cancels any outstanding proof request.

When the index confirms your wager entered a draw, the saved wager shows its game, stake and round. A pending Coinflip also shows which side you picked. You can play in Practice while the wallet checks for settlement. Keep the saved wager in this browser. Resuming the same order will check for its result without charging another stake.

Use **Find a receipt by transaction ID** to check an order without opening a wallet. A pending order with a round has been admitted according to the pool. A pending order without those details might still be waiting for admission or for the index to catch up. Neither status tells you whether you won.

### Practice with live draws

All six games can start before the pool responds. On each tap the browser fixes the selection and payout quote and shows the next drand evmnet round according to its clock. A worker waits for that exact round, verifies its BLS signature against the pinned evmnet key, and computes SHA-256 of the signature. The first byte modulo 64 selects the zero-based roll. Each possible roll has four corresponding byte values. Anyone playing the same round sees the same underlying roll. The numbered link beside a result opens that round's proof.

If verification fails, **Retry same draw** checks the original round. Dismiss the draw or change games to cancel it. A missing proof never produces an outcome. Practice uses no wallet, creates no funded receipt and contributes nothing to pool earnings or losses. Funded games apply the ticket and slot derivation below.

Once you place a live wager, the timer shows elapsed time from your tap. The table shows the draw number when the indexed admission contains your ticket. You can select **Practice** or another game while you wait. A separate live ticket follows the original stake. **View live** returns to the wager and **View result** restores its game, selection and stake after verification. A practice round can finish independently. You can only have one active live wager per wallet in each pool. After a reload, reconnect the same wallet in the original browser profile. The automatic check reads the Arkade index directly, even if the table API is offline. It cannot sign or submit a transaction. Choose **Resume pending wager** if funding was interrupted, or to help settle a batch or reclaim an expired unfilled order.

## Two-player Coinflip

Choose **Coinflip → Challenge a friend**, select Heads or Tails and create an invite. Opening the link shows the available seat. Only an explicit join takes it. The first guest takes the opposite side and locks the draw. Later visitors can watch. A rematch creates a separate invitation.

This is a practice game. It spends no sats, uses no vault and requires no wallet. The server coordinates seats and selects the first Quicknet round strictly after the join time plus three seconds. It keeps at most 2,048 rooms in memory for 15 minutes from creation or the first join. A restart clears the rooms. The player identifiers are public random values stored for a browser tab session. They do not authenticate a person. Anyone with the invitation can claim an open seat.

Both browsers fetch and verify the BLS proof for the locked round independently. An unavailable or invalid proof leaves the draw unresolved. Retry checks the same round. To reproduce the outcome, read `GET /api/duels/:id`, verify the signature against the indicated Quicknet round, then compute

```text
ticket = hexDecode(id || host || guest)
digest = SHA256(UTF8("coinflip/duel/v1") || proof || ticket || uint8(side))
winner = digest[0] % 2
```

Each identifier encodes 16 bytes. The last byte of the input is the host side. Heads is 0 and Tails is 1. The proof verifies the draw for the supplied room details. Both players still rely on the server to give them the same room and a future round. A funded match would need an enforceable joint stake commitment and a refund path for an unmatched offer.

## Games and payouts

Every ticket produces a roll from 0 to 63. The number of winning rolls determines the offered payout.

| Game | Selection | Winning outcomes | Win chance |
| --- | --- | --- | --- |
| Coinflip | Call heads or tails | 32 | 50% |
| Slots | Three of a kind, first two reels match, or any pair including three of a kind | 4, 16 or 40 | 6.25%, 25% or 62.5% |
| Wheel | Cover one, two or four adjacent pockets | 8, 16 or 32 | 12.5%, 25% or 50% |
| Dice | Roll below your target | Depends on target | Shown before play |
| Lottery | Pick one ball or 4, 8, 16 or 32 consecutive numbers | 1, 4, 8, 16 or 32 | 1.5625%, 6.25%, 12.5%, 25% or 50% |
| Rocket | Reach your chosen multiplier | Depends on multiplier | Shown before play |

Slots, Wheel and Lottery offer these choices in Live and Practice. The original three-of-a-kind, single-pocket and single-ball odds stay the same. Groups can wrap from pocket 8 back to 1 or from ball 64 back to 1. Winning tickets pay their own prize. Rocket has no mid-flight cash-out.

For each winning ticket, the gross payment includes the stake. At a 1% edge, 1,000 sats returns 1,980 sats for a winning Coinflip or 15,840 sats for three matching Slots reels. A lost ticket pays zero. Integer rounding can reduce the effective return for small stakes.

A wager uses one fresh, asset-free Arkade output when it can cover the stake. If the wallet balance is split, funding starts with the largest eligible output. Elastic uses up to four inputs. Funding must match the stake exactly or leave at least 330 sats of change for the wallet. **Max** checks the wallet balance and the vault limit. After a submission with an unknown outcome, **Resume pending wager** checks the original transaction through Arkade without sending it again.

```text
digest = SHA256(UTF8("coinflip/evmnet/v1") || proof || ticket || uint8(slot))
roll = digest[0] % 64
gross = floor(stake * 64 * (10000 - edgeBps) / (10000 * winningRolls))
exposure = max(stake, gross - stake)
nextNAV = previousNAV + sum(stakes) - sum(winnerPayments)
```

The signer sums exposure across all selected tickets before accepting a batch. Exposure must fit `floor(previousNAV * maxStakeBps / 10000)`. The sum of stakes plus previous NAV must also fit the 1,000,000-sat vault ceiling. For a 600,000-sat vault with a 20% aggregate exposure limit and 1% edge, a 500-sat single-ball Lottery ticket uses 31,180 sats of that budget. Elastic needs one eligible vault to accept the full wager.

## Which orders enter the next batch?

The following selection rules apply to mixed-batch contracts on regtest and earlier deployments. Each Elastic game vault admits one ticket at a time.

The keeper sorts funded orders by creation time and then transaction ID. It skips orders that are too close to their refund deadline or renewal window. Spellbook's `selectWagerBatch` keeps the oldest order that fits both limits. If a simple pass fills all six slots, the keeper uses that result. Otherwise it searches the first 16 individually eligible orders for the largest feasible group containing the oldest. Ties favor earlier orders. The keeper fills any remaining slots from the rest of the queue and keeps the simple pass whenever it admits at least as many orders.

The keeper sorts the complete list of spendable output metadata, then fetches the source transactions for just the first six orders. If all six fit in order, those six are final for this scan. Otherwise the keeper reads additional groups of up to 32 transactions. If filling the slots required skipping an earlier eligible order, the keeper keeps reading because a later ticket could allow that earlier order to fit. The selected tickets always retain their relative order. A selected ticket that becomes too old during a slow scan triggers a fresh eligibility check against a complete snapshot before admission. During settlement, refund scans stop at the first page with a refundable order. Calling `discoverBeaconOrders` directly still returns the complete queue.

For example, consider a 1,000-sat flip followed by a 1,900-sat lottery slip and five more 1,000-sat flips. At the terms above, taking the first two would use 119,484 of 120,000 sats of exposure and leave 516 sats. The [funded selection test](../packages/e2e/src/beacon-selection.test.ts) admits all six flips instead, verifies their receipts in queue order and settles the lottery in the following round.

This policy applies before the draw round is chosen. It leaves all unselected orders intact. A different keeper can choose another qualifying group. The contract still enforces the original caps and ordered ticket bytes. Once a batch is funded, its tickets and slots cannot be rearranged.

## Contract and receipts

The Arcade descriptor sets `beacon.games` to `2`, the game rules version. In Elastic, a single genesis creates five control assets and one LP token. Use the receipt’s game vault descriptor to verify that wager and the treasury descriptor for liquidity operations. Keep verified descriptors with the wallet backup to recover pending orders and past receipts.

The 58-byte order packet retains its layout. Byte 36 is the game code in Arcade. Bytes 0–31 are the payout witness program, bytes 32–35 are the little-endian stake, bytes 37–41 are the little-endian Unix refund deadline and bytes 42–57 distinguish the ticket. Admission copies the exact ordered tickets into packet 36 and writes the little-endian round to packet 37. Settlement publishes the 64-byte evmnet proof (48 bytes for Quicknet) in packet 45. See [Beacon transactions and trust assumptions](BEACON.md).

Arcade receipts include the committed code and six-bit roll. The SDK's `verifyFlipReceipt` checks the selected chain’s signature, ticket code, roll, stake and computed payment. `recoverBeaconReceipt` also follows the admission checkpoints and renewal lineage and checks the actual indexed settlement outputs. A client can quote a ticket with `quoteBeaconBet(stakeSats, code, edgeBps)` and derive the largest single stake with `maxBeaconStake(navSats, maxStakeBps, code, edgeBps)`.

The [variant mapping](BEACON.md#arcade-variants) lets current clients display the selection encoded in the signed ticket. Earlier clients may label those threshold wagers as Dice. They still verify the same payout and settlement.

`beaconStakeCapacity(navSats, maxStakeBps, code, edgeBps, stakeSats)` uses `fixedOddsEquityRange` and `minFixedOddsWins` from `@arkade-os/spellbook/odds` to explain those limits. Its equity range applies to a single ticket. Batch admission still checks the combined exposure and vault balance.

The keeper and receipt reader use Spellbook’s `createEvmnetVerifier()` or `createQuicknetVerifier()`. A consumer remembers up to 32 successful proofs per chain in memory. An exact match on the round and signature saves another pairing calculation. Each receipt still needs its own ticket, randomness, result and payout checks. Indexed replay also checks the settlement transaction and renewal chain. Reloading starts with an empty cache.

The optional fourth argument to `recoverBeaconReceipt(client, descriptor, orderTxid, report)` receives `{ phase, round }` for indexed milestones. The `admitted` phase follows the ticket check against the funded batch. The `verifying` phase starts when the index shows a settlement. Callbacks can repeat across reads. Display an outcome only after the method returns a receipt. A return value of `undefined` means the result is still unknown. A return value of `'refunded'` means the stake was returned.

The same Arkade operator key authorizes contract execution and cosigns native spends. Correct enforcement depends on that signer running the contract checks. The Executor watches the particular derived vault, order and member scripts so its publisher can renew pending obligations without changing their terms.

## Verify draws without a wallet

**Recent plays** checks up to 30 public receipts in a background worker. Practice games, wallet actions and verified results from your own wagers remain available while those checks run. Each public row must match the current table edge, round signature, randomness, ticket, game code, stake, roll and quoted payout. A changed receipt must pass the checks again even if its order ID stays the same. If verification stalls, the page keeps unchecked results hidden and retries on refresh.

**Your wagers** lists settlements and refunds from this wallet, network and browser. On completion the browser records the transaction ID in a separate list of up to 12 distinct IDs. This starts with wagers completed on this version. No account or public history service is involved. Keep the transaction ID separately if you clear site data, use private browsing or need longer history.

Opening this view checks three entries at a time using the saved vault descriptors. For each ticket the client checks its payout script against the wallet, replays the admission and renewal history, then verifies the settlement outputs or refund. A failed check leaves the ID available to retry. Choose **Show older wagers** for the next page. Use **All plays → Find a receipt by transaction ID** to look up a different wager.

For applications checking several orders, `createBeaconReceiptReader(client, payoutScripts)` returns a function that accepts a descriptor and an order ID. The optional set of payout scripts contains hex-encoded output scripts. Calls on the same reader share concurrent requests through Spellbook’s `createTxidBatchReader`. Each response is matched by transaction ID. Later calls fetch fresh index data so pending orders and renewals can progress.

A browser worker or Node application can use the same verifier without loading the wallet SDK or vault contracts. The `arkade-coinflip/beacon-receipt` entry point uses the vault’s Spellbook verifier, ticket decoder and fixed-odds quotes for the Arcade v2 ticket layout and the `coinflip/evmnet/v1` draw domain. Receipts for earlier contracts omit `drand` and use `coinflip/quicknet/v1`. The two proof formats cannot be exchanged.

```ts
import { verifyTableReceipt, type FlipReceipt } from 'arkade-coinflip/beacon-receipt'

function checkedDraws(recent: FlipReceipt[], expectedEdgeBps: number) {
  return recent.filter(receipt => verifyTableReceipt(receipt, expectedEdgeBps))
}
```

Supply the edge from the vault descriptor you expect. A losing ticket has zero payout at every edge, so checking the arithmetic alone cannot detect an altered edge. The verifier checks the format of both transaction IDs. Proving that those transactions included the ticket, committed it before the draw and paid the right address requires indexed replay with `recoverBeaconReceipt`. In the Arcade, open a receipt and select **Verify settlement**. Guests can run this check without a wallet. **Copy receipt link** shares the wager ID and public result.

For an independent check, import `verifyIndexedBeaconReceipt` from `arkade-coinflip/beacon-vault` and pass a read-only Arkade client, the original vault descriptor and the receipt. The function checks the bootstrap, replays the ticket through any renewals and compares every receipt field with the indexed settlement. It returns timing evidence on success, `mismatch` for conflicting claims or `unavailable` for missing evidence. Indexer and verification errors can also throw. Only a matching evidence object confirms settlement.

## Pool performance

Open [Liquidity pool](https://coinflip.mutinynet.arkade.sh/pool) without a wallet to see the active pool's profit or loss, transfers and fees. Expand a row for the full transaction ID and the settlement or fee breakdown. The latest 60 changes are available in groups of six. Totals combine settled stakes and payouts across all four game vaults. Each deposit or withdrawal appears once.

### Your shares

When you connect your wallet, **Your position** shows your share of the pool, the current value of your holdings and estimated withdrawal proceeds. The estimate redeems one lot at a time in the order shown, updating equity and supply after each withdrawal. Fees left in the pool and whole-sat rounding can change the next lot’s value. The last outstanding share receives the remaining equity without a withdrawal fee. A lot that cannot pay a whole sat after fees prevents a full exit estimate.

A standard withdrawal waits for idle equity to return to the treasury. If a game stalls, **cash-only withdrawal** lets you redeem part of your position against available treasury cash. The redeemed shares permanently lose their claim on any equity still in game vaults. Wait for a standard withdrawal if you want the full pool value.

Select **Check my return** to compare estimated proceeds with the original deposits for the shares you still hold. The browser checks the vault history and looks up share outputs directly with the Arkade indexer. It can match a full deposit lot and the wallet’s subsequent split returning its extra sats to the same script. It checks the complete history even when the deposit is older than the 60 displayed events.

Transferred, renewed, partially redeemed or otherwise unrecognized lots may have no provable acquisition cost. If any cost is unknown, the app withholds total profit or loss. The estimate includes deposit and withdrawal fees, excludes unrelated wallet costs and omits shares you already sold or redeemed. A new pool output or a change of holdings clears the check.

### Checking public activity

Select **Check with Arkade** under **Pool performance** to check the displayed figures without connecting a wallet. A browser worker contacts Arkade directly. It reconstructs the treasury and four game scripts, checks the common activation and follows each control asset through spends and renewals. It compares combined equity, the one share supply, committed tickets, game profit or loss, transfers, fees and the latest 60 entries. A change to any control output invalidates the previous check.

The MutinyNet check uses the fixed operator at `https://mutinynet.arkade.sh` and the activation pinned in [the deployment configuration](../src/services/mutinynet.json). A match means the displayed report agrees with that index at the time checked. Draw proofs and individual settlements have their own checks. If any vault moves during the check, let the page refresh and try again.

While a draw is pending, anyone can see its ticket counts by game, stakes held, maximum gross payouts and maximum loss to the pool. The browser checks the committed batch against the public vault snapshot and uses the same limits as admission. For example, a 500-sat ticket paying up to 990 sats puts 490 sats of pool equity at risk. Admission reserves the larger of the stake and the possible net win, so that ticket uses 500 sats of the limit. A mismatch disables new play while saved wagers remain accessible.

The browser independently checks the selected chain’s signature for that round. A verified proof confirms the draw. Only an indexed settlement confirms payouts. If the keeper reports a failure for the current vault head and round, the pool shows the time of its latest failed attempt in UTC.

Game profit or loss is settled stakes minus payouts. A winning player can put the pool in the red. Stakes awaiting settlement are shown separately. To check the current equity, start with opening equity, add gross deposits, subtract what withdrawing LPs received, then add signed game profit or loss. Fees stay in the pool and are already reflected in those cash flows. Adding them again would overstate equity.

The share price is the pool equity divided by issued shares. The opening price uses the supply and equity in the verified activation transaction. The percentage compares both prices using the exact ratios before rounding. Pending stakes are excluded. Fees kept in the vault are already reflected in share value. Redemption quotes additionally deduct the withdrawal fee.

Shares can change hands. Each LP can see their current balance and estimated redemption value in their own wallet. Pool-wide profit cannot establish an individual holder's cost basis or personal return.

## Regtest validation

The [Elastic test](../packages/e2e/src/elastic-direct.test.ts) admits four simultaneous wagers, holds one game open while an LP redeems against treasury cash, then settles the game and burns all five controls on final redemption.

The [funded Arcade suite](../packages/e2e/src/beacon-arcade.test.ts) stages a mixed batch across independent wallets, including a split-funded ticket. It checks both SDK and signer rejection above the exposure limit, verifies receipts against a real Quicknet round and reconciles each winning output with the vault's new balance. It also checks that the keeper admits a fresh wager ahead of an expired lottery order and returns the full lottery stake to its original payout address. Follow [the local regtest guide](REGTEST_BEACON.md) to start the operator and configure the environment.

```sh
npm run build:server
npm run test -w arkade-coinflip-e2e -- --runTestsByPath src/beacon-arcade.test.ts
```

Set `BEACON_TEST_RENEWAL=1` on the short 7,168-second profile to exercise native renewal of a funded mixed-game batch before settlement.
