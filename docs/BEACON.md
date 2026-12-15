# Beacon table

CoinFlip uses the public [drand evmnet mainnet](https://docs.drand.love/developer/API-v2/drand-http-api/) for Elastic wagers. Bitcoin funds remain on MutinyNet. The group key, three-second period and genesis time (1727521075) match the [Arkade Heroes beacon](https://github.com/Kukks/Arkade-Heroes/tree/2085b0491125616b007b511ddabd83534e138f88/packages/beacon). The [BN254 advisory](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) advises treating this curve as insecure. Only use test funds.

The [Arcade](ARCADE.md) has six games, one [treasury](https://github.com/arkade-os/ts-sdk/blob/709dd7eedb65c903ffd59a8b9c5e970ab6f1933f/packages/spellbook/lib/beacon_elastic_bank.ark), four [game vaults](../contracts/beacon_elastic_game.ark) and one transferable LP token. Each wager spends one eligible game output together with the player’s inputs. No separate player order awaits admission.

The contract verifies the published evmnet signature for round 22,936,000 on each admission using the same verifier required at settlement. If the operator rejects that proof, the player’s inputs and the idle game output remain unspent. The fixed signature never determines a payout. The signed transaction commits to a future round. Only the proof for that round can settle the game.

A successful check covers the operator at the time of admission. A later change or outage can still delay settlement. The [compatibility check](#mutinynet-compatibility-check) tests the operator before funding the pool.

`GET /api/beacon` reports a vault as `busy` during a batch and `delayed` if it is still funded 12 seconds after the scheduled draw. Elastic returns the treasury at the top level and the independent games in `games`. Check each game’s own status. Each keeper continues to retry its own committed proof. Keep the existing vault, order journals and Executor watches during recovery. Confirm the original round and ticket against the indexed settlement before reporting a payout.

To check which CoinFlip build is serving a request, compare the `X-CoinFlip-Build` header from `GET /health` or `GET /live` with `node packages/server/scripts/build-fingerprint.cjs --print` after building the repository. The digest covers compiled server and library code, the operator dashboard and contract artifacts. It identifies the application build only.

## Pool safety checks

Run `npm run test:models` to check the [TLA+ models, failure cases and progress assumptions](../spec/tla/README.md). An expired LP order can be refunded independently of a game settlement. Losing verifier support after admission can still keep an already funded round locked.

### When a keeper loses an operator reply

The keeper uses SQLite to journal finalization. The browser saves the signed wager before contacting the relay. Keep the database and its write-ahead log together. An accepted transaction can temporarily leave its inputs spent and its successor missing. The keeper checks the journal at startup and every two seconds independently of new games. It can finish the original transaction with the saved operator signatures or signatures verified from the index. It never uses a recovery record to submit another wager. A matching indexed successor or confirmed competing spend resolves the pending record. A refusal before acceptance, including an unsupported proof, still needs its own recovery path.

When recovery slots fill with unanswered finalization requests, a separate observation pass can recognize indexed successors. No slot or spending permission is released on a timer.

The public pending query cannot distinguish an accepted spend from a finalized spend whose successor is still being indexed. Automatic finalization retries require the operator to report a checked version. A version string is a compatibility check and does not attest the running process. If the version is unknown or neither source has valid signatures, preserve the journal and check the operator's offchain transaction stage and failure status for the original ID. Never reset a vault to clear a missing output. See the [recovery model and funded checks](../spec/tla/README.md#keeper-finalization-after-a-lost-reply).

## Wager admission

[Elastic](https://coinflip.mutinynet.arkade.sh/) funds and admits one wager in one offchain transaction. It does not register for an Arkade settlement round to open a game.

The game browser sends the stake and game code to `POST /api/beacon/route` before signing. An eligible vault must be open, idle and have enough remaining lifetime and equity to cover that ticket. The server rotates its suggestions among eligible vaults. The wallet verifies the suggested vault against the pinned Elastic activation and Arkade before it signs. A hint spends and reserves nothing. Two requests can still race for a single output. Once signed, the exact vault and ticket remain fixed during submission and recovery.

Elastic sets `beacon.directAdmission = 1`. The wallet verifies the pool and signs its own inputs and all of their checkpoints. The relay at `POST /api/beacon/direct` takes the ticket, exact vault outpoint, player outpoints and signatures. It reads the indexed inputs, reconstructs the transaction, verifies each player signature, then signs the vault input and its checkpoint with the pool wallet’s intake key. It submits the transaction and all signed checkpoints together. The relay keeps its signatures server-side so a wallet cannot take them and submit a spend that still needs a player signature.

Input 0 spends the idle vault. The remaining one to four inputs spend fresh, asset-free outputs from the player's wallet. Output 0 carries the funded vault with the same control token, equity plus the stake and reserve, and the committed ticket and round. Wallet change, when needed, returns to the same player script. Packets 36 and 44 contain the same 58-byte ticket. Packet 37 records the round. The contract still checks the published evmnet compatibility proof, vault expiry, round timing, payout and exposure limits. The admission ID is also the wager ID used for lookup and wallet activity. The later settlement remains a separate transaction verified against the committed round.

Preparing or abandoning a signed wager leaves both the vault and the wallet outputs unspent. The relay only reserves a vault outpoint for submission after it has verified all required player signatures. A stale request fails if another spend advances that outpoint. Until the indexed settlement reopens the vault, it can hold one ticket at a time. A player cannot hold the vault open by withholding a signature. The intake service can delay or decline new wagers. Public settlement, renewal and liquidity fills do not depend on its key. Arkade availability and valid evmnet proofs still determine whether the keeper can finish an admitted draw.

The browser and keeper use Arkade indexer notifications to wake their index reads. A missed relay response is resolved by reading the original transaction and matching successor output. The browser does not submit a replacement while checking that receipt. Indexer events trigger verification and carry no authority on their own. Periodic reads cover delayed or missing notifications. See the [relay](../packages/lib/src/direct-relay.ts), [browser confirmation](../src/services/directAdmission.ts) and [funded Elastic regression test](../packages/e2e/src/elastic-direct.test.ts).

**Draw timing.** The wallet chooses the first evmnet round strictly more than three seconds away. The router can suggest a shorter window after the last three admissions each completed within 1.5 seconds and all three took place within five minutes. A slow or uncertain submission resets that history. If the wallet also completes routing and its own checks within one second, it can use the first round more than 2.25 seconds away. This saves one three-second period for some wagers. The relay still checks the 1.1-second cutoff before submission. The signed round never changes.

**Settlement.** Elastic sets `beacon.fastSettlement = 1`. The [keeper](../packages/lib/src/fast-settlement.ts) signs the settlement transaction and its checkpoint locally. Arkd can then sign and finalize both in one submission. The [contract](../contracts/beacon_elastic_game.ark) enforces the same proof, payouts and successor state for both paths. A missing intake signature before dispatch allows the ordinary public path. A lost response after dispatch requires checking the indexed spend.

**Browser reads.** Idle Elastic tables poll every 12 seconds. Active or recovering tables use six seconds, and a pending wager has its own event-driven watch. Display reads can share requests. A receipt watch reuses the verified inputs of the same unspent admission, reads the current output on every poll and rechecks the inputs on spend or renewal. An indexer rate limit preserves the original deadline and wager. Signing still requires current wallet and vault checks.

## Elastic

The public site serves games at `/` and liquidity at `/pool`. On an intentionally empty MutinyNet volume, set `REQUIRE_EXISTING_WALLET=0` and open the [authenticated admin console](https://admin-coinflip.mutinynet.arkade.sh/). Choose **Create Elastic wallet**. Fund the wallet with fresh MutinyNet test sats. In **Create Elastic pool**, run the [evmnet check](#mutinynet-compatibility-check), review the fixed terms and select **Fund pool**. After provisioning, set `REQUIRE_EXISTING_WALLET=1`. Restore missing data from the original backup if the pool was already funded. See the [setup guide](../README.md#open-a-new-pool).

The [activation](../packages/lib/src/pool-game-vault.ts) sets `beacon.elasticDirect = 1`. Output 0 holds the treasury, output 1 carries the initial LP shares and outputs 2–5 hold four parked game controls. Check the activation transaction against the admin receipt and Arkade before pinning its ID and LP asset as `activations.elastic` and `shareAssets.elastic` in [mutinynet.json](../src/services/mutinynet.json). Public funding requires a client build with the matching activation. Check the treasury and all four game outputs, including renewal watches, after restart. `GET /api/beacon` returns the bank at the top level and the four vaults in `games`.

The [bank](https://github.com/arkade-os/ts-sdk/blob/709dd7eedb65c903ffd59a8b9c5e970ab6f1933f/packages/spellbook/lib/beacon_elastic_bank.ark) holds the authoritative share supply and counts open slots, including idle ones with equity. Each split opens one parked slot with 2,500–1,000,000 sats, capped at half the bank’s cash. Only idle slots can merge, returning all their equity. The [automatic policy](../packages/server/src/beacon/elastic-control.ts) targets four open slots while active and two after ten quiet minutes, subject to available funds. A [game](../contracts/beacon_elastic_game.ark) admits one wager using its own output. A missing proof holds that slot. It never penalizes the player for disconnecting or permits a different draw. Other eligible slots can keep playing, though all depend on the same operator, indexer and beacon.

The authenticated console uses `POST /api/admin/beacon/scale` to request `open` or `close` for a game numbered 0–3. Manual targets persist across restarts. Closing waits for the current wager to settle and returns equity to the treasury. It preserves the game control for later reopening. Use **Resume automatic scaling** to restore `auto` mode.

One LP token covers the treasury and all four games. The [keeper](../packages/lib/src/beacon-vault.ts) collects available idle equity before filling an eligible [LP order](https://github.com/arkade-os/ts-sdk/blob/709dd7eedb65c903ffd59a8b9c5e970ab6f1933f/packages/spellbook/lib/beacon_elastic_liquidity.ark). Every order fixes its minimum, recipient and deadline.

- Deposits and standard withdrawals wait for all four slots to park. Deposits may bring treasury equity to at most 1,000,000 sats. The final normal withdrawal pays all remaining equity without a fee, burns all five controls and returns 1,650 reserve sats to the designated operator output.
- If an active slot stalls, the UI can offer an explicit **cash-only withdrawal**. Order kind `0x03` burns less than the total supply. It pays the redeemed fraction of treasury cash at fill, rounded down, less the withdrawal fee. Redeemed shares permanently lose their claim on any equity still outside the treasury. A standard order (`0x02`) cannot turn into a cash-only order. Both paths need a spendable treasury and operator cooperation.

## Atomic liquidity and wager admission

Elastic uses separate transactions for a wager and a treasury [liquidity fill](TOKEN_VAULT.md#elastic-transactions). A signed player request funds and admits one wager atomically. An LP fill changes cash, share supply and the LP’s output atomically. A funded LP order has a 120-second window for the keeper to merge idle equity and fill it. An expired unfilled order can return its original assets to the signed destination without spending any game vault.

## Checking a receipt during startup

The HTTP listener can answer `GET /live` before the Elastic wallet is ready. During startup `GET /health` and the public receipt endpoint can return HTTP 503. Keep the admission ID and retry `GET /api/beacon/receipts/:orderTxid` once the wallet is online. A connected browser with a saved descriptor can [replay the indexed receipt](#replaying-completed-receipts) when the Arkade index is reachable. A verified draw alone does not establish payment.

## Keeping a draw through a restart

During a planned shutdown the server stops accepting new work. Each keeper has up to five seconds to finish work already in progress, including a submitted settlement, its indexed result and pending receipt or rejection writes. Keepers do this in parallel. The server waits for HTTP shutdown and tracks operator requests through completion even if the browser disconnects.

A shutdown has a bounded grace period. Repeat signals do not restart that clock. If a wallet, connection or other task is still stuck, the process exits with code 1. Treat that exit as incomplete cleanup. Confirm outstanding transactions through the index and the saved journals before retrying them. For embedded use, `runtime.stop()` continues waiting for all wallet tasks. Never start a second writer on the same volume while they are pending.

If the process is killed or a reply arrives too late, the last result may be missing locally. Keep the data volume and run one writer per vault. On restart check the original output and its indexed history before treating a wager as paid or reopening admissions. A shutdown timeout says nothing about whether Arkade accepted a transaction.

Each keeper saves the rejected batch and advances the operator’s last rejection time in one SQLite statement. A failed write rolls back both changes. The running keeper retains the hold and retries. After a restart it uses the latest recorded refusal across all vaults when checking a compatibility transaction. An unreadable history delays new vault creation and manual reopening. It retries independently with a delay of one second, doubling to a maximum of one minute. A database lock in one vault no longer makes the other keepers wait for SQLite’s busy timeout.

When another keeper settles a batch, the browser checks the admission, intervening renewals and settlement against the index. Only after verifying every receipt can it disregard an older refusal for one of those exact funded outputs. Another transaction with the same draw number still needs its own verification.

The [Spellbook clock](https://github.com/arkade-os/ts-sdk/blob/709dd7eedb65c903ffd59a8b9c5e970ab6f1933f/packages/spellbook/src/drand-clock.ts) selects a future round and calculates the admission cutoff. The [verifier](https://github.com/arkade-os/ts-sdk/blob/709dd7eedb65c903ffd59a8b9c5e970ab6f1933f/packages/spellbook/src/drand.ts) checks the selected chain and exact round. Parsing a relay response alone cannot establish a result.

Before a keeper submits a settlement, it saves the verified public drand signature for that game vault in SQLite. The store holds one versioned record per game vault. On restart, the keeper reads the funded output from Arkade again. Spellbook checks the stored signature against that exact round and the pinned chain, verifies BLS and derives randomness again. A missing or damaged record sends the reader back to the relays. A slow or unavailable store does not prevent normal settlement. The record contains no wallet keys or proposed payout.

For a funded round, the protected operator console checks the copy on disk independently of the in-memory verifier. `GET /api/admin/beacon` returns the following `proofRecovery` values.

| Value | Meaning |
| --- | --- |
| `saved` | A fresh verification of the stored signature succeeded for the current round. |
| `missing` | The store has no record for this round. A draw might still be scheduled. |
| `invalid` | The saved record failed verification. The keeper can use a verified relay response. |
| `unavailable` | The copy could not be read. Check the pool's storage. |

The field disappears when the current snapshot has no funded batch. A saved proof cannot fix a rejected signature scheme. Check the operator's execution error and keep the original funded output and renewal watches intact. Only an indexed settlement can confirm payment.

The protected response also includes `settlementAttempts` after the keeper tries to settle the exact funded output. It records `txid`, `vout`, `round`, `count`, Unix seconds `firstAt` and `lastAt`, and the latest `outcome`. Each game vault retains one row across restarts. A new outpoint starts a new count, including after a renewal of the same round. The report excludes browser attempts and polls that never reached the draw. Public readers can see the last classified issue and time for this output, including during a restart. They never receive this record or raw operator messages.

When the operator reports an unsupported signature scheme, the keeper tries to rebuild the unsigned settlement from the same head and verified draw. `GET /api/beacon` can then include `rejectedSettlement.candidateTxid` and `rejectedSettlement.operatorEvidence`. The ID belongs to an attempted settlement. Continue using the order ID for receipts and the vault outpoint for renewal.

| Operator evidence | Meaning |
| --- | --- |
| `matched` | The transaction ID in the operator’s structured rejection matches the local candidate. |
| `mismatch` | The returned transaction ID differs. Check the outpoint, time and operator logs before drawing conclusions. |
| `unavailable` | The operator response lacks a usable transaction. A local reconstruction alone cannot identify the rejected transaction. |

| Latest outcome | What to check |
| --- | --- |
| `proof-unavailable` or `proof-failed` | Check the stored signature and the selected drand relays for this exact round. |
| `build-failed` | Check the funded state, ticket bytes and settlement construction. |
| `unsupported-proof` | The operator rejected the signature scheme during submission. Check the VM serving this request. |
| `submission-failed` | Check operator availability and whether a competing keeper has already spent this output. |
| `submitted` | Submission returned. Wait for indexed settlement and verify the receipt. |

### If the last LP withdraws after settlement

A keeper may restart after someone else has already settled the draw and the final LP has redeemed all shares. In that case there is no current vault output. Recovery traces every control output from activation to the last idle balance, checks the original draw and all payouts, then verifies that the final transaction burned all five controls and every remaining share. The indexed checkpoints, the LP’s signed destination, the full balance plus its share carrier and the separate reserve return must agree.

The keeper saves every ticket before it clears that exact rejection. The check can run during a pending renewal without changing the renewal journal. Missing transactions, a missing checkpoint or an ambiguous history leave the hold in place. No recovery path turns a redeemed vault back into available liquidity.

## Why a delayed draw holds its vault

An accepted ticket no longer has a separate order output. Admission combines the balance, control asset and accepted stakes in one funded output. Settlement needs the original signed round. Renewal preserves the same commitments. A depositor or another player cannot split out the remaining balance while the batch is pending. The 20% exposure limit caps game risk but leaves the whole output committed.

A game awaiting its proof does not consume any other game control. The other eligible Elastic vaults can keep taking wagers. Standard liquidity orders wait for all four games to park and can expire unfilled. An explicitly approved [cash-only exit](TOKEN_VAULT.md#elastic-transactions) can proceed against available treasury cash. The common operator, indexer and evmnet beacon can still affect all four games.

Wagers, LP transfers and wallet renewals reserve the exact coins they use. Tabs recheck every selected input together before saving a new signed request. If another tab claimed any input while the wallet was signing, nothing is submitted. A lost reply keeps the original coins reserved for recovery. Keep the browser data and resume the original request. When another tab finishes or replaces a request, the wallet rechecks the current journals. On returning to the site, the wallet can reuse an input after an expired, unsubmitted LP request has been cleared. A delayed cleanup for an older transaction cannot release a replacement's reservation. [The wallet input model](../spec/tla/README.md#reserve-wallet-inputs-across-tabs) explains the storage and progress assumptions.

Isolation applies to game outputs. All four games still use the same Arkade operator, indexer and drand beacon. An outage at a shared dependency can stop several games or prevent a treasury spend. A routing hint cannot unstick a funded wager or change the player’s committed odds.

Both the keeper and the independent browser check use Spellbook’s `txid-reader` for the indexed vault history. A cold replay fetches the asset genesis, activation and current head in one request alongside the vault output list. The wallet verifies the same genesis and activation together before placing a wager or changing liquidity. The reader’s `requireAll` method fetches the remaining history in windows of up to four groups of 24 distinct IDs. It matches results by ID, checks the canonical control output at each step and verifies the links to the previous vault through the checkpoints. Missing, duplicate or unrequested transactions prevent publication. Only a fully validated prefix can be reused. Checking the current head and its renewal policy still needs a fresh index read.

After a successful ticket or pool check the browser keeps one idle worker for up to 60 seconds. A new check of the same vault reads fresh operator settings and indexed outputs. Spellbook’s `pinVaultLineage` compares the IDs, amounts and incoming spends or renewal commitments of previously verified outputs. A matching prefix under the same vault script and policy can reuse decoded states. The verifier still checks every new transition and reconciles the requested report. A cancelled, timed-out or failed check discards its worker. Concurrent checks run independently.

A cold pool visit requests history and current state in parallel. On a return visit in the same tab, the browser can reuse one reconciled report after fresh state confirms the pool URL, control asset, vault output, equity and share supply. A changed output requires a fresh report. A temporary network error, HTTP 503 or lagging history can trigger up to two retries while the page is visible. Invalid totals stay hidden. Cached history never authorizes a transfer or establishes independent verification.

## Who can move what

The casino can decline new wagers or delay a split. The pool intake signature authorizes new games and allocations from the treasury. Anyone with the descriptor, an Arkade connection and an indexer can submit a valid public settlement or return idle equity to the treasury. The server cannot change the terms of a funded vault through the application. An LP owns transferable units and bears game losses.

**The underlying Arkade operator is trusted to run its VM honestly.** Each collaborative leaf uses the operator key tweaked by that function. The operator controls the signing key, clock and availability. Bitcoin does not independently enforce BLS verification, the share ledger or the vault’s payout rules. There is no unilateral Bitcoin exit distributing a shared vault among all LPs. Use test funds only.

The beacon depends on drand’s threshold assumptions and the unpredictability of a future signature. A relay cannot choose a different valid outcome by changing its JSON randomness. If the committed round never appears, the admitted batch stays outstanding. A timeout that let a party discard a known losing result would change the game.

## Transactions

| Transition | Inputs | Value outputs | Authorization |
| --- | --- | --- | --- |
| Activate | Issued control and share assets | Treasury, founder’s shares and four parked controls | Founder signs the issuance and activation |
| Open game | Treasury and parked control | Reduced treasury and idle game with allocated equity | Intake key approves the split |
| [Admit](#wager-admission) | Idle game control and one to four player inputs | Funded game with one stake, optional wallet change | Player and intake key sign the exact spend |
| Settle | One funded game | Same game with remaining equity, winner payment if due | Anyone with proof for the committed round, or the fast path with the intake signature |
| Close game | Treasury and idle game | Treasury with returned equity and parked game control | Anyone can submit a valid merge |
| [Fill LP order](TOKEN_VAULT.md#elastic-transactions) | Treasury and LP order, plus all parked controls for final withdrawal | Updated treasury and LP proceeds, or final payout and reserve return | Signed order fixes terms, including any cash-only discount |
| Refund | Expired unfilled LP order | Full original assets to the fixed recipient | Anyone after deadline |
| Renew | Registration proof for the expiring output | Same script, value, assets and state in a new batch | Executor or another keeper, within the renewal window |

Offchain transactions also carry a zero-value extension and anchor. The last LP can retire the pool once all games are parked. They receive the entire remaining equity and share carrier. The five 330-sat control reserves return to their fixed destination.

The constructor fixes the asset IDs, reserve destination, deposit and withdrawal fees, recovery margin, edge and maximum exposure per game vault. The default application sets a 100-basis-point edge and 2,000-basis-point exposure limit. Neither the casino nor an LP can switch a head to different rules. Changing terms means issuing a separate vault. Activation verification checks the original issuance, direct checkpoint spends and starting supply.

### When the player sees a result

The wallet submits a complete wager to the relay. The next steps are indexed admission, publication of the committed draw and indexed settlement. These can take different amounts of time. A late HTTP reply does not authorize another wager.

Arkade can publish the spent inputs before the new vault output. During that gap, the player's browser can check the signed admission, every checkpoint, the indexed spent inputs, the vault control asset and the exact ticket slot. The browser derives the expected signing keys and leaves from the local contracts. Missing evidence leaves the ticket pending. Once it verifies the committed evmnet draw, the browser can show the result while the payout is still pending. Only a verified indexed settlement completes the ticket.

The operator's transaction timestamps measure when processing started. To measure latency, time the wallet submit, first verifiable admission, draw reveal and complete receipt from the same click. `GET /api/beacon` can include `keeperTimings` for the four most recent successful keeper submissions since startup. Match by transaction ID. `submitMs` and `finalizeMs` time the two operator requests, `betweenMs` covers the intervening checks and journal write, and `totalMs` covers all three. These durations exclude discovery, index propagation and the browser. The client never uses them to verify a wager.

## Reproducing a draw

The order extension’s packet 44 has 58 bytes. The SDK places the payout witness program in bytes 0–31, stake in 32–35, selection in 36 and the scheduled Unix draw time in 37–41. Bytes 42–57 distinguish tickets. Integer fields are little-endian. The ID is committed before the draw and needs no reveal.

Admission records the one ticket in packets 36 and 44 and the four-byte round in 37. Packet 35 is the idle or funded flag. The operator’s clock must be inside the twelve seconds preceding the round and more than one second before its scheduled time. The ticket time must match that round exactly. A late submission still has to pass the operator’s time check. A funded wager cannot be cancelled.

The evmnet contract checks a 64-byte G1 signature using Keccak-256 and the pinned 128-byte G2 group key. Packet 45 on settlement publishes the same signature. The round randomness is SHA-256 of the signature. Each ticket gets its own draw. For coinflip, the result uses the low bit of the first digest byte.

```text
digest = SHA256(UTF8("coinflip/evmnet/v1") || signature || ticket || uint8(slot))
result = digest[0] & 1
payout = result == side ? floor(stake * 2 * (10000 - edgeBps) / 10000) : 0
nextVault = priorVault + sum(stakes) - sum(payouts)
```

Elastic uses slot zero. Other Arcade games use the low six bits of the same byte and the [payout table](ARCADE.md). The first hash byte yields an unbiased bit under the hash assumption. The gross payout includes the stake. At a 1% edge a 1,000-sat winner receives 1,980 sats. Rounding down can reduce the return on small wagers. The selected game vault must cover the greater of the stake and the potential net win under its exposure cap. Its balance excluding the reserve, plus the stake, cannot exceed 1,000,000 sats. Other open game vaults can process their own wagers concurrently.

### Arcade variants

The deployed covenant uses the same codes and thresholds for each vault.

| Code | Covenant win rule | Winning rolls |
| --- | --- | --- |
| 0, 1 | Roll parity matches heads or tails | 32 |
| 2 | Roll modulo 21 is zero | 4 |
| 8–15 | Roll modulo 8 equals code minus 8 | 8 |
| 65–127 | Roll is below code minus 64 | Code minus 64 |
| 128–191 | Roll equals code minus 128 | 1 |
| 193–255 | Roll is below code minus 192 | Code minus 192 |

The extra Slots, Wheel and Lottery selections use threshold code `64 + wins` and encode the game and starting number in the ticket ID. Tagged IDs start with bytes `43 46 31`. The next byte uses its high two bits for the game (1 Slots, 2 Wheel, 3 Lottery) and its low six bits for the zero-based start. Slots uses start 0. The remaining 12 bytes are random. All 58 ticket bytes are signed and go into the draw hash. A keeper cannot swap the presentation after funding.

Clients decode supported selections with `ticketVariant(code, ticketHex)` from `arkade-coinflip/beacon-market`. The raw roll stays in the receipt. For the display, `variantRoll` maps each roll to a unique result so that `roll < wins` still decides the payout. Slots puts the winning reel combinations first in the mapping. Wheel groups eight rolls per pocket and rotates them by the starting pocket. Lottery rotates the 64 ball numbers by the starting number. `variantCovers` checks whether a displayed pocket or ball belongs to the group.

Indexed verification still checks the exact ticket, admission and payment.

## SDK and verification

Applications can use the `@arkade-os/spellbook` subpaths below without importing the CoinFlip server or UI.

| Subpath | Purpose |
| --- | --- |
| `/evmnet-clock` | The pinned network, relay URLs, round schedule and indexed order timing without BLS dependencies |
| `/evmnet` | The same clock plus signature verification, proof retrieval and draw hashing |
| `/beacon-order` | Ticket and batch encoding |
| `/token-vault` | Integer deposit and redemption quotes |
| `/odds` | Integer payouts and maximum stakes for fixed odds |
| `/funding` | Bounded funding input selection with a minimum change amount |
| `/renewal` | Executor templates for a matching contract's renewal leaf |

CoinFlip supplies the game code mappings, draw domain, funding and exposure limits, transaction builders, indexed receipt lookup and operator registration. The program commits the funded ticket and round before settlement. In the example below, pass the game descriptor associated with the wager. The treasury descriptor describes liquidity operations.

```ts
import { arkade } from '@arkade-os/sdk'
import { recoverBeaconReceipt, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { createPoolGameVault, verifyPoolBootstrap } from 'arkade-coinflip/dist/pool-game-vault.js'

const client = await arkade.Arkade.connect({
  arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network,
})
try {
  const vault = createPoolGameVault(client, descriptor)
  await verifyPoolBootstrap(vault, descriptor, wallet.indexerProvider)
  const receipt = await recoverBeaconReceipt(client, descriptor, orderTxid)
  if (receipt && receipt !== 'refunded' && !verifyFlipReceipt(receipt)) throw Error('Invalid draw')
} finally {
  client.dispose()
}
```

The public API serves the treasury descriptor, its four games and recent results at `GET /api/beacon` and individual outcomes at `GET /api/beacon/receipts/:orderTxid`. A standalone receipt verifies the beacon and arithmetic. Use the indexed recovery function to connect those fields to the funded ticket, the actual slot and payout outputs. A missing result is pending. Recheck the same ID before submitting anything else.

### Checking a pending wager

Open `/#receipt/<order-txid>` or choose **Check draw proof** on a saved wager. The link opens a read-only lookup. Guests see admission and index times reported by the pool. Connected wallets replay the indexed transactions. The browser independently checks the exact round against the pinned evmnet key in a worker. A valid signature confirms the draw only. The scheduled time does not establish when the proof appeared. The panel rechecks a pending receipt when the pool head changes.

Use `recoverBeaconReceipt(client, descriptor, orderTxid, undefined, observe)` to read indexed evidence in the same pass as recovery. The observer retains the original admission across renewals. The public pending response exposes only the head transaction ID and available order and admission times alongside the admission. Missing timestamps stay unknown. Settlement requires a matching checked receipt.

### Using the same proof across retries

The keeper asks Spellbook's `readRound` for the committed round. On the first attempt it contacts the relays and verifies the signature. If the submission fails, the same process can retry with that proof even during a relay outage. Each retry reads the current funded output, checks the round and constructs the settlement again. After a restart the keeper rechecks the persisted proof before contacting relays. A valid signature cannot make an operator accept an unsupported scheme.

Once the keeper has verified a funded draw, the public table can include `drawProof` for the current vault output. A matching pending receipt can carry the same record in `timeline.drawProof`. The version 1 record contains only the chain hash, round and signature. It comes from the active verifier, so it can be absent while the keeper restarts. The browser passes the committed round separately to Spellbook. Its worker verifies the BLS signature locally and derives randomness without a relay request on a match. Missing or invalid records use the original evmnet relays. A valid draw never changes the receipt to settled.

The receipt and pool views in one tab can share a verification worker for the same round. Closing one view leaves the worker running for any other listeners. The tab keeps the randomness of up to 32 successful rounds in memory. Failed checks can retry, and a different round needs its own proof. Wallet, ticket and settlement checks remain independent. Practice still fixes a future evmnet round before showing a result.

### Measuring a live wager

The public pool page shows the current funded round and its scheduled UTC time. It shows the indexed admission time only on the original funded output. A renewal carries the same tickets forward, so its timestamp cannot date their admission. The keeper reports proof availability and operator rejection separately. A verified evmnet signature alone cannot establish that the vault paid anyone.

### Checking the ticket and vault with Arkade

The browser batches the pending order and current vault output with fresh index reads. It shares those rows only within one verification using Spellbook's `withTxidPrefetch`. The indexed order spend identifies the actual admission. If the vault renewed, the verifier follows that separate transaction and checks the replacement chain.

Open the receipt link and choose **Check wager with Arkade**. A browser worker checks the vault bootstrap and history, matches the admission transaction and its committed ticket, follows renewals, then compares the batch slot, stake, game selection and timestamps with the report. It also checks the unspent vault output, expiry and recovery policy. An indexer outage or a moving vault can leave the result unconfirmed. The independent evmnet check verifies the round signature. Neither check reports winnings before a verified settlement.

**Vault output and renewal** shows the current outpoint and UTC dates. The contract permits renewal starting `max(7200, recoveryMarginSeconds + 4800)` seconds before expiry. When Executor is configured, it gets the first ten minutes. The keeper can then try if the attempts endpoint reports no pending renewal for the output. If registration stalls, the attempt status stays pending or the endpoint is unavailable, the keeper takes priority ten minutes after that. The public schedule and the audit field `keeperPriorityAt` use the same cutoff, derived from the output expiry. Restarting the keeper cannot reset that deadline.

Before a new local claim, the keeper reads the vault again after the handoff check. The outpoint and time-based expiry must still match. If another keeper settled or renewed the vault, the old output is ineligible. A saved local renewal follows its original intent and signing journal through recovery. No handoff timeout clears that journal.

Renewal scans leave a five-second interval after each check finishes, including after a slow or failed check. The keeper can use that interval for settlement only when no renewal is active. The independent supervisor keeps checking renewal eligibility if a settlement request stalls.

When a new local renewal needs to look for an operator coin to cover fees, wallet and index discovery have a combined eight-second deadline. A timeout ends only the matching claim with no saved renewal intent. The supervisor checks ownership again before it reserves a coin. Late results cannot reserve funds. An unfinished read still consumes one of two discovery slots. If both remain stuck, settlement can still run when there is no active renewal, but a new local renewal needs at least one read to finish. A prepared renewal keeps its journal and reservations until reconciliation. See [renewal sponsor recovery](../spec/tla/RenewalSponsor.md).

Eligibility does not establish that a watch is active or that the output has been renewed. A renewal preserves the committed tickets, stakes and round. A block-based expiry is displayed as a height without estimating a date.

### Opening the table or a shared link

The document starts reading public state while the Arcade downloads. A direct pool visit also requests activity. A receipt link can request that one public order early for a guest with no saved wallet. Other routes skip these requests. Each response is available once, only for the matching URL and only if claimed within three seconds. Failed early reads can retry. A delayed or blocked startup script leaves the ordinary request path available.

The wallet always fetches fresh state and checks the vault through the indexer before funding. The history panel matches the vault output, equity and supply before showing activity. A receipt still goes through signature and ticket verification.

If an order lookup hangs, a guest can enter another transaction ID immediately. The old response cannot update the new order. A refresh of the same order keeps the last checked receipt visible during an outage and flags conflicting reports. A verified draw alone only establishes the game result. **Verify settlement** independently checks the indexed transaction. The server checks its receipt store again when an index read finishes, so an earlier pending response cannot hide a payout saved during the read.

The keeper, guest API and liquidity refund worker each reserve two connection attempts per vault. Calls within one role share the current connection attempt. An unanswered operator handshake still occupies one slot after the eight-second deadline, leaving a separate retry for that role. Two indefinitely stalled attempts can still exhaust that role. The other roles retain their own capacity. Neither deadlines nor guest retries authorize a spend. See the [failure models and assumptions](../spec/tla/README.md).

### Browser measurements

`npm run benchmark:mutinynet` selects a real order from the admission checkpoint or a recent receipt. It checks the deployed network and operator, verifies the bootstrap and follows the original ticket through the indexer. To repeat a measurement, set `COINFLIP_BENCH_ORDER` to the same order ID.

The command logs failed public GETs to stderr as `publicReadFailure` with the path, status, elapsed time and any valid Retry-After value. During inspection, a connection error or HTTP 502, 503 or 504 can trigger up to two retries within the same ten-second deadline. Browser measurements use the actual page requests. A failed navigation or CoinFlip Beacon API read disqualifies that sample even when the page recovers. Run `node --test scripts/test-public-read.mjs` to check the reporting and retry rules.

- `orderedAt`, `admittedAt` and `settledAt` are indexer timestamps in whole Unix seconds. They exclude time spent in the wallet before indexing. A completed sample requires a replayed settlement with a verified receipt.
- `drawAt` is the scheduled time. A proof retrieved from a relay during inspection establishes availability at inspection time only.
- `pendingSinceDrawSec` measures how long the scheduled time has passed at inspection. Missing or out-of-order observations leave the corresponding durations null. Repeated reads of one pending ticket are still a single sample.
- The browser reports receipt lookup, page load and pool display times separately in milliseconds. These can be measured while settlement is blocked. `initialScripts` lists same-origin scripts observed before receipt lookup, with encoded and decoded sizes and request times relative to navigation. `initialScriptBytes` sums their decoded sizes. The first state request starts at `beaconStartMs`. These measurements describe the guest browser and cannot establish when a draw was published or settled.

For a pending ticket with a verified draw, `receipt.proofReadyMs` and `pool.proofReadyMs` measure the interval from the click to the verified proof link appearing in that view. These include rendering and any relay wait. They remain null without a verified link. When both views verify the same round, `proofReads` counts matching relay GETs and proof workers during each step. The initial independent index and relay inspection uses fresh reads outside those counts. Zero requests on the first view can mean the worker verified a supplied record. A zero on the second view can reflect reuse within that tab. Check worker counts separately from requests.

For a pending ticket, `receipt.ticketCheckMs` measures the time from choosing **Check wager with Arkade** until the browser displays the result. The corresponding pool replay appears as `pool.indexCheckMs`. Each includes worker startup and index reads. Check `ticketCheck` and `indexCheck` for the result. A changed or unavailable result does not verify the report. These durations are separate from API reads, proof availability and settlement.

### Replaying completed receipts

Guests can open **View receipt** and select **Verify settlement**. A worker checks the vault bootstrap and replays the original ticket and payout from the Arkade indexer. The check needs the original vault descriptor and the receipt. It still works when the current snapshot is unavailable or the vault has moved on to another batch. A verified receipt shows the indexed order, admission and settlement times alongside the scheduled draw in UTC. Missing timestamps display as unavailable.

For a connected wallet, the table replays receipts automatically during lookup. The browser keeps the verified public descriptors it has used for that wallet and network. In **Recent plays**, open **Find a receipt by transaction ID** and enter the wager transaction ID. The table looks up the admission and uses the matching saved vault to verify the draw and indexed settlement. This works during a casino API outage while the Arkade indexer is reachable.

A pending wager keeps its original descriptor and can be resumed from the same browser profile. Keep the original application data and a copy of the descriptor for independent recovery. A fresh profile that has never seen the original vault needs its descriptor to recover a historical receipt.

On the Games page, a confirmed saved order triggers a read-only check when its wallet reconnects. The browser retries while the page is visible. It reuses the indexed admission transaction and control output to check the ticket, follows renewal history and verifies the settlement. A missing transaction, a changed journal or an inactive wallet leaves the saved entry intact. The browser takes the wager lock only for the final journal comparison and removal, so a slow lookup cannot block manual recovery. Unconfirmed stages still require an explicit resume.

Both construction and replay use `@arkade-os/spellbook/beacon-order`. After verifying the evmnet proof, CoinFlip derives each slot’s gross payout. `planBeaconSettlement` builds the vault continuation and the winning tickets’ outputs in order. `assertBeaconSettlement` compares these amounts and scripts against the indexed transaction, excluding the two trailing Arkade outputs. CoinFlip separately checks the admission inputs, checkpoints and ticket bytes.

The keeper shortens its next scan to wake at the scheduled draw. During the first three seconds after publication, it enables Spellbook's `retryNotFound` option. A relay returning HTTP 404 gets up to three more attempts for the same round within the original timeout. The first verified proof cancels the other reads. Signing failures still use the keeper's three-second backoff.

The public and admin state can include `settlementIssue` and `settlementIssueAt` for the current funded outpoint and round. The timestamp gives the latest classified failed attempt in Unix seconds. A new head, a successful attempt or an unclassified error clears it. The keeper reports `proof-unavailable` when Spellbook raises `EvmnetProofUnavailableError`. It reports `unsupported-proof` when a locally verified settlement receives an unsupported signature scheme rejection from the operator. Check the affected vault’s admission status before signing. Neither code establishes a wager outcome or identifies the operator's software version. Raw provider errors stay in server logs.

After admission, the browser checks the index independently of settlement assistance. It passes `expectedRound` to `executeBeaconStep` so this helper can only settle that draw. The helper exits if the keeper has already advanced the vault. On the ordinary path without renewals, receipt verification reads admission data and its indexed output together, then reads the settlement output alongside the settlement transaction and admission checkpoints. A missing proof leaves the ticket pending.

A guest checking a pending receipt keeps the verified draw in view during a brief gateway outage. For a visible receipt, the browser retries after 0.5, 1.5, 4 and 10 seconds, for up to four retries over 16 seconds when errors return promptly. Hiding the tab pauses recovery. Returning to the same open receipt starts one new read if a request was interrupted or the vault moved while the tab was hidden. Closing the receipt, changing the ticket, switching wallets or leaving the page cancels that recovery. Late replies cannot update a different ticket or pool. The draw alone cannot establish settlement or authorize another wager.

### MutinyNet compatibility check

Use **drand evmnet (BN254) compatibility** in the authenticated operator console for a new MutinyNet vault. Select **Run drand evmnet (BN254) check**, then **Send 1,000 sats for check**. The operator wallet needs 1,000 fresh, asset-free sats and spendable change. CoinFlip funds a separate test contract and submits the published evmnet proof for round 22,936,000. The test contract returns the full 1,000 sats to the operator wallet after successful verification.

If the browser closes or a response is lost, reopen the same console and select **Refresh check**. It reads the saved transaction and index without moving funds. A pending spend stays pending until the exact return output is indexed. If the check is funded and its output is available after a proof failure, select **Retry check** to use the original funding or **Refund check** to return the same amount to the operator wallet. A refund leaves the compatibility requirement in place.

Once verified, the console uses the check automatically when you select **Review terms** or **Verify and resume wagers**. A check must be funded within the last 15 minutes. If you already have a compatible indexed check, use **Use an existing check** to enter its funding outpoint. The server verifies the indexed funding, checkpoint, return transaction and signature packet using the current operator key. A refund or proof from another chain never qualifies.

The check stays outside the immutable game plan. The journal saves the original signed transaction and its send intent before calling the operator. If vault setup was interrupted, use the console to reconcile the saved transaction. An indexed issuance, saved finalization checkpoints or activation can continue without another check. If the original genesis must be resubmitted, the keeper requires a current check and validates it again after saving the intent and before sending. Preserve the journal and wallet reservations.

The server checks the active pool’s proof journals before accepting a new genesis or manually reopening an idle pool. A rejected settlement must first clear through verified settlement of that batch. A failed admission proof invalidates checks funded at or before that rejection. SQLite keeps the latest rejection time across restarts, including after the hold clears. Missing proof history blocks new activation and manual reopening.

A proof accepted now cannot establish future availability or settle an existing wager. On a paused checked vault, **Verify and resume wagers** checks the completed proof before lifting the hold.

### Checking restart readiness

After `npm run build:server`, run the read-only audit from the repository root.

```sh
npm run audit:mutinynet --silent
npm run audit:mutinynet --silent -- --check TXID:VOUT
```

The optional outpoint is the funding output of an existing compatibility check. Both commands use GET requests only. Neither can fund a vault, submit a proof, clear a hold or move a ticket.

The JSON report lists the indexed equity, pending exposure, settled game profit or loss, deposits, withdrawals, fees, expiry and default stake limits for Elastic. The audit reconstructs the vault script and checks the public snapshot and activity against the indexed output and transaction history. The keeper reports renewal registration. The audit checks its age, outpoint and phase. Registration alone cannot prove a future renewal will succeed.

Check the top-level treasury and all four entries in `games` against the indexed outputs, including parked controls. Confirm each renewal watch names its current outpoint and all five descriptors share the pinned activation and LP asset. Use **Check with Arkade** on the Pool page to verify the combined report. Stake limits apply to each game’s own equity. The restart audit is a supplemental read-only check.

The site, wallet, receipt worker and audit share `src/services/mutinynet.json`. Compare the independently indexed activation with its saved operator setup receipt before pinning Elastic. Verify the LP share asset against the same indexed issuance. The client blocks funding until the activation matches.

The audit checks proof history before and after the index reads. A changed server instance, incomplete history, observed proof rejection or a missing, invalid or stale compatibility check blocks readiness. A verified relay signature can coexist with a pending ticket. Only indexed final redemption establishes that all shares were redeemed and the pool closed.

Exit code 0 means the observed conditions passed at the time of the audit. Exit code 2 includes the outstanding blockers. A failed command without a report gives no readiness verdict. For the isolated regtest preview, set `REGTEST_ENV` and `COINFLIP_BEACON_PORT` and run `node scripts/audit-pools.mjs --regtest`. That mode skips the requirement for a separate compatibility check.

## Reconciling an interrupted submission

A successful admission, settlement or refund can reach the index before the operator's final HTTP reply reaches CoinFlip. The keeper starts an independent read after two seconds, then backs off to at most one check every 15 seconds per unresolved transaction. It sends nothing extra. It checks every input's outpoint, value, script, spending checkpoint and Ark transaction ID, then the first output and the indexed transaction itself. A settlement still passes draw, payout and order checks before any receipts are recorded.

If the first index lookup itself hangs, a second read can start at six seconds. At most two checks run for that transaction and ten across the keeper. A late reply cannot start new checks after resolution. The browser gives each saved wager connection, receipt lookup and vault check up to eight seconds. A timeout preserves the journal so the next check can try again.

The SDK joins identical VTXO lookups while it waits for the response body. The [pool indexer](../packages/lib/src/pool-indexer.ts) uses one SDK reader per one-second window for those lookups. Simultaneous callers can share a request. A later recovery probe can reach the same endpoint even when the previous response has stopped midway through the JSON. This applies to the server wallet, player wallet and public verification worker. The SDK still handles rate limits, retries, pagination and coin decoding. A new read never repeats a submission.

Public snapshots, activity, receipt lookups and keeper reads have separate limits. A late read loses its place in the shared response cache but still counts against its work limit until it finishes. One ticket can occupy at most two of the 24 receipt slots. A saturated reader returns an error. It cannot consume the keeper’s own read slots.

No timeout releases a reserved input. A confirmed competing spend or renewal makes the old attempt obsolete. The keeper reads fresh state before acting again. Missing inputs, inconsistent source data, or an unreachable index leave the attempt unresolved. The browser continues to look for an indexed result during a slow helper submission.

## Pending orders

An indexed admission already commits the player’s stake to the scheduled draw. There is no separate wager deposit to refund. A pending LP transfer is different. If the keeper cannot fill it before its deadline, the order can be refunded independently of the treasury and game vaults.

A failed refund defers only that order’s refund for 15 seconds. The retry queue holds up to 1,024 entries per keeper and resets on restart. The signed expiry, payout script and amount stay fixed. A malformed indexed transaction is skipped individually so valid orders on the same page can still progress.

A separate two-second timer keeps Executor registrations and due renewal checks active even when settlement or a refund stalls. Only one local maintenance call may run at a time. The watcher can attempt a state-preserving renewal through the normal handoff checks. It never submits a second settlement, changes the draw or releases an order reservation. The original observer continues checking for a spend or a replacement output in the index.

After eight seconds without a completed game scan, the server reports `admissionPause: "keeper-delayed"` unless a proof or recovery hold already applies. Check each game’s availability independently before routing a new wager. Receipt lookup and otherwise eligible withdrawals remain available. A successful scan clears the temporary pause. Only the original recovery rules can clear a proof hold.

The public state endpoint returns HTTP 503 after four seconds without a result. Activity and receipt requests have six seconds. The underlying shared read can still finish, so a client can retry without resubmitting its wager.

During a vault renewal the keeper continues checking for expired LP orders to refund. A slow maintenance call keeps the vault reserved until that call finishes and any pending renewal is reconciled. The refund path spends only the separate order output. An admitted player’s stake remains part of the funded batch until settlement.

The receipt endpoint retains `status: "pending"` until it finds a settlement. A pending response may also contain `admission` with `orderTxid`, `round`, zero-based `slot`, `stakeSats` and selection `code`. An unknown ID or lagging index can return pending without an admission. No pending record enters the settled receipt database.

The receipt reader checks the player inputs against the admission transaction, matches the committed ticket and round, and follows any game vault renewals. The settlement path still checks the signed draw and payout outputs.

If the wallet observes a rejected signature scheme while helping settlement, it rechecks the index. A matching rejection for the same funded output and round releases the player from the foreground wait. The signed journal stays in place and the background watcher keeps checking. A competing settlement, a renewed output or a missing relay proof follows the ordinary recovery path.

## Public vault history

`GET /api/beacon/activity` returns the treasury transaction ID in `head`, the game transaction IDs in `gameHeads`, decimal strings for satoshi totals and up to 60 events in reverse order. Match `head` against `snapshot.outpoint.txid` and `gameHeads` against the four game outputs in order before using the numbers. A missing snapshot, an ambiguous chain or a missing checkpoint yields HTTP 503. Retry after the index catches up. The browser starts reading history alongside the overview. It waits for the matching vault output and uses Spellbook’s `assertVaultActivityTotals` to check settled profit against stakes minus payouts and reconcile equity to opening capital plus deposits, minus withdrawals, plus game profit. Unsettled stakes stay separate. A mismatched history cannot replace the overview.

The [reader](../packages/lib/src/pool-activity.ts) checks the bootstrap, follows each unique control asset, reads source transactions, checks continuation checkpoints and treats same-state renewals as transfers of zero economic value. It excludes each 330-sat control reserve. Spellbook's `summarizeVaultActivity` matches changes in supply and equity to the vault's fixed fee quotes. It records locked stakes separately until settlement. The service reuses a verified prefix only for the same descriptor and matching indexed outputs.

The pool page retries a transient network failure, HTTP 502, 503 or 504, or a stale output up to four times. A hidden tab pauses scheduled retries. When visible again, the page resumes the same retry budget for that vault. A malformed report or an accounting mismatch remains unavailable.

The activity report covers the treasury and games through their current outputs. It exposes aggregate economics and transaction IDs without identifying share owners. Verify particular wagers with the receipt tools below.

### After the final withdrawal

When the current output disappears, the pool page checks the approved vault directly against the Arkade index in a browser worker. It marks the pool closed only after the history, final share burn, payout and reserve reconcile. The page shows the withdrawal transaction and lifetime totals. The final payout is already included in withdrawals. Remaining equity and outstanding shares are both zero. The final payout excludes the share carrier and reserve.

A missing output or incomplete proof leaves the pool syncing. The browser cancels obsolete checks when a live head returns. Saved transfers stay recoverable, and recent wagers remain available for receipt verification.

For automated readers, request `GET /api/beacon/retirement`. It returns the verified closing report, HTTP 404 for an active or unconfigured pool, or HTTP 503 when verification cannot finish. The server coalesces concurrent reads and waits 30 seconds before repeating a failed index replay. The browser verifies the withdrawal independently. Neither read clears a settlement hold or opens a new pool.

## Receipt recovery across renewals

A proof renewal replaces an outpoint while retaining its value and contract state. For a wager lookup, CoinFlip follows the funded vault forward from the original admission with Spellbook's `traceRenewalChain`. It keeps that admission to verify the order checkpoints against the settlement. A keeper starting from a renewed vault instead uses `traceRenewalOrigin` to find the original admission. Both paths check the game control asset, funding phase, round and exact ticket bytes. Every renewal must carry a proof input.

An incomplete index leaves the receipt pending and the signed order in the wallet journal. Retry the lookup after the indexer publishes the successor. An ambiguous chain or a cycle stops verification. Receipt recovery does not submit a replacement wager.

## Renewal and operation

Before registering a vault or wallet renewal, CoinFlip waits up to eight seconds for the operator’s event subscription acknowledgement. It saves the signed registration attempt before sending it. The worker stops waiting for a registration reply or event after two minutes, or earlier on cancellation. Closing an unresponsive subscription cannot block the next inspection. An unresolved registration keeps the inputs reserved. Inspect the index for the exact successor before considering any other action.

A batch can start before its registration reply arrives. If the observer stops early, CoinFlip retains the live subscription for up to 15 seconds, capped by the original two-minute deadline and the signed intent expiry. Another interruption cannot extend this deadline. Only the same reservation, request, provider and topics can reuse the connection. Receiving an event cannot sign or release funds. A retry must still arrive within the operator’s confirmation window. A full two-minute timeout can leave no time to resume. See the [batch-start model](../spec/tla/README.md#retaining-the-batch-start-during-registration).

If the delayed response arrives while the wallet is still open, recovery can use its ID for the same reservation, signed proof and registration message. The keeper retries automatically. Wallet recovery requires an explicit retry. The response alone cannot update a journal or sign. A restart loses a response that has not been saved. An expired registration cannot start another signing session. Keep the saved records for reconciliation. The [renewal model and tests](../spec/tla/README.md#renewal-after-a-delayed-operator-response) describe what can still prevent progress.

Set `BEACON_EXECUTOR_URL` and `BEACON_EXECUTOR_ADMIN_URL` to an Executor for the same operator and network. Keep the admin listener private. Registration checks the derived contract addresses and installs the appropriate treasury, game and liquidity order watches. The vault’s renewal window is the larger of 7,200 seconds and the recovery margin plus 4,800 seconds. New activity requires a separate lifetime margin. The test stack charges zero for proof renewals. Fee-charging operators need working sponsorship. Wallet-owned coins and LP share carriers still depend on wallet management.

A finalization event can precede both the operator's broadcast and the last reply to the wallet. CoinFlip records the event before running the forfeit handler. When the transaction might have been sent, a timeout or even a later batch failure cannot release the vault, fee sponsor, or wallet inputs. The proposed commitment ID constrains recovery. Only matching indexed consumption and exact renewed outputs establish success. When no such evidence arrives the affected inputs remain reserved. Unrelated requests can still progress on independent inputs. The [finalization model](../spec/tla/README.md#finalization-before-commitment-acknowledgement) describes the assumptions.

SQLite closes an incomplete renewal only while it still owns the same operation and no finalization exists. At startup it can restore the most recent automatic expiry as unknown when that row already contains finalization and no later owner has superseded it. The browser uses IndexedDB version 3 to exclude earlier writers while preserving its existing stores. Reload older tabs before using a wallet. A historical aborted wallet record with conflicting finalization evidence retains its input holds for inspection.

After a renewal returns a commitment ID, CoinFlip saves it and switches to index reconciliation. Even after the intent expiry margin, that journal cannot be abandoned or sent back through batch signing. A committed renewal still needs proof of its exact outputs. The vault checks the historical successor even if another transaction has moved the current head. A wallet checks its share carriers and any bitcoin change.

Each renewal provider read has an eight-second response budget. A scan checks a two-minute deadline before starting further reads. There are two slots per request scope and method, up to 16 per wallet for each role. Vault and wallet lookups have separate limits. A timed-out call may keep running inside the provider, so its slot stays occupied until it finishes. If both slots fill, further attempts wait for available capacity by returning an error for later retry. The [index recovery model](../spec/tla/README.md#a-commitment-survives-an-unavailable-index) lists the progress assumptions. A delayed or missing index result is never a payment receipt.

On the public pool and pending ticket, **Vault output and renewal** shows the last registration result for the displayed output. The public `renewalWatch` record contains a version, outpoint, phase, status and optional last successful registration time in Unix milliseconds. Check the treasury and LP order watches and each game’s idle and funded paths against the configured contracts. It refreshes every ten minutes. A failed refresh shows a retry. After the refresh deadline, a previous check cannot count as current. When the Executor endpoints are absent the keeper alone handles vault renewal. Watch IDs, admin URLs, private error messages and the retry timetable stay on the operator side.

The registration budget is 45 seconds for the set and ten seconds per request, including the endpoint identity checks. An interrupted attempt can leave successful watches in place. The service retries the idempotent set and retains the previous IDs to check for an active renewal before local fallback. Only an indexed replacement confirms renewal. A renewed funded batch carries the original round and stakes forward until settlement.

Use **Refresh status** in the operator console to check whether Executor is disabled, waiting for vault setup, registering, registered, or retrying. The console shows the watch count, the last registration time, and the next retry when available. The authenticated `GET /api/admin/beacon` endpoint returns these fields in `executor`, with timestamps in Unix milliseconds. A registered watch means Executor accepted its registration. Check the head expiry and indexed successor outpoint to confirm that a renewal landed.

A stopped operator, a delayed Executor, a lost journal, or a fee change can interrupt recovery. The SDK tracks a funded head across renewal before matching its settlement with the admitting checkpoints. Keep the original application data and wallet backup until every claim is resolved.

For a reproducible installation and funded walk-through, see [local regtest](REGTEST_BEACON.md). The [funded Elastic test](../packages/e2e/src/elastic-direct.test.ts) admits four simultaneous wagers, checks a partial cash-only withdrawal while one game is held, and verifies the final redemption.
