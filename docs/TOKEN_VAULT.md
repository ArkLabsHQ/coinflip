# Beacon liquidity vault

The Beacon table at `/` takes wagers against a shared Bitcoin pool. Liquidity providers add Bitcoin and receive one Arkade share token at `/pool`. Each share represents a fraction of the combined equity. Other applications can use the abstract `TokenVault` contract and the TypeScript quotes in `@arkade-os/spellbook`. A concrete vault defines its own spends and constraints. See the [contract layout](../contracts/README.md#beacon).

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

Opening a game vault splits treasury cash into one parked game output. Closing an idle vault merges its equity back into the treasury. Neither changes total NAV or issues shares. A funded game can only renew or settle against its committed round before merging.

The [liquidity order](../contracts/beacon_elastic_liquidity.ark) fixes the destination, amount, minimum return, deadline and pricing method. The keeper collects idle equity first. Standard deposits and withdrawals require all game vaults parked. The [fill](../packages/lib/src/elastic-liquidity.ts) spends the treasury and the order atomically. A final withdrawal also consumes the four game control outputs.

A **cash-only withdrawal** uses the same partial burn formula with treasury cash in place of total NAV. With 100,000 sats of total equity, 80,000 sats in the treasury and a 0.75% fee, burning 10% of supply returns 7,940 sats. A standard burn at the same total equity would return 9,925 sats. The remaining LPs keep the claim on game funds. Cash-only pricing requires explicit approval and cannot retire the pool.

### Paired Direct transactions

The [earlier Direct pair](../contracts/beacon_arcade_fast.ark) has its own LP token and two control assets. CoinFlip has stopped routing games and deposits there. Use [Direct withdrawals](https://coinflip.mutinynet.arkade.sh/lanes/paired/pool) with the wallet that holds the shares. A holder can redeem and separately deposit into Elastic. The operator cannot move a holder’s position between pools.

A [withdrawal order](../contracts/beacon_paired_liquidity.ark) spends both idle vaults and the order in one transaction at their combined NAV. A partial withdrawal updates both control outputs and divides the remaining equity between them. Once all outside holders have redeemed, the operator can review **Final Direct withdrawal** in the [authenticated console](https://admin-coinflip.mutinynet.arkade.sh/lanes/paired/). Both vaults must be idle and the founder wallet must hold the full supply in one fresh output. The final burn returns all equity and the share carrier to the founder and the two 330-sat control reserves to the fixed destination. It opens no new pool.

### Orders and recovery

When the order’s deadline passes, a refund can return its original sats and any shares without spending a vault. A quote that no longer meets the signed minimum stays unfilled. Renewals preserve the order’s destination and deadline. Keep the saved request until the indexed fill or refund is known.

Both quote functions use integer arithmetic throughout. The transaction builders reject zero shares minted, zero sats redeemed and results below the wallet's approved minimum. A small operation can round to zero even with a nonzero NAV. The browser asks the wallet for a fresh plain coin large enough to fund a deposit plus 330 sats of change. For redemption it uses one eligible share coin, so a wallet spread across several lots can redeem each lot separately. When a share output carries enough excess cash, the browser splits that cash into an ordinary wallet coin and leaves the shares on a 330-sat carrier.

### A worked example

Start with 100,000 sats of idle NAV and 100,000,000,000 shares. The deposit fee is 150 bps and the withdrawal fee is 123 bps.

1. A 10,000-sat deposit pays a 150-sat fee. The net 9,850 sats price the mint at 9,850,000,000 new shares. Total NAV grows to 110,000 sats and total supply grows to 109,850,000,000 shares.
2. With no intervening games or capital changes, burning 4,925,000,000 shares has a 4,931-sat gross claim. The 61-sat withdrawal fee leaves a 4,870-sat payout. The vault continues with 105,130 sats of NAV and 104,925,000,000 shares.

The 330-sat share carrier is separate from the quoted payout. Any applicable Bitcoin or batch fees are separate from the percentage fees above.

## API and integration

The public HTTP API exposes `GET /api/beacon` for the treasury, `games` array and recent receipts. `GET /api/beacon/activity` reports combined equity and share supply, game profit or loss, transfers and fees. `GET /api/beacon/receipts/:orderTxid` finds a game by its funding transaction ID. These endpoints require no wallet secret. The browser sends the funded LP order directly to the connected Arkade operator.

The authenticated operator console calls `POST /lanes/elastic/api/admin/beacon/bootstrap` with the reviewed terms and the funding outpoint of a recent successful evmnet check. The `pairedDirect` field is part of the Elastic contract descriptor. The `elasticDirect` field selects the treasury and four games. Replace the sample `quicknetCheck` value with the indexed outpoint before using this request.

```json
{
  "name": "Elastic",
  "initialNavSats": "100000",
  "quicknetCheck": "TXID:VOUT",
  "beacon": {
    "depositFeeBps": 50,
    "withdrawalFeeBps": 75,
    "games": 2,
    "admissionProof": 1,
    "atomicLiquidity": 1,
    "directAdmission": 1,
    "pairedDirect": 1,
    "fastSettlement": 1,
    "elasticDirect": 1,
    "drand": "evmnet"
  }
}
```

In TypeScript, applications can price a reviewed transaction with the same math as the vault.

```ts
import { quoteVaultDeposit, quoteVaultWithdrawal } from '@arkade-os/spellbook/token-vault'

const deposit = quoteVaultDeposit(100_000n, 100_000_000_000n, 10_000n, 150)
const withdrawal = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, 4_925_000_000n, 123)
```

The deposit quote returns the fee, minted shares, next NAV and next supply. The withdrawal quote returns gross and net sats, the fee, next NAV and next supply. The [SDK builders](../packages/lib/src/pool-game-vault.ts) accept a minimum share mint or net sat payout alongside the amount. The [wallet flow](../src/services/beaconLiquidity.ts) verifies the live vault head, prepares and journals the exact transactions, then submits them through the wallet's operator connection.

## Capacity and recovery

- Each game vault supports up to 1,000,000 sats of NAV. Elastic deposits cap resulting combined NAV at 1,000,000 sats and share supply at 10¹² units. Opening issuance uses 1,000,000 units per sat. Ledger quantities use integer arithmetic.
- Each of the four Elastic vaults can hold one ticket of at least 500 sats. Its exposure limit depends on the equity allocated to that vault.
- The wallet saves the approved LP operation before broadcasting and keeps unavailable inputs reserved across refresh. Recovery can replay the saved finalization. If the head changed before the vault spend, the wallet follows the staging coin's indexed renewal history and verifies the owner, payout script, sats and shares against the original funding transaction before signing its refund.
- The native renewal paths preserve the vault continuation, pending orders and LP staging ownership. [Executor registration](../packages/lib/src/beacon-executor.ts) can watch the corresponding scripts and copy their state packets before expiry. The provided templates require zero-fee renewal intents. Operators should verify successful renewal on their actual fee configuration and monitor remaining lifetime. New spending stops when the input lifetime is too short.
- A batch commits to a future drand round. Settlement depends on the selected chain producing that round, its signature scheme remaining secure and the operator providing service. The [BN254 warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) applies to evmnet. Use only test funds. The single operator key enforces covenant code in the Arkade service. A party controlling that key and bypassing its VM lies outside that enforcement boundary. Bitcoin does not independently verify the Arkade share ledger, and an LP share has no unilateral Bitcoin redemption path.

## Wallet renewal

Check Executor coverage for the treasury, four game vaults and shared liquidity order. The wallet owner signs renewals of ordinary wallet coins and the share tokens they hold. A wallet must stay available for that step. Before playing or depositing, the website checks for a plain wallet coin with enough time left and enough value to return spendable change. If only aging coins cover the amount, **Review wallet renewal** shows the fee and return before signing. It does not submit a wager or deposit.

**Liquidity pool** lists the largest currently redeemable share lot and separately flags a lot that needs renewal. In **Withdraw**, use **Review share renewal** to move that lot into a fresh wallet output with the same share asset and quantity. A plain wallet coin may cover a batch fee if needed. The review shows the wallet sats and the integer share units to preserve. One displayed share equals 1,000,000 units. Review the redemption separately after wallet sync. A pending renewal can be resumed from the saved intent in the same browser.

## Vault state on restart

Use the same data directory and operator for a configured Arcade vault. Startup imports existing Arcade state while keeping the original database rows on disk. The descriptor, share asset and contract address stay fixed. Keep the browser wallet and its saved activity when resuming an interrupted liquidity operation.

## Validation

The [quote tests](../packages/e2e/src/token-vault.unit.test.ts) cover gain and rounding for remaining shareholders, fee bounds and retirement math. The [funded wallet test](../src/services/beaconLiquidity.live.spec.ts) uses the isolated Quicknet-compatible regtest operator. It checks deposit and withdrawal accounting, the approved minimum, interrupted native finalization, API-independent recovery, and a staged refund after a competing operation consumes the original head. The normal profile redeems the last three lots, verifies the full final payout and checks that no control head remains. Setting `BEACON_TEST_LP_RENEWAL=1` with `REGTEST_ENV` pointing to a short-lifetime Executor stack also tests regenerating an interrupted share refund after a real renewal.

```powershell
npm run build:deps
npm run test:live -- --run src/services/beaconLiquidity.live.spec.ts
```
