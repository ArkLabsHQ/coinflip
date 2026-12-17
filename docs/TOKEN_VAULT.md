# Beacon liquidity vault

The Beacon table at `/` takes wagers against a shared Bitcoin pool. Liquidity providers add Bitcoin and receive one Arkade share token at `/pool`. Each share represents a fraction of the combined equity. The [Spellbook vault module](https://github.com/arkade-os/ts-sdk/blob/07b40cbb944fb0130e6df13244560263f0085251/packages/spellbook/src/elastic-vault.ts) supplies the funded order codec, share quotes and split and merge planner. The [history module](https://github.com/arkade-os/ts-sdk/blob/07b40cbb944fb0130e6df13244560263f0085251/packages/spellbook/src/elastic-history.ts) groups shared transactions and checks combined equity. Applications supply their own slot contract and verify each spend. See the [contract layout](../contracts/README.md#beacon).

## What a share represents

Elastic has five singleton control assets. One stays with the treasury, which records the outstanding share supply. Four belong to individual game vaults. Net asset value (NAV) is the combined treasury and game equity, excluding each 330-sat control carrier and unsettled stakes. The wallet verifies the descriptor, opening issuance and activation before it builds a liquidity transaction.

The vault script commits to its control and share asset IDs, deposit and withdrawal fees, payout terms, exposure limit and recovery margin. A transfer of satoshis to the vault address by itself issues no shares. Use a subscription to increase equity and supply together. Wallet shares are transferable Arkade assets. A valid redemption consumes a wallet's share coin and burns the specified share units.

A pool win adds that player's stake to equity. A player win reduces equity by the payout in excess of the player's stake. At the standard 1% edge, a 1,000-sat coin flip pays 1,980 sats on a win. The vault gains 1,000 sats on a player loss and loses 980 sats on a player win. Its settlement verifies the committed drand round and payout. Games change the equity of their own vault and preserve share supply. The same share token absorbs gains and losses from all four games. Liquidity providers can lose capital even when the game has a positive expected house edge.

## Deposit and withdrawal fees

Fees are immutable whole basis points between 0 and 1,000 per operation. One basis point is 0.01%. Entry and exit fees stay in the vault and benefit the remaining shares. The Beacon vault has no operator performance fee.

| Action | Calculation | Effect on the vault |
|---|---|---|
| Deposit `D` sats | `fee = ceil(D * depositFeeBps / 10_000)` and `mint = floor((D - fee) * supply / NAV)` | Add all `D` sats to NAV and add `mint` to supply. |
| Burn `B` shares | `gross = floor(B * NAV / supply)`, `fee = ceil(gross * withdrawalFeeBps / 10_000)`, and `payout = gross - fee` | Subtract `payout` from NAV and burn `B` shares. The gross claim can exceed the net payout. |
| Burn the full outstanding supply | Pay the full idle NAV to the holder and return the holder's share carrier. | Retire the control assets and share series. Elastic returns five 330-sat control carriers to the fixed reserve destination. With no remaining shareholders, the withdrawal fee is waived. |

### Elastic transactions

Opening a game vault splits treasury cash into one parked game output. Closing an idle vault merges its equity back into the treasury. Neither changes total NAV or issues shares. A funded game can renew or move through a partial withdrawal. It must settle its original round before merging.

CoinFlip reads the controls spent by each transaction directly from its asset packet. It uses Spellbook to apply all participating control changes together. If the indexer has only reported the treasury side of a split, the pool cannot publish that incomplete snapshot as a change in LP value.

The [liquidity order](https://github.com/arkade-os/ts-sdk/blob/07b40cbb944fb0130e6df13244560263f0085251/packages/spellbook/lib/beacon_elastic_partial_liquidity.ark) fixes the destination, amount, minimum return, deadline and pricing method. Deposits, all-or-nothing orders and final redemption require parked games. A withdrawal with partial-fill consent (order kind `0x04`) can proceed with active games. The [builder](../packages/lib/src/elastic-liquidity.ts) spends treasury, LP order and the four current game heads together. Each game checks its own control, value, script, ticket and round on the corresponding output. Packet 47 holds four 62-byte records. A zero record identifies an idle game. The bank excludes every player stake and control carrier from the price.

For a request of `Q` units, use the whole request when its gross claim fits below treasury cash. Otherwise find the largest gross payment below cash. Start with `limit = floor((cash × supply − 1) / NAV)`, then `gross = floor(limit × NAV / supply)`. Burn only `ceil(gross × supply / NAV)` units so rounding never takes extra shares for the same payment. Calculate the withdrawal fee on the gross value of that burn. The LP gate requires `paid × Q ≥ signedMinimum × burned` and returns all unburned units plus the original carrier to the wallet. A changed head invalidates the proposed transaction. The keeper rereads and requotes before another attempt. The original refund path remains available after expiry.

For example, four open games hold 80,000 sats of equity, the treasury holds 20,000 sats and there are 100,000 shares. A request to redeem 40,000 shares at 1 sat per share burns 19,999 shares. The fee rounds up to 150 sats. The LP receives 19,849 sats and keeps the remaining 20,001 requested shares plus any excess shares on the input. All four games continue. The 151 sats left in the treasury include the retained fee.

**Settlement risk.** NAV uses booked equity. A published draw affects the price only once its payout settles. Gains and losses from still-open tickets accrue to the shares remaining after the withdrawal. A stalled game can be carried while its head is valid, readable and fresh. A missing head, a renewal window or a concurrent spend can delay the fill.

### Orders and recovery

When the order’s deadline passes, a refund can return its original sats and any shares without spending a vault. A quote that no longer meets the signed minimum stays unfilled. Renewals preserve the order’s destination and deadline. Keep the saved request until the indexed fill or refund is known.

Before signing a cash deposit, the wallet checks the whole funding transaction. CoinFlip keeps unrelated asset transfers in separate transactions. The refund covenant checks the refund transaction itself. It allows plain sats back to the signed destination and requires the original LP shares to go back with a withdrawal refund.

Both quote functions use integer arithmetic throughout. The transaction builders reject zero shares minted, zero sats redeemed and results below the wallet's approved minimum. A small operation can round to zero even with a nonzero NAV. The browser asks the wallet for a fresh plain coin large enough to fund a deposit plus a 330-sat share carrier. For redemption it uses one eligible share coin, so a wallet spread across several lots can redeem each lot separately. When a share output carries enough excess cash, the browser splits that cash into an ordinary wallet coin and leaves the shares on a 330-sat carrier.

### A worked example

Start with 100,000 sats of idle NAV and 100,000,000,000 shares. The deposit fee is 150 bps and the withdrawal fee is 123 bps.

1. A 10,000-sat deposit pays a 150-sat fee. The net 9,850 sats price the mint at 9,850,000,000 new shares. Total NAV grows to 110,000 sats and total supply grows to 109,850,000,000 shares.
2. With no intervening games or capital changes, burning 4,925,000,000 shares has a 4,931-sat gross claim. The 61-sat withdrawal fee leaves a 4,870-sat payout. The vault continues with 105,130 sats of NAV and 104,925,000,000 shares.

The 330-sat share carrier is separate from the quoted payout. Any applicable Bitcoin or batch fees are separate from the percentage fees above.

## API and integration

The public HTTP API exposes `GET /api/beacon` for the treasury, `games` array and recent receipts. `GET /api/beacon/activity` reports combined equity and share supply, game profit or loss, transfers and fees. `GET /api/beacon/receipts/:orderTxid` finds a game by its funding transaction ID. These endpoints require no wallet secret. The browser sends the funded LP order directly to the connected Arkade operator.

On a fresh MutinyNet volume, use **Create Elastic wallet** in the [admin console](https://admin-coinflip.mutinynet.arkade.sh/). The console submits `POST /api/admin/provision` with `{"confirm":"elastic"}`. Once the wallet is funded, run the [evmnet check](BEACON.md#mutinynet-compatibility-check) and review **Create Elastic pool**. The console sends the verified funding outpoint and reviewed terms to `POST /api/admin/beacon/bootstrap`. A 100,000-sat opening NAV requires another 1,980 sats for the five control outputs and founder share carrier. Check the [activation and share asset](../README.md#open-a-new-pool) before enabling public play.

In TypeScript, applications can price a reviewed transaction with the same math as the vault.

```ts
import { quoteVaultDeposit, quoteVaultWithdrawal } from '@arkade-os/spellbook/token-vault'

const deposit = quoteVaultDeposit(100_000n, 100_000_000_000n, 10_000n, 150)
const withdrawal = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, 4_925_000_000n, 123)
```

The deposit quote returns the fee, minted shares, next NAV and next supply. The withdrawal quote returns gross and net sats, the fee, next NAV and next supply. The [SDK builders](../packages/lib/src/elastic-liquidity.ts) accept a minimum share mint or net sat payout alongside the amount. The [wallet flow](../src/services/beaconLiquidity.ts) verifies the live vault head, prepares and journals the exact transactions, then submits them through the wallet's operator connection.

## Capacity and recovery

- Each game vault supports up to 1,000,000 sats of NAV. Elastic deposits cap resulting combined NAV at 1,000,000 sats and share supply at 10¹² units. Opening issuance uses 1,000,000 units per sat. Ledger quantities use integer arithmetic.
- Each of the four Elastic vaults can hold one ticket of at least 500 sats. Its exposure limit depends on the equity allocated to that vault.
- The wallet saves the approved LP operation before broadcasting and keeps unavailable inputs reserved across refresh. Recovery can replay the saved finalization. If the head changed before the vault spend, the wallet follows the staging coin's indexed renewal history and checks the owner, payout script, sats and shares against the original funding transaction before accepting a refund.
- The native renewal paths preserve the vault continuation, pending orders and LP order ownership. [Executor registration](../packages/lib/src/beacon-executor.ts) can watch the corresponding scripts and copy their state packets before expiry. The provided templates require zero-fee renewal intents. Operators should verify successful renewal on their actual fee configuration and monitor remaining lifetime. New spending stops when the input lifetime is too short.
- Each wager commits to a future drand round. Settlement depends on the selected chain producing that round, its signature scheme remaining secure and the operator providing service. The [BN254 warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) applies to evmnet. Use only test funds. The single operator key enforces covenant code in the Arkade service. A party controlling that key and bypassing its VM lies outside that enforcement boundary. Bitcoin does not independently verify the Arkade share ledger, and an LP share has no unilateral Bitcoin redemption path.

## Wallet renewal

Check Executor coverage for the treasury, four game vaults and shared liquidity order. The wallet owner signs renewals of ordinary wallet coins and the share tokens they hold. A wallet must stay available for that step. Before playing or depositing, the website checks for a plain wallet coin with enough time left and enough value to return spendable change. If only aging coins cover the amount, **Review wallet renewal** shows the fee and return before signing. It does not submit a wager or deposit.

**Liquidity pool** lists the largest currently redeemable share lot and separately flags a lot that needs renewal. In **Withdraw**, use **Review share renewal** to move that lot into a fresh wallet output with the same share asset and quantity. A plain wallet coin may cover a batch fee if needed. The review shows the wallet sats and the integer share units to preserve. One displayed share equals 1,000,000 units. Review the redemption separately after wallet sync. A pending renewal can be resumed from the saved intent in the same browser.

## Vault state on restart

Use the same data directory and operator for a configured Arcade vault. Restore the entire volume, including all four game journals and the treasury database, from the same backup. The descriptor, share asset and contract address stay fixed. Keep the browser wallet and its saved activity when resuming an interrupted liquidity operation.

## Validation

The [funded test](../packages/e2e/src/elastic-partial.test.ts) checks four simultaneous wagers, two withdrawals, an unresolved game, a new admission from a carried output, all five receipts and final redemption. The [model](../spec/tla/ElasticPartial.tla) checks the bounded accounting and progress assumptions.
