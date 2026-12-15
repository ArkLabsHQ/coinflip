# Beacon table

CoinFlip uses the public [drand evmnet mainnet](https://docs.drand.love/developer/API-v2/drand-http-api/) for new MutinyNet vaults. Bitcoin funds remain on MutinyNet. The group key, three-second period and genesis time (1727521075) match the [Arkade Heroes beacon](https://github.com/Kukks/Arkade-Heroes/tree/2085b0491125616b007b511ddabd83534e138f88/packages/beacon). The [BN254 advisory](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) advises treating this curve as insecure. Only use test funds.

A vault with `beacon.drand = "evmnet"` uses the program selected by its opening descriptor. The game programs are [evmnet batch](../contracts/beacon_arcade_evmnet.ark), [single-vault Direct](../contracts/beacon_arcade_direct.ark), [paired Direct](../contracts/beacon_arcade_paired.ark), [fast paired Direct](../contracts/beacon_arcade_fast.ark) and [Elastic](../contracts/beacon_elastic_game.ark). All hash the committed round to a BN254 point and verify a pairing on the signer. Each verified admission and settlement uses a single proof irrespective of the number of tickets. Descriptors without a chain field keep their original Quicknet program. Changing the descriptor changes the script and fails the indexed address check. Rejections and proof records are tracked separately for each chain.

The [Arcade](ARCADE.md) offers the same six games on Direct and mixed-batch vaults.

For Quicknet vaults, the Arkade script VM must support BLS12-381 in `OP_CHECKSIGFROMSTACK`. For a separate arkd signer, check the signer's compiled `github.com/arkade-os/emulator/pkg/arkade` dependency. Version v0.2.2 supports the Quicknet key. Both v0.2.0 and v0.2.1 reject it. A healthy operator and successful admission alone do not prove settlement works. Verify an entire funded round on regtest.

New server-created vaults pin `beacon.admissionProof = 1`. Every admission verifies the published signature for evmnet round 22,936,000 (Quicknet round 34,757,129 on earlier checked vaults) using the settlement verifier. An operator that cannot verify this key rejects the spend while the vault is still idle. The player's separate order can be refunded after its deadline. This fixed test vector never determines a payout. The contract still commits to a future round and requires its own valid signature to settle.

A successful check covers the operator that accepted that batch. A subsequent operator change or outage can still delay settlement. Keep independent pools funded separately. Existing descriptors without this field use the original compiled contract, including during recovery and renewal. Changing a descriptor or clearing storage cannot release a funded output.

CoinFlip treats a MutinyNet vault without checked admission as recovery only, even when its local rejection record is missing. The website, keeper and library share `isRecoveryOnlyVault`. If either the descriptor or connected network says MutinyNet, `assertVaultFundingAllowed` blocks new wagers, admissions and LP deposits to that vault. Setting `recoveryOnly: false` cannot override this rule. The keeper can still settle an existing batch, refund expired orders and renew outputs. LPs can redeem shares when the original vault returns to idle. This application rule cannot change the script on an existing output or bind an independent implementation.

`GET /api/beacon` reports a vault as `busy` during a batch and `delayed` if it is still funded 12 seconds after the scheduled draw. With paired Direct the response has the first vault’s state at the top level and the second in `peer`. The two states can progress independently. Each keeper continues to retry its own committed proof. Keep the existing vault, order journals and Executor watches during recovery. Confirm the original round and ticket against the indexed settlement before reporting a payout.

To check which CoinFlip build is serving a request, compare the `X-CoinFlip-Build` header from `GET /health` or `GET /live` with `node packages/server/scripts/build-fingerprint.cjs --print` after building the repository. The digest covers compiled server and library code, the operator dashboard and contract artifacts. It identifies the application build only. The operator’s signer requires separate evidence.

## Pool safety checks

Run `npm run test:models` to check the [TLA+ models, failure cases and progress assumptions](../spec/tla/README.md). Expired player and LP requests have independent cleanup on mixed vaults, including during recovery or retirement. Losing verifier support after admission can still keep an already funded round locked.

### When a keeper loses an operator reply

Admission, settlement, LP fills and both refund queues use the vault’s SQLite finalization journal. Keep the database and its write-ahead log together. An accepted transaction can temporarily leave its inputs spent and its successor missing. The keeper checks the journal at startup and every two seconds independently of new games. It can finish the original transaction with the saved operator signatures or signatures verified from the index. It never uses a recovery record to submit another wager. A matching indexed successor or confirmed competing spend resolves the pending record. A refusal before acceptance, including an unsupported proof, still needs its own recovery path.

Each vault reserves four recovery jobs for the main keeper and two each for scheduled wager and LP refunds. New arrivals wait for the next recovery sweep. Existing jobs can still submit and finalize through their normal paths immediately. Migrated rows retain their IDs and use the main keeper. Retrying an identical request from another queue keeps the original owner. When recovery slots fill with unanswered finalization requests, a separate observation pass can recognize indexed successors. No slot or spending permission is released on a timer.

The public pending query cannot distinguish an accepted spend from a finalized spend whose successor is still being indexed. Automatic finalization retries require the operator to report a checked version, currently arkd v0.9.27, v0.9.28 or the v0.9.27 Quicknet regtest build. A version string is a compatibility check and does not attest the running process. If the version is unknown or neither source has valid signatures, preserve the journal and check the operator's offchain transaction stage and failure status for the original ID. Never reset a vault to clear a missing output. See the [recovery model and funded checks](../spec/tla/README.md#keeper-finalization-after-a-lost-reply).

## Direct wager admission

Paired Direct runs on the MutinyNet site under `/` and `/lanes/paired/`. Main, North and the previous single-vault Direct remain at `/lanes/primary/pool`, `/lanes/north/pool` and `/lanes/direct/pool`. Their read-only APIs expose saved descriptors with `snapshot: null` and allow receipt lookup. CoinFlip does not start those operator wallets, keepers or renewal services. Client-side redemption requires a spendable vault output and eligible share outputs.

The paired descriptor sets `beacon.pairedDirect = 1`. Its two control assets and one LP share asset come from a single genesis. The game browser sends the stake and game code to `POST /api/beacon/route` before signing. An eligible vault must be idle, have enough remaining lifetime and have enough equity to cover that ticket. The server rotates its suggestions when both vaults qualify. The wallet verifies the suggested vault against the pinned pair and Arkade before it signs. A hint spends and reserves nothing. Two requests can still race for a single output. Once signed, the exact vault and ticket remain fixed during submission and recovery.

A new evmnet vault with `beacon.directAdmission = 1` adds a path that funds and admits one wager in a single Arkade offchain transaction. The wallet verifies the pool and signs its own inputs and all of their checkpoints. The relay takes the ticket, exact vault outpoint, player outpoints and signatures. It reads the indexed inputs, reconstructs the transaction, verifies each player signature, then signs the vault input and its checkpoint with the pool wallet’s intake key. It submits the transaction and all signed checkpoints together. The relay keeps its signatures server-side so a wallet cannot take them and submit a spend that still needs a player signature.

Input 0 spends the idle vault. Inputs 1 through 4 can spend fresh, asset-free outputs from the player's wallet. Output 0 carries the funded vault with the original supply, equity plus the stake and reserve, and the committed ticket and round. Wallet change, when needed, returns to the same player script. Packets 36 and 44 contain the same 58-byte ticket. Packet 37 records the round. The contract still checks the published evmnet compatibility proof, vault expiry, round timing, payout and exposure limits. The admission ID is also the wager ID used for lookup and wallet activity. The later settlement remains a separate transaction verified against the committed round.

Preparing or abandoning a signed wager leaves both the vault and the wallet outputs unspent. The relay only reserves a vault outpoint for submission after it has verified all required player signatures. A stale request fails if another spend advances that outpoint. Until the indexed settlement reopens the vault, it can hold one Direct ticket at a time. A player cannot hold the vault open by withholding a signature. The intake service can delay or decline new Direct wagers. Settlement, renewal and the existing staged and liquidity paths do not depend on its key. Arkade availability and valid evmnet proofs still determine whether the keeper can finish an admitted draw.

The browser and keeper use Arkade indexer notifications to wake their index reads. A missed relay response is resolved by reading the original transaction and matching successor output. The browser does not submit a replacement while checking that receipt. Indexer events trigger verification and carry no authority on their own. Periodic reads cover delayed or missing notifications. See the [relay](../packages/lib/src/direct-relay.ts), [browser confirmation](../src/services/directAdmission.ts) and [funded paired regression test](../packages/e2e/src/paired-direct.test.ts).

**Draw timing.** The wallet chooses the first evmnet round strictly more than three seconds away. The router can suggest a shorter window after the last three admissions each completed within 1.5 seconds and all three took place within five minutes. A slow or uncertain submission resets that history. If the wallet also completes routing and its own checks within one second, it can use the first round more than 2.25 seconds away. This saves one three-second period for some wagers. The relay still checks the 1.1-second cutoff before submission. The signed round never changes.

**Settlement.** Newly created Direct pairs set `beacon.fastSettlement = 1`. The [keeper](../packages/lib/src/fast-settlement.ts) signs the settlement transaction and its checkpoint locally. Arkd can then sign and finalize both in one submission. The [contract](../contracts/beacon_arcade_fast.ark) enforces the same proof, payouts and successor state for both paths. A missing intake signature before dispatch allows the ordinary public path. A lost response after dispatch requires checking the indexed spend. The original paired program only supports public settlement and cannot gain a new spending path in place.

**Browser reads.** Idle paired tables poll every 12 seconds. Active or recovering tables use six seconds, and a pending wager has its own event-driven watch. Display reads can share requests. A receipt watch reuses the verified inputs of the same unspent admission, reads the current output on every poll and rechecks the inputs on spend or renewal. An indexer rate limit preserves the original deadline and wager. Signing still requires current wallet and vault checks.

## Elastic Direct

Elastic runs separately at `/lanes/elastic/`. Paired Direct keeps its own wallet, activation and LP token. To provision a new Elastic pool on MutinyNet, open the same path on the protected admin host while paired Direct is online. Choose **Create Elastic wallet**, fund that wallet, run the evmnet compatibility check and review the pool terms. Initial funding needs the starting equity plus 1,980 sats for six 330-sat outputs. If the wallet was already provisioned and its files are missing, restore the original data. The [provisioning marker](../packages/server/src/db.ts) prevents accidental replacement.

The [activation](../packages/lib/src/pool-game-vault.ts) sets `beacon.elasticDirect = 1`. Output 0 holds the treasury, output 1 carries the initial LP shares and outputs 2–5 hold four parked game controls. Check the activation transaction against the admin receipt and Arkade before pinning its ID as `activations.elastic` in [mutinynet.json](../src/services/mutinynet.json). Public funding requires a client build with the matching activation. Check the treasury and all four game outputs, including renewal watches, after restart. The lane’s `GET /api/beacon` returns the bank at the top level and the four vaults in `games`.

The [bank](../contracts/beacon_elastic_bank.ark) holds the authoritative share supply and counts open slots, including idle ones with equity. Each split opens one parked slot with 2,500–1,000,000 sats, capped at half the bank’s cash. Only idle slots can merge, returning all their equity. The [automatic policy](../packages/server/src/beacon/elastic-control.ts) targets four open slots while active and two after ten quiet minutes, subject to available funds. A [game](../contracts/beacon_elastic_game.ark) admits one Direct wager using its own output. A missing proof holds that slot. It never penalizes the player for disconnecting or permits a different draw. Other eligible slots can keep playing, though all depend on the same operator, indexer and beacon.

One LP token covers the treasury and all four games. The [keeper](../packages/lib/src/beacon-vault.ts) collects available idle equity before filling an eligible [LP order](../contracts/beacon_elastic_liquidity.ark). Every order fixes its minimum, recipient and deadline.

- Deposits and standard withdrawals wait for all four slots to park. Deposits may bring treasury equity to at most 1,000,000 sats. The final normal withdrawal pays all remaining equity without a fee, burns all five controls and returns 1,650 reserve sats to the designated operator output.
- If an active slot stalls, the UI can offer an explicit **cash-only withdrawal**. Order kind `0x03` burns less than the total supply. It pays the redeemed fraction of treasury cash at fill, rounded down, less the withdrawal fee. Redeemed shares permanently lose their claim on any equity still outside the treasury. A standard order (`0x02`) cannot turn into a cash-only order. Both paths need a spendable treasury and operator cooperation.

## Atomic liquidity and wager admission

Paired Direct has a separate [shared liquidity fill](TOKEN_VAULT.md#paired-direct-transactions). A single transaction prices an LP order against both idle outputs, updates their common share supply and balances the equity between the two vaults. Game admissions and settlements continue to spend one vault each.

### Mixed-batch vaults

The mixed-batch contracts with `beacon.admissionProof = 1` and `beacon.atomicLiquidity = 1` accept liquidity orders. On those vaults the browser queues deposits and partial withdrawals even while a healthy batch settles. A paused or archived vault still allows a direct redemption when idle. The last LP uses a separate retirement transaction. Keep the original descriptor for any existing vault, since it determines the contract address.

An LP signs the funding transaction once. The request belongs to one pool and commits to a destination, amount, minimum return and deadline. It does not depend on a particular vault head. The keeper can execute it without another signature. The order and its funding transaction must be persisted before submission.

| Input or output | Mixed admission |
| --- | --- |
| Input 0 | Idle vault with the control asset |
| Inputs 1 through N | One to six independent wagers in draw order |
| Input N + 1 | One funded LP order |
| Output 0 | Same vault with adjusted equity, outstanding supply, locked stakes, tickets and future round |
| Output 1 | LP change and new shares, or withdrawal proceeds and unburned shares |
| Final two outputs | Zero-value extension and anchor |

The LP fill and wager admission either both execute or neither executes. The draw settles later. The LP price uses the idle equity and supply. Fees round up and stay in the pool. Exposure is then checked against the revised equity. Stakes do not count as LP profit when admitted. For example, a 10,000-sat deposit into 100,000 sats of equity with a 0.5% entry fee mints shares for 9,950 sats and raises equity to 110,000 sats. If 1,750 sats in wagers join that transaction, the vault holds 112,080 sats including the 330-sat reserve. Game profit and loss changes only when the draw settles.

Packet 46 is 66 bytes. It contains the operation byte (1 deposit, 2 withdrawal), the 32-byte destination program, two six-byte little-endian amounts, five-byte Unix expiry and a 16-byte nonce. A deposit specifies sats and minimum new share units. A withdrawal specifies share units to burn and minimum sats after fees. A complete retirement requires the separate final redemption path.

Use `arkade-coinflip/liquidity-order` to encode, decode and quote requests, and `arkade-coinflip/liquidity-input` to stage, discover, follow renewal or refund them. The keeper skips transfers whose signed minimum no longer holds. It prices the first eligible LP transfer against the idle vault, then selects wagers using the exposure limit and remaining capacity **after** that transfer. A deposit can raise the exposure limit and reduce remaining capacity. A withdrawal can have the opposite effect.

For example, two 10,000-sat coin flips fit a 100,000-sat vault with a 20% limit. A withdrawal taking equity to 75,000 sats leaves 15,000 sats of exposure. If the withdrawal was funded before the second flip, the keeper can include it with the first flip. The second ticket stays unspent and eligible for a later batch or refund. If both flips are older than the withdrawal, the keeper admits both and reprices the withdrawal after settlement.

The keeper compares the LP request only with wagers that would lose their place in the batch. If any of those wagers was funded first, the wager batch goes ahead without the transfer. Otherwise the transfer can execute with all fitting wagers or on its own. Both queues use the current output’s indexed creation time, then transaction ID and output index to break ties. Missing or invalid times sort last. This keeps the same priority across retries, restarts and cooperating keepers looking at the same inputs. Renewal can replace an output and change its position. Queue order is a scheduling policy. The script enforces the amounts and limits.

Discovery of each queue waits up to 750 ms on a mixed vault. A slow read remains available to a later keeper turn. A ready transfer can therefore execute even if the player index is unavailable. The keeper checks the current limits, time and input reservations before submitting. A rejection identifying only the LP input defers that request so the player queue can continue. Executor preserves packet 46 across renewal. Once the deadline passes, a refund returns the original sats and any shares to the committed script without consuming the vault. Keep watching the original outpoint until the indexed spend is known.

The browser saves the exact signed request before sending it. A queued receipt confirms funding only. Elastic allows 120 seconds for up to four successive vault merges and the LP fill. Other pools allow 30 seconds. If the pool moves and the quote no longer meets the signed minimum, the LP can recover the original input after the deadline. The keeper can also return it independently.

On reconnect, `recoverLiquidityOutcome` follows the original request through renewals and checks the spent checkpoints, vault accounting, exposure, destination, amount and shares against the index. Missing or partial evidence leaves the request pending. Automatic checks never sign or submit. Use **Resume funding** after an interrupted submission. When a partial withdrawal returns spendable cash alongside shares, **Collect sats** separates the cash from the 330-sat share carrier with a wallet-only transaction. This step never consumes the vault.

See the [browser wallet regtest](../src/services/beaconQueuedLiquidity.live.spec.ts), [funded transaction tests](../packages/e2e/src/beacon-mixed.test.ts) and [Executor coverage](../packages/e2e/src/beacon-executor.test.ts). History uses the opt-in mixed transition in [Spellbook PR 1379](https://github.com/arkade-os/ts-sdk/pull/1379). The build uses a pinned local archive.

## Checking a receipt while the pool wallet is offline

Use the original pool’s `GET /api/beacon/receipts/:orderTxid` link during startup or between wallet retries. Once that pool’s database opens, the server can check a saved receipt against the order ID, settlement ID, round, slot, house edge, Quicknet signature and payout rules. A saved receipt includes the public vault descriptor in `receiptVault`. A guest can select **Verify settlement** to check the indexed transaction and its outputs. The displayed draw payout alone does not establish payment.

For a missing receipt the server can read the configured Arkade index without a wallet. It verifies the vault activation and replays the original order, including any renewals. A pending response requires indexed admission evidence. The server attaches a saved draw proof only when it verifies for that round. If the record is invalid or the index cannot establish a result, the lookup returns HTTP 503. Keep the original order ID and retry.

The fallback cannot fund, sign, settle, refund or update the database. It leaves the pool offline for play, liquidity and administration. During shutdown the fallback also closes.

## Keeping a draw through a restart

During a planned shutdown the server stops accepting new work. Each keeper has up to five seconds to finish work already in progress, including a submitted settlement, its indexed result and pending receipt or rejection writes. Keepers do this in parallel. The server waits for HTTP shutdown and tracks operator requests through completion even if the browser disconnects.

The server process allows eight seconds total for shutdown. Repeat signals do not restart that clock. If a wallet, connection or other task is still stuck, the process exits with code 1. Treat that exit as incomplete cleanup. Confirm outstanding transactions through the index and the saved journals before retrying them. For embedded use, `runtime.stop()` continues waiting for all wallet tasks. Never start a second writer on the same volume while they are pending.

If the process is killed or a reply arrives too late, the last result may be missing locally. Keep the data volume and run one writer per vault. On restart check the original output and its indexed history before treating a wager as paid or reopening admissions. A shutdown timeout says nothing about whether Arkade accepted a transaction.

Each keeper saves the rejected batch and advances the operator’s last rejection time in one SQLite statement. A failed write rolls back both changes. The running keeper retains the hold and retries. After a restart it uses the latest recorded refusal across all vaults when checking a compatibility transaction. An unreadable history delays new vault creation and manual reopening. It retries independently with a delay of one second, doubling to a maximum of one minute. A database lock in one vault no longer makes the other keepers wait for SQLite’s busy timeout.

When another keeper settles a batch, the browser checks the admission, intervening renewals and settlement against the index. Only after verifying every receipt can it disregard an older refusal for one of those exact funded outputs. Another transaction with the same draw number still needs its own verification.

Before a keeper submits a settlement, it saves the verified public drand signature for that pool in SQLite. The store holds one versioned record per pool. On restart, the keeper reads the funded output from Arkade again. Spellbook checks the stored signature against that exact round and the pinned chain, verifies BLS and derives randomness again. A missing or damaged record sends the reader back to the relays. A slow or unavailable store does not prevent normal settlement. The record contains no wallet keys or proposed payout.

For a funded round, the protected operator console checks the copy on disk independently of the in-memory verifier. `GET /api/admin/beacon` returns the following `proofRecovery` values.

| Value | Meaning |
| --- | --- |
| `saved` | A fresh verification of the stored signature succeeded for the current round. |
| `missing` | The store has no record for this round. A draw might still be scheduled. |
| `invalid` | The saved record failed verification. The keeper can use a verified relay response. |
| `unavailable` | The copy could not be read. Check the pool's storage. |

The field disappears when the current snapshot has no funded batch. A saved proof cannot fix a rejected signature scheme. Check the operator's execution error and keep the original funded output and renewal watches intact. Only an indexed settlement can confirm payment.

The protected response also includes `settlementAttempts` after the keeper tries to settle the exact funded output. It records `txid`, `vout`, `round`, `count`, Unix seconds `firstAt` and `lastAt`, and the latest `outcome`. Each pool retains one row across restarts. A new outpoint starts a new count, including after a renewal of the same round. The report excludes browser attempts and polls that never reached the draw. Public readers can see the last classified issue and time for this output, including during a restart. They never receive this record or raw operator messages.

When the operator reports an unsupported signature scheme, the keeper tries to rebuild the unsigned settlement from the same head and verified draw. `GET /api/beacon` can then include `rejectedSettlement.candidateTxid` and `rejectedSettlement.operatorEvidence`. The ID belongs to an attempted settlement. Continue using the order ID for receipts and the vault outpoint for renewal.

| Operator evidence | Meaning |
| --- | --- |
| `matched` | The transaction ID in the operator’s structured rejection matches the local candidate. |
| `mismatch` | The returned transaction ID differs. Check the outpoint, time and operator logs before drawing conclusions. |
| `unavailable` | The operator response lacks a usable transaction. A local reconstruction alone cannot identify the rejected transaction. |

The unsigned transaction commits to the emulator packet in its outputs, including the Arkade script and its initial witness. The same transaction also carries the draw signature in packet 45. The read-only restart audit reconstructs the candidate from the indexed head and a verified relay signature. It compares the compiled settlement program, its single proof argument and packet 45 before reporting the program hash.

When the transaction IDs match, `rejectedSettlement.emulationContext` compares the additional input data in the returned PSBT. A value of `matched` means the previous transaction ID, witness output script and amount, first tapleaf script and version, and control block agree. A conflict gives `mismatch`. Missing or unreadable context gives `unavailable`. The keeper never publishes the raw PSBT. These comparisons expire with the current attempt, funded output or process. They cannot establish the contents of the separate checkpoint PSBT, the serving verifier build or a completed settlement.

For a matched refusal, the restart audit can include `logLookup.rayId`. This is the 16-digit hexadecimal part of the CF-Ray response header from a single failed keeper POST to `/v1/tx/submit`. It can help the operator locate an ingress request. A missing or ambiguous header leaves this field absent. A new attempt replaces the previous observation. The audit includes the ID only when the submitted Ark transaction and checkpoint match its reconstruction and the echoed Ark transaction is identical.

Use the UTC window and the opcode error to correlate `/ark.v1.ArkService/SubmitTx` with `/signer.v1.SignerService/SignOffchainTx` on the configured signer. Stock warning logs can omit the transaction ID. An existing outbound trace may identify the destination. Verify the running image or enclave measurement on that destination separately. The Ray ID alone cannot establish which process verified the proof.

| Latest outcome | What to check |
| --- | --- |
| `proof-unavailable` or `proof-failed` | Check the stored signature and the selected drand relays for this exact round. |
| `build-failed` | Check the funded state, ticket bytes and settlement construction. |
| `unsupported-proof` | The operator rejected the signature scheme during submission. Check the VM serving this request. |
| `submission-failed` | Check operator availability and whether a competing keeper has already spent this output. |
| `submitted` | Submission returned. Wait for indexed settlement and verify the receipt. |

### If the last LP withdraws after settlement

A keeper may restart after someone else has already settled the draw and the final LP has redeemed all shares. In that case there is no current vault output. Recovery traces every control output from activation to the last idle balance, checks the original draw and all payouts, then verifies that the final transaction burned the control asset and every remaining share. Both indexed checkpoints, the LP’s signed destination, the full balance plus its share carrier and the separate reserve return must agree.

The keeper saves every ticket before it clears that exact rejection. The check can run during a pending renewal without changing the renewal journal. Missing transactions, a missing checkpoint or an ambiguous history leave the hold in place. An open browser tab checks retirement independently before removing a warning from other pools. No recovery path turns a redeemed vault back into available liquidity.

## Why a delayed draw holds its vault

An accepted ticket no longer has a separate order output. Admission combines the balance, control asset and accepted stakes in one funded output. Settlement needs the original signed round. Renewal preserves the same commitments. A depositor or another player cannot split out the remaining balance while the batch is pending. The 20% exposure limit caps game risk but leaves the whole output committed.

The other vault in paired Direct can accept and settle games independently. Shared LP operations wait until both vaults are idle, so a delayed draw also delays transfers until settlement or a pending order’s refund deadline. Both vaults still depend on the same operator, indexer and evmnet beacon. A service-wide failure can affect both.

[Independent pools](../README.md#independent-pools-on-regtest-and-other-deployments) each have a separate control asset, share issuance, order script, keeper and renewal state. The browser keeps receipts and recovery journals with the chosen pool and restores any unconfirmed input reservations across all pools for the same wallet. It never redirects a signed wager or an LP transfer. A confirmed wager awaiting a draw can stay in its original pool while the wallet plays elsewhere. A different pool can absorb new traffic only if it has independent funding and its operator accepts the draw proof.

Wagers, LP transfers and wallet renewals reserve the exact coins they use. A second tab in the same browser profile can use separate funds in another pool while the first waits for a reply. Each pool still has one wager journal per wallet. Tabs recheck every selected input together before saving a new signed request. If another tab claimed any input while the wallet was signing, nothing is submitted. A lost reply keeps the original coins reserved for recovery. Keep the browser data and resume the original request. When another tab finishes or replaces a request, the wallet rechecks the current journals. On returning to the site, the wallet can reuse an input after an expired, unsubmitted LP request has been cleared. A delayed cleanup for an older transaction cannot release a replacement's reservation. [The wallet input model](../spec/tla/README.md#reserve-wallet-inputs-across-tabs) explains the storage and progress assumptions.

When settlement stalls or the selected stake exceeds a pool’s capacity, the game can link to an idle pool on the same network with checked admission, distinct assets, the same edge and enough capacity for the current pick and stake. A reported signature scheme rejection excludes suggestions that use the same Ark server origin. The link carries only the game choice. Review the settings and select Live separately in the new pool. The original pool retains its wagers, shares and pending transfers.

Both the keeper and the independent browser check use Spellbook’s `txid-reader` for the indexed vault history. A cold replay fetches the asset genesis, activation and current head in one request alongside the vault output list. The wallet verifies the same genesis and activation together before placing a wager or changing liquidity. The reader’s `requireAll` method fetches the remaining history in windows of up to four groups of 24 distinct IDs. It matches results by ID, checks the canonical control output at each step and verifies the links to the previous vault through the checkpoints. Missing, duplicate or unrequested transactions prevent publication. Only a fully validated prefix can be reused. Checking the current head and its renewal policy still needs a fresh index read.

After a successful ticket or pool check the browser keeps one idle worker for up to 60 seconds. A new check of the same vault reads fresh operator settings and indexed outputs. Spellbook’s `pinVaultLineage` compares the IDs, amounts and incoming spends or renewal commitments of previously verified outputs. A matching prefix under the same vault script and policy can reuse decoded states. The verifier still checks every new transition and reconciles the requested report. A cancelled, timed-out or failed check discards its worker. Concurrent checks run independently.

A cold pool visit requests history and current state in parallel. On a return visit in the same tab, the browser can reuse one reconciled report after fresh state confirms the pool URL, control asset, vault output, equity and share supply. A changed output requires a fresh report. A temporary network error, HTTP 503 or lagging history can trigger up to two retries while the page is visible. Invalid totals stay hidden. Cached history never authorizes a transfer or establishes independent verification.

## Who can move what

The website and casino server can stop offering games or delay a batch. Anyone with the descriptor, an Arkade connection and an indexer can run the same keeper. A keeper needs no casino, bettor or LP private key. The server cannot change the terms of a funded vault through the application. An LP owns transferable units, bears game losses and can redeem only while no wagers are outstanding.

**The underlying Arkade operator is trusted to run its VM honestly.** Each collaborative leaf uses the operator key tweaked by that function. The operator controls the signing key, clock and availability. Bitcoin does not independently enforce BLS verification, the share ledger or the vault’s payout rules. There is no unilateral Bitcoin exit distributing a shared vault among all LPs. This is a regtest implementation, with no claim of safety against a malicious Arkade signer.

The beacon depends on drand’s threshold assumptions and the unpredictability of a future signature. A relay cannot choose a different valid outcome by changing its JSON randomness. If the committed round never appears, the admitted batch stays outstanding. A timeout that let a party discard a known losing result would change the game.

## Transactions

| Transition | Inputs | Value outputs | Authorization |
| --- | --- | --- | --- |
| Bootstrap | Founder coins, then newly issued control and share outputs | Vault with one control unit, founder with all initial shares | Founder wallet signs both transactions |
| Queue | One to eight fresh plain wallet coins | Exact stake at order output 0, optional change to the same wallet | Wallet signs a ticket with a fixed return script and deadline |
| Admit | Idle control output at 0, then one to six orders | Same control script at 0 holding previous balance plus every stake | Anyone, before the chosen round and each order deadline |
| Settle | One funded vault | Same idle vault at 0, then one output per winning ticket in slot order | Anyone with the proof for the committed drand chain and round |
| Refund | One unfilled order after its deadline | Entire stake at the recorded payout script | Anyone |
| Subscribe or redeem | Idle head and an authenticated member stage | New control head with the updated balance and a member carrier with the exact asset change | Wallet signs the transaction and its bounds |
| Renew | Registration proof for the expiring output | Same script, value, assets and state in a new batch | Executor or another keeper, within the renewal window |

Offchain transactions also carry a zero-value extension and anchor. The last LP can retire the vault, burning the control unit and all remaining shares. They receive the remaining NAV, and the original 330-sat carrier goes to its pinned destination. See [LP accounting](TOKEN_VAULT.md) for fee rounding, units, examples and the last burn.

The constructor fixes the asset IDs, reserve destination, deposit and withdrawal fees, recovery margin, edge and maximum aggregate exposure. The default application sets a 100-basis-point edge and 2,000-basis-point exposure limit. Neither the casino nor an LP can switch a head to different rules. Changing terms means issuing a separate vault. Activation verification checks the original issuance, direct checkpoint spends and starting supply.

### When the player sees a result

Playing a game requires no Arkade round registration. In the staged flow, the wallet funds a ticket offchain. The keeper watches the order and liquidity scripts and rechecks the index on notification, with a one-second idle poll as a fallback. It can admit one to six tickets and one compatible liquidity order together. A solo player can be the only ticket in that transaction. The same vault must settle before admitting the next group.

Arkade can publish the spent inputs before the new vault output. During that gap, the player's browser can check the signed admission, every checkpoint, the indexed spent inputs, the vault control asset and the exact ticket slot. The browser derives the expected signing keys and leaves from the local contracts. Missing evidence leaves the ticket pending. Once it verifies the committed evmnet draw, the browser can show the result while the payout is still pending. Only a verified indexed settlement completes the ticket.

The operator's transaction timestamps measure when processing started. To measure latency, time the wallet submit, first verifiable admission, draw reveal and complete receipt from the same click. Each lane's `GET /api/beacon` can include `keeperTimings` for the four most recent successful keeper submissions since startup. Match by transaction ID. `submitMs` and `finalizeMs` time the two operator requests, `betweenMs` covers the intervening checks and journal write, and `totalMs` covers all three. These durations exclude discovery, index propagation and the browser. The client never uses them to verify a wager.

## Reproducing a draw

The order extension’s packet 44 has 58 bytes. The SDK places the payout witness program in bytes 0–31, stake in 32–35, selection in 36 and the Unix order deadline in 37–41. Bytes 42–57 distinguish tickets. Integer fields are little-endian. The ID is committed before the draw and needs no reveal.

Admission records the ordered tickets in packet 36 and the four-byte round in 37. Packet 32 is outstanding supply, 33 and 34 remain zero, and 35 is the idle or funded flag. The operator’s clock must be inside the twelve seconds preceding the round and more than one second before its scheduled time. The keeper selects the first scheduled round strictly after the current whole Unix second plus two seconds. On both chains this is three to five whole seconds ahead. A late submission still has to pass the operator’s time check. The SDK places an order for 45 seconds. Unaccepted orders can be refunded after that time. A funded order cannot be cancelled.

The evmnet contract checks a 64-byte G1 signature using Keccak-256 and the pinned 128-byte G2 group key. Earlier Quicknet vaults check a compressed 48-byte BLS12-381 signature over the SHA-256 digest of the eight-byte big-endian round. Their draw domain remains `coinflip/quicknet/v1`. Packet 45 on settlement publishes the same signature. The round randomness is SHA-256 of the signature. Each ticket gets its own draw. For coinflip, the result uses the low bit of the first digest byte.

```text
digest = SHA256(UTF8("coinflip/evmnet/v1") || signature || ticket || uint8(slot))
result = digest[0] & 1
payout = result == side ? floor(stake * 2 * (10000 - edgeBps) / 10000) : 0
nextVault = priorVault + sum(stakes) - sum(payouts)
```

Batch positions start at zero. Other Arcade games use the low six bits of the same byte and the [payout table](ARCADE.md). The first hash byte yields an unbiased bit under the hash assumption. The gross payout includes the stake. At a 1% edge a 1,000-sat winner receives 1,980 sats. Rounding down can reduce the return on small wagers. Each stake counts against the batch exposure cap. Arcade charges the higher of the stake and the potential net win against this cap. The sum of stakes must also fit the space left below 1,000,000 sats of NAV. A single control output serializes batches. Wallet funding and submission of orders can run in parallel while the previous batch settles. Routine reads request spendable outputs for the control script. Historical lookup is reserved for missing heads, renewals and receipt reconstruction.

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

Indexed verification still checks the exact ticket, admission and payment. Earlier clients can display a tagged wager as Dice and verify the same payout. The deployed vaults need no contract change for these variants.

## SDK and verification

Applications can use the `@arkade-os/spellbook` subpaths below without importing the CoinFlip server or UI.

| Subpath | Purpose |
| --- | --- |
| `/evmnet-clock` or `/quicknet-clock` | The pinned network, relay URLs, round schedule and indexed order timing without BLS dependencies |
| `/evmnet` or `/quicknet` | The same clock plus signature verification, proof retrieval and draw hashing |
| `/beacon-order` | Ticket and batch encoding |
| `/token-vault` | Integer deposit and redemption quotes |
| `/odds` | Integer payouts and maximum stakes for fixed odds |
| `/funding` | Bounded funding input selection with a minimum change amount |
| `/renewal` | Executor templates for a matching contract's renewal leaf |

CoinFlip supplies the game code mappings, draw domain, funding and exposure limits, transaction builders, indexed receipt lookup and operator registration. The program commits the funded tickets and round before settlement.

```ts
import { arkade } from '@arkade-os/sdk'
import { executeBeaconStep, recoverBeaconReceipt, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { createPoolGameVault, verifyPoolBootstrap } from 'arkade-coinflip/dist/pool-game-vault.js'

const client = await arkade.Arkade.connect({
  arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network,
})
try {
  const vault = createPoolGameVault(client, descriptor)
  await verifyPoolBootstrap(vault, descriptor, wallet.indexerProvider)
  const receipt = await recoverBeaconReceipt(client, descriptor, orderTxid)
  if (receipt && receipt !== 'refunded' && !verifyFlipReceipt(receipt)) throw Error('Invalid draw')
  // An optional keeper may also advance the public queue.
  await executeBeaconStep(client, descriptor)
} finally {
  client.dispose()
}
```

The public API serves the descriptor and recent results at `GET /api/beacon` and individual outcomes at `GET /api/beacon/receipts/:orderTxid`. A standalone receipt verifies the beacon and arithmetic. Use the indexed recovery function to connect those fields to the funded ticket, the actual slot and payout outputs. A missing result is pending. Recheck the same ID before submitting anything else.

### Checking a pending wager

Open `/#receipt/<order-txid>` or choose **Check draw proof** on a saved wager. The link opens a read-only lookup. Guests see admission and index times reported by the pool. Connected wallets replay the indexed transactions. The browser independently checks the exact round against the pinned Quicknet key in a worker. A valid signature confirms the draw only. The scheduled time does not establish when the proof appeared. The panel rechecks a pending receipt when the pool head changes.

Use `recoverBeaconReceipt(client, descriptor, orderTxid, undefined, observe)` to read indexed evidence in the same pass as recovery. The observer retains the original admission across renewals. The public pending response exposes only the head transaction ID and available order and admission times alongside the admission. Spellbook's `quicknetOrderTiming` keeps missing timestamps unknown. Settlement requires a matching checked receipt.

### Using the same proof across retries

The keeper asks Spellbook's `readRound` for the committed round. On the first attempt it contacts the relays and verifies the signature. If the submission fails, the same process can retry with that proof even during a relay outage. Each retry reads the current funded output, checks the round and constructs the settlement again. After a restart the keeper rechecks the persisted proof before contacting relays. A valid signature cannot make an operator accept an unsupported scheme.

Once the keeper has verified a funded draw, the public table can include `drawProof` for the current vault output. A matching pending receipt can carry the same record in `timeline.drawProof`. The version 1 record contains only the chain hash, round and signature. It comes from the active verifier, so it can be absent while the keeper restarts. The browser passes the committed round separately to Spellbook. Its worker verifies the BLS signature locally and derives randomness without a relay request on a match. Missing or invalid records use the original Quicknet relays. A valid draw never changes the receipt to settled.

The receipt and pool views in one tab can share a verification worker for the same round. Closing one view leaves the worker running for any other listeners. The tab keeps the randomness of up to 32 successful rounds in memory. Failed checks can retry, and a different round needs its own proof. Wallet, ticket and settlement checks remain independent. Practice still fixes a future Quicknet round before showing a result.

### Measuring a live wager

The public pool page shows the current funded round and its scheduled UTC time. It shows the indexed admission time only on the original funded output. A renewal carries the same tickets forward, so its timestamp cannot date their admission. The keeper reports proof availability and operator rejection separately. A verified Quicknet signature alone cannot establish that the vault paid anyone.

### Checking the ticket and vault with Arkade

The browser batches the pending order and current vault output with fresh index reads. It shares those rows only within one verification using Spellbook's `withTxidPrefetch`. The indexed order spend identifies the actual admission. If the vault renewed, the verifier follows that separate transaction and checks the replacement chain.

Open the receipt link and choose **Check wager with Arkade**. A browser worker checks the vault bootstrap and history, finds the original order in the admission inputs, follows renewals, then compares the batch slot, stake, game selection and timestamps with the report. It also checks the unspent vault output, expiry and recovery policy. An indexer outage or a moving vault can leave the result unconfirmed. The independent Quicknet check verifies the round signature. Neither check reports winnings before a verified settlement.

**Vault output and renewal** shows the current outpoint and UTC dates. The contract permits renewal starting `max(7200, recoveryMarginSeconds + 4800)` seconds before expiry. When Executor is configured, it gets the first ten minutes. The keeper can then try if the attempts endpoint reports no pending renewal for the output. If registration stalls, the attempt status stays pending or the endpoint is unavailable, the keeper takes priority ten minutes after that. The public schedule and the audit field `keeperPriorityAt` use the same cutoff, derived from the output expiry. Restarting the keeper cannot reset that deadline.

Before a new local claim, the keeper reads the vault again after the handoff check. The outpoint and time-based expiry must still match. If another keeper settled or renewed the vault, the old output is ineligible. A saved local renewal follows its original intent and signing journal through recovery. No handoff timeout clears that journal.

Renewal scans leave a five-second interval after each check finishes, including after a slow or failed check. The keeper can use that interval for settlement only when no renewal is active. The independent supervisor keeps checking renewal eligibility if a settlement request stalls.

When a new local renewal needs to look for an operator coin to cover fees, wallet and index discovery have a combined eight-second deadline. A timeout ends only the matching claim with no saved renewal intent. The supervisor checks ownership again before it reserves a coin. Late results cannot reserve funds. An unfinished read still consumes one of two discovery slots. If both remain stuck, settlement can still run when there is no active renewal, but a new local renewal needs at least one read to finish. A prepared renewal keeps its journal and reservations until reconciliation. See [renewal sponsor recovery](../spec/tla/RenewalSponsor.md).

Eligibility does not establish that a watch is active or that the output has been renewed. A renewal preserves the committed tickets, stakes and round. A block-based expiry is displayed as a height without estimating a date.

### Opening the table or a shared link

The document starts reading public state while the Arcade downloads. A direct pool visit also requests activity. A receipt link can request that one public order early for a guest with no saved wallet. Other routes skip these requests. Each response is available once, only for the matching URL and only if claimed within three seconds. Failed early reads can retry. A delayed or blocked startup script leaves the ordinary request path available.

The wallet always fetches fresh state and checks the vault through the indexer before funding. The history panel matches the vault output, equity and supply before showing activity. A receipt still goes through signature and ticket verification.

If an order lookup hangs, a guest can enter another transaction ID immediately. The old response cannot update the new order. A refresh of the same order keeps the last checked receipt visible during an outage and flags conflicting reports. A verified draw alone only establishes the game result. **Verify settlement** independently checks the indexed transaction. The server checks its receipt store again when an index read finishes, so an earlier pending response cannot hide a payout saved during the read.

The keeper, guest API, wager refund worker and liquidity refund worker each reserve two connection attempts per vault. Calls within one role share the current connection attempt. An unanswered operator handshake still occupies one slot after the eight-second deadline, leaving a separate retry for that role. Two indefinitely stalled attempts can still exhaust that role. The other roles retain their own capacity. Neither deadlines nor guest retries authorize a spend. See the [failure models and assumptions](../spec/tla/README.md).

### Browser measurements

`npm run benchmark:mutinynet` selects a real order from the admission checkpoint or a recent receipt. It checks the deployed network and operator, verifies the bootstrap and follows the original ticket through the indexer. To repeat a measurement, set `COINFLIP_BENCH_ORDER` to the same order ID.

The command logs failed public GETs to stderr as `publicReadFailure` with the path, status, elapsed time and any valid Retry-After value. During inspection, a connection error or HTTP 502, 503 or 504 can trigger up to two retries within the same ten-second deadline. Browser measurements use the actual page requests. A failed navigation or CoinFlip Beacon API read disqualifies that sample even when the page recovers. Run `node --test scripts/test-public-read.mjs` to check the reporting and retry rules.

- `orderedAt`, `admittedAt` and `settledAt` are indexer timestamps in whole Unix seconds. They exclude time spent in the wallet before indexing. A completed sample requires a replayed settlement with a verified receipt.
- `drawAt` is the scheduled time. A proof retrieved from a relay during inspection establishes availability at inspection time only.
- `pendingSinceDrawSec` measures how long the scheduled time has passed at inspection. Missing or out-of-order observations leave the corresponding durations null. Repeated reads of one pending ticket are still a single sample.
- The browser reports receipt lookup, page load and pool display times separately in milliseconds. These can be measured while settlement is blocked. `initialScripts` lists same-origin scripts observed before receipt lookup, with encoded and decoded sizes and request times relative to navigation. `initialScriptBytes` sums their decoded sizes. The first state request starts at `beaconStartMs`. These measurements describe the guest browser and cannot establish when a draw was published or settled.

For a pending ticket with a verified draw, `receipt.proofReadyMs` and `pool.proofReadyMs` measure the interval from the click to the verified proof link appearing in that view. These include rendering and any relay wait. They remain null without a verified link. When both views verify the same round, `proofReads` counts matching relay GETs and proof workers during each step. The initial independent index and relay inspection uses fresh reads outside those counts. Zero requests on the first view can mean the worker verified a supplied record. A zero on the second view can reflect reuse within that tab. Check worker counts separately from requests.

For a pending ticket, `receipt.ticketCheckMs` measures the time from choosing **Check wager with Arkade** until the browser displays the result. The corresponding pool replay appears as `pool.indexCheckMs`. Each includes worker startup and index reads. Check `ticketCheck` and `indexCheck` for the result. A changed or unavailable result does not verify the report. These durations are separate from API reads, proof availability and settlement.

Use `npm run benchmark:mutinynet -- --direct` for two additional pages per viewport in the same read-only browser session. `direct.receipt` and `direct.pool` report the first visible receipt message, equity and history relative to navigation. Each page records first contentful paint separately. The `state` and `target` arrays record the start and end of each request, including retries. The direct pages follow the same live order and vault as the manual lookup.

### Replaying completed receipts

Guests can open **View receipt** and select **Verify settlement**. A worker checks the vault bootstrap and replays the original ticket and payout from the Arkade indexer. The check needs the original vault descriptor and the receipt. It still works when the current snapshot is unavailable or the vault has moved on to another batch. A verified receipt shows the indexed order, admission and settlement times alongside the scheduled draw in UTC. Missing timestamps display as unavailable.

For a connected wallet, the table replays receipts automatically during lookup. The browser keeps the verified public descriptors it has used for that wallet and network. In **Recent plays**, open **Find a receipt by transaction ID** and enter the wager transaction ID. The table looks up the original order script and uses the matching saved vault to verify the draw and indexed settlement. This works after the casino switches to another vault and during a casino API outage while the Arkade indexer is reachable.

A pending wager keeps its original descriptor and can be resumed from the same browser profile. Keep the original application data and a copy of the descriptor for independent recovery. A fresh profile that has never seen the original vault needs its descriptor to recover a historical receipt.

On the Games page, a confirmed saved order triggers a read-only check when its wallet reconnects. The browser retries while the page is visible. It reuses the indexed admission transaction and control output to check the ticket, follows renewal history and verifies the settlement or refund. A missing transaction, a changed journal or an inactive wallet leaves the saved entry intact. The browser takes the wager lock only for the final journal comparison and removal, so a slow lookup cannot block manual recovery. Unconfirmed stages still require an explicit resume.

Both construction and replay use `@arkade-os/spellbook/beacon-order`. After verifying the Quicknet proof, CoinFlip derives each slot’s gross payout. `planBeaconSettlement` builds the vault continuation and the winning tickets’ outputs in order. `assertBeaconSettlement` compares these amounts and scripts against the indexed transaction, excluding the two trailing Arkade outputs. CoinFlip separately checks the original orders, checkpoints and ticket bytes.

The keeper shortens its next scan to wake at the scheduled draw. During the first three seconds after publication, it enables Spellbook's `retryNotFound` option. A relay returning HTTP 404 gets up to three more attempts for the same round within the original timeout. The first verified proof cancels the other reads. Signing failures still use the keeper's three-second backoff.

The public and admin state can include `settlementIssue` and `settlementIssueAt` for the current funded outpoint and round. The timestamp gives the latest classified failed attempt in Unix seconds. A new head, a successful attempt or an unclassified error clears it. The keeper reports `proof-unavailable` when Spellbook raises `QuicknetProofUnavailableError`. It reports `unsupported-proof` when a locally verified settlement receives an unsupported signature scheme rejection from the operator. This pauses new table activity immediately. Neither code establishes a wager outcome or identifies the operator's software version. Raw provider errors stay in server logs.

The running keeper can refund expired, unadmitted requests while admitting a batch, waiting for a draw or retrying settlement. A one-shot keeper turn on a ready vault tries eligible admissions first.

After admission, the browser checks the index independently of settlement assistance. It passes `expectedRound` to `executeBeaconStep` so this helper can only settle that draw. The helper exits if the keeper has already advanced the vault. On the ordinary path without renewals, receipt verification reads the order, then reads admission data and its indexed output together, then reads the settlement output alongside the settlement transaction and admission checkpoints. A missing proof leaves the ticket pending.

During active play or a manual resume, the browser can advance the queue directly through Arkade. Tabs on the same origin use a Web Lock for each vault and share a 3.5-second scan interval when browser storage is available. Each pending wager continues checking its own indexed outcome and can request its own refund. The original vault in the saved wager determines which queue to advance, including during a casino API outage. Separate browser profiles and the server keeper can still scan independently.

A guest checking a pending receipt keeps the verified draw in view during a brief gateway outage. For a visible receipt, the browser retries after 0.5, 1.5, 4 and 10 seconds, for up to four retries over 16 seconds when errors return promptly. Hiding the tab pauses recovery. Returning to the same open receipt starts one new read if a request was interrupted or the vault moved while the tab was hidden. Closing the receipt, changing the ticket, switching wallets or leaving the page cancels that recovery. Late replies cannot update a different ticket or pool. The draw alone cannot establish settlement or authorize another wager.

An unfilled ticket can also be returned directly with `refundExpiredBeaconOrder(client, descriptor, orderTxid)` after its deadline. This returns the full stake to the ticket's original payout script without spending the vault.

### When a pool cannot verify Quicknet

A batch spends one shared vault output. Until that batch settles, its vault cannot accept another batch or change LP ownership. A renewal preserves the same obligation. Deleting the database or skipping the draw cannot release this output. Other vaults have independent control assets and can continue if their own operator accepts the proof.

The keeper records `admissionPause` by control asset in SQLite across restarts. On an original vault without an admission check, an unsupported proof puts it in `recovery-only` even after settlement. Keep its descriptor, keys, receipts, data volume, executor and keeper available. The app stops new wagers and deposits. The keeper retries the original settlement and returns expired, unadmitted orders. LPs can withdraw once the vault is idle and eligible. The pause cannot rewrite a deployed contract.

The vault is input zero. A rejection that identifies one of the selected ticket inputs defers just that order, even when the error also mentions an unsupported signature scheme. The player retains the refund path. The keeper ignores ambiguous input numbers and checks the transaction ID against the admission it built whenever the operator returns a PSBT. A proof failure during checked admission must identify the Quicknet instruction in the vault program before it can pause the pool.

The keeper classifies a settlement as `unsupported-proof` only when the returned transaction ID and emulation context match and a single failing check points to the compiled Quicknet instruction. A missing or malformed PSBT, a conflicting transaction or witness context, or an ambiguous or wrong instruction leaves a `submission-failed` attempt. The funded vault keeps retrying the original proof. That attempt alone cannot mark the operator incompatible or clear an earlier refusal.

A confirmed proof rejection records `rejectedBatch` with the funded transaction ID and draw round in the same SQLite row as the admission hold. This persists through a restart, renewal or later network error. The latest attempt can change while the rejected batch remains unresolved. The restart audit counts the unresolved batch even if the latest error was a timeout.

If another keeper or a player settles the batch, the vault may already be funding a later draw by the next poll. The keeper and browser can check an exact rejected transaction and round against an idle output or a different output with a strictly later round. They follow the indexed history from activation, locate the original batch and its renewals, and verify its tickets, Quicknet proof, payouts and idle continuation. A newer draw alone proves nothing. Renewal of the same round keeps the hold.

For a refusal before admission, the keeper needs an idle output and a verified settlement from a checked admission after the rejection. Both recovery checks start independently of the order scan. A stalled or failed refund lookup cannot delay saving a verified receipt. A new rejection during verification keeps its own hold.

The keeper saves the receipts and clears only the matching control asset, rejected transaction and round in SQLite. A failed write leaves the operator hold in place for another attempt. If a newer rejection arrived during verification, the keeper switches to that batch and keeps the operator hold. For an original vault, removing the rejected batch always preserves the recovery-only restriction. Only a vault with checked admission can resume games. A standalone compatibility check cannot clear a rejected batch. Missing history, a changed head or an invalid signature leaves recovery pending.

A browser that saw the rejection independently repeats the history check before recommending a pool on the same operator and network. Each affected vault must recover separately. Disappearing from the pool list or returning a different error cannot lift the warning.

On a checked vault, an unsupported proof during admission leaves the tickets outside the vault. New funding pauses. The keeper can retry existing eligible tickets and process expired refunds even when a full batch fails. The keeper persists the time of the rejection, so it can also recognize a later batch completed by another keeper while it was offline.

To reopen automatically, the keeper must see the vault idle and verify the latest settled batch from indexed history. The original checked admission must be strictly later than the rejection. A renewal of an older batch, a timestamp equal to the rejection or an admission without a settlement cannot reopen the pool. The keeper verifies the admission program, ticket checkpoints, Quicknet proof, payouts and vault continuation. It saves the receipts before clearing only the matching hold. An open browser tab checks the same history before recommending the vault again. A hold without a recorded rejection time needs a manual check.

When no eligible tickets remain, the admin console can verify a fresh check and resume that pool. When the rejection time was saved, fund the check strictly after the most recent rejection and the start of this keeper instance. A delayed first database read does not invalidate a check made during that interval. When the rejection time is unknown, fund the check after the keeper first observes the hold. The server rechecks the idle vault, remaining lifetime, pending renewals and hold before resuming. This cannot reopen an original recovery-only vault.

For a manual resumption, the server replaces the admission hold with an `admissionRecovery` record in the same SQLite row. It includes the public compatibility check outpoint, the rejection cutoff, the indexed funding time and the resumption time in milliseconds. A new rejection replaces this record. The update cannot clear a row that identifies a rejected batch.

An open browser that saw `admissionRejectedAt` can verify this recovery without reloading. Its worker checks the same guarded vault's idle head and reads the exact check, checkpoint, return script, verification program, witness and signature from the pinned indexer. A refund or an older check cannot lift the warning. The 15-minute window applies at resumption, so a returning tab can verify a completed resumption later. Rejected batches still need their own verified settlements.

### MutinyNet compatibility check

Use **drand evmnet (BN254) compatibility** in the authenticated operator console for a new MutinyNet vault. Select **Run drand evmnet (BN254) check**, then **Send 1,000 sats for check**. The operator wallet needs 1,000 fresh, asset-free sats and spendable change. CoinFlip funds a separate test contract and submits the published evmnet proof for round 22,936,000. The test contract returns the full 1,000 sats to the operator wallet after successful verification.

If the browser closes or a response is lost, reopen the same console and select **Refresh check**. It reads the saved transaction and index without moving funds. A pending spend stays pending until the exact return output is indexed. If the check is funded and its output is available after a proof failure, select **Retry check** to use the original funding or **Refund check** to return the same amount to the operator wallet. A refund leaves the compatibility requirement in place.

When checking an older Quicknet vault, if MutinyNet rejects the Quicknet signature scheme, expand **Check transactions** to see the attempted return transaction ID, script position and time. The console reports this only when the operator echoed the same submitted transaction and identified the Quicknet verification instruction. The funding output remains separate. A failed check cannot open a vault.

Once verified, the console uses the check automatically when you select **Review terms** or **Verify and resume wagers**. A check must be funded within the last 15 minutes. If you already have a compatible indexed check, use **Use an existing check** to enter its funding outpoint. The server verifies the indexed funding, checkpoint, return transaction and signature packet using the current operator key. The same check can cover separately funded vaults on this operator within that window if they use the same chain. A refund or proof from another chain never qualifies.

The check stays outside the immutable game plan. The journal saves the original signed transaction and its send intent before calling the operator. If vault setup was interrupted, use the console to reconcile the saved transaction. An indexed issuance, saved finalization checkpoints or activation can continue without another check. If the original genesis must be resubmitted, the keeper requires a current check and validates it again after saving the intent and before sending. Preserve the journal and wallet reservations.

The server checks all local pool databases before accepting a new genesis or manually reopening an idle pool. A rejected settlement must first clear through verified settlement of that batch. A failed admission proof invalidates checks funded at or before that rejection. SQLite keeps the latest rejection time across restarts, including after the hold clears. One operator backs every lane in this deployment. This rule does not stop another pool's regular checked admissions, settlement, renewal, refunds or withdrawals. Missing history prevents new setup and manual resumption until the operator can load it.

A proof accepted now cannot establish future availability or settle an existing wager. On a paused checked vault, **Verify and resume wagers** checks the completed proof before lifting the hold.

### Checking restart readiness

After `npm run build:server`, run the read-only audit from the repository root.

```sh
npm run audit:mutinynet --silent
npm run audit:mutinynet --silent -- --check TXID:VOUT
```

The optional outpoint is the funding output of an existing compatibility check. Both commands use GET requests only. Neither can fund a vault, submit a proof, clear a hold or move a ticket.

The JSON report lists the indexed equity, pending exposure, settled game profit or loss, deposits, withdrawals, fees, expiry and default stake limits for each verified pool. The audit reconstructs the vault script and checks the public snapshot and activity against the indexed output and transaction history. The keeper reports renewal registration. The audit checks its age, outpoint and phase. Registration alone cannot prove a future renewal will succeed.

For paired Direct, check the top-level vault and `peer` in the public state and operator console. Confirm that both outputs are idle and spendable, both renewal watches match their current outpoints, and the two descriptors share the pinned activation and LP asset. Use **Check with Arkade** on the Pool page to verify the combined report. Stake limits apply separately to each vault. The restart audit is a supplemental read-only check. Its regtest mode checks two separately funded idle pools.

The site, wallet, receipt worker and audit share the deployment settings in `src/services/mutinynet.json`. Keep the Main, North and original Direct activation IDs for archive verification. Before pinning a paired activation, compare the independently indexed activation with its saved operator setup receipt. The client blocks funding until the activation matches.

The MutinyNet audit reads `/api/lanes?proofHistory=true` before and after the lane checks. Inspect `proofHistoryObservations.initial` and `.final` in the report. The lane list, `X-CoinFlip-Build` and `X-CoinFlip-Instance` must match across both reads. Each CoinFlip startup generates a fresh instance ID. This identifies the CoinFlip service answering each registry request. The operator’s signer requires separate evidence. A changed instance, malformed or incomplete history, decreasing rejection timestamp or changing rejection count yields `operator-history-unconfirmed`. Wait for a stable deployment and run the audit again. A rejection present at either read blocks readiness. The compatibility check must be newer than both recorded rejection times. A reported rejection can block readiness even if the index is unavailable, but only indexed evidence can establish a pool's readiness.

For a read-only investigation after a volume reset, preserve the Main response’s `descriptor` object from `/lanes/primary/api/beacon` before resetting. Run `node scripts/audit-pools.mjs --archive descriptor.json` after building the server. The archive lets the audit check the pinned activation, wager and draw against the live index. Restart readiness still requires current operator evidence.

An observed proof rejection or a missing, invalid or stale compatibility check blocks readiness. A verified relay signature can coexist with a pending ticket. On an archived vault, `snapshot: null` describes the service state. Only the indexed final redemption establishes that all shares were redeemed and the vault closed.

Exit code 0 means the observed conditions passed at the time of the audit. Exit code 2 includes the outstanding blockers. A failed command without a report gives no readiness verdict. For the isolated regtest preview, set `REGTEST_ENV` and `COINFLIP_BEACON_PORT` and run `node scripts/audit-pools.mjs --regtest`. That mode skips the original MutinyNet ticket and the requirement for a separate compatibility check.

## Correlating a rejected settlement

When the returned transaction and input context match, `rejectedSettlement.failedCheck` can identify the vault input, script, byte offset and opcode. The keeper compares the offset to the compiled Quicknet key and instructions. The audit repeats the comparison against the independently rebuilt settlement. For the original pending round this is input zero, script one, byte 425. The admin console shows the matching transaction and UTC time window under **Trace the operator rejection**. These details identify an attempted verification. The signer build still needs separate confirmation.

For a matching rejected settlement, the keeper also records the SHA-256 digests of the decoded Ark and checkpoint PSBTs at the SDK’s `submitTx` boundary. The operator console displays the live trace or explicitly labels the last captured rejection for this funded output. The observer retains no PSBT bytes, never resends, and forwards the original result or error. If the checkpoint does not match the Ark input or an error object is reused, the comparison is unavailable.

`npm run audit:mutinynet` rebuilds the PSBTs from the indexed output and independently verified draw. In `originalTicket.rejection.submission`, `ark.identical` and `checkpoint.identical` compare the reconstructed bytes with those outbound digests. `operatorEcho` compares the Ark PSBT returned in the operator error with the submitted one. The operator does not return the checkpoint in this error. Different PSBT encodings can have the same transaction ID. A difference calls for field comparison. An exact match does not attest the signer build or prove which bytes the enclave received. Missing evidence is never a successful check.

The optional `rejectionHistory` field on `GET /api/beacon` retains one compact record per lane, keyed to the exact funded txid, output index and round. It survives a restart and an unrelated network failure. An idle vault or a renewal moving the same batch to another output hides the old trace. The hold on the original round remains until the indexed settlement, payouts and successor have been verified. This diagnostic can never authorize a spend or a restart.

- `count` counts captured rejections with a matching transaction, emulator context, Quicknet instruction, both outgoing hashes and a valid time window. It excludes partial, duplicate and out-of-order observations. It starts when this version first records a match on this output.
- `firstStartMs` marks the first captured send. `latest` contains the last captured trace. `payloadChanges` counts transitions where either outgoing digest or the candidate transaction ID changed. `echoDifferences` counts operator replies with different Ark PSBT bytes.
- The audit independently compares `originalTicket.rejectionHistory.latest` against the indexed output and verified draw. These counters come from the keeper. The audit cannot reconstruct attempts the keeper never recorded. A later error changes the current issue independently of the saved trace.

On a fresh rejection, `rejectedSettlement.attemptWindow` brackets the SDK send call on the keeper's clock, in Unix milliseconds. It includes local transaction assembly and network transit. A matched ID lets the audit print `originalTicket.rejection.logLookup` with that interval in UTC. Allow for clock skew. Search the servicing signer's logs for `emulator rejected the request` and the exact `ark_txid=…` from the audit. The same candidate can be retried many times, so match the interval too. Use the matched process's build metadata and enclave measurement to identify the running verifier.

### Compare a signer request offline

The public response identifies the attempted Ark transaction. The signer may receive a rebuilt checkpoint and an expiry supplied by arkd. Use the UTC window and the Cloudflare request ID in **Trace the operator rejection** to locate the backend and its signer connection. The request ID identifies ingress only. Check the warning text and candidate transaction ID in signer logs. With arkd error metadata, hash the decoded `tx` PSBT to compare the Ark bytes. A warning without a transaction ID needs request correlation from that backend.

If the operator has captured the corresponding `SignOffchainTxRequest`, check it locally against a new audit. Keep the capture on the operator's machine. The comparison reads one protobuf JSON request from standard input with `arkTx`, one `checkpointTxs` entry and one `vtxos` entry containing `txid`, `vout` and `expiresAt` in seconds. Protobuf may omit output index zero. Use the original fields from one request. Filling missing fields from the audit would invalidate the comparison.

```sh
node scripts/audit-pools.mjs > audit.json
# A blocked restart returns exit code 2 and still produces the audit.
node scripts/compare-signer-input.mjs audit.json < signer-request.json
```

The second command makes no network requests and emits only digests and comparison results. It requires a pending, verified draw with a matched current rejection. Historical or incomplete evidence cannot substitute for that rejection.

- Exit 0 means both PSBTs match the keeper's submitted bytes and the supplied outpoint and expiry match the indexed vault. This cannot identify the serving binary, prove signature acceptance or open admissions.
- Exit 2 reports a difference. `sameTxid` compares the unsigned transaction. `sameSource` checks the previous output at index zero. `sameSpendPath` compares the witness amount and script, Taproot leaf with its version, and control block. These checks omit other PSBT metadata. Investigate byte differences even if these fields agree. A reordered map or different tap tree encoding can change the PSBT hash without changing the unsigned transaction.
- Exit 1 means the input could not be compared. A partial PSBT, missing expiry record or incompatible audit needs a new capture or audit. No request is signed or resubmitted.

When the signer exports OpenTelemetry logs, inspect the matching warning’s `error` attribute for the transaction ID and the resource attribute `service.version` for the signer’s reported build. This label cannot attest to the running image. Compare the serving enclave measurement with the expected release.

The inspected arkd implementation attaches its own forwarded transaction to a rejection. The signer sends back only the inner error message. The configured v0.9.28 signer logged the outer error with the transaction ID in an isolated replay. Other builds can log less detail. A matching transaction in the response establishes which candidate arkd sent. It cannot identify a signer process or establish what binary it ran.

### Compare a signer warning offline

If you have the operator's private JSON export from `enclave log --json`,
run the comparison locally. Use a single export covering the audit interval.
The signer request comparison reports whether the non-tree Ark input fields match independently of map ordering. It checks the ordered TapTree leaf versions and scripts separately from their encoded depths. Missing evidence or an unrecognized tree encoding gives a null result. These diagnostics cannot establish equal tree shapes or identify the serving signer. A byte difference still fails the exact request check.

Keep raw logs and signer requests on the operator's machine. Limit the input
to 10,000 entries and 8 MiB.

```sh
node scripts/compare-signer-warning.mjs audit.json < signer-log.json
```

The check requires a current matched rejection in the audit. It compares
the v0.9.28 signer’s exact application warning, candidate transaction ID,
input, script, instruction, byte position and failure reason. It reads UTC
RFC3339Nano timestamps and includes both endpoint milliseconds of
`originalTicket.rejection.logLookup`. It applies no clock adjustment.

| Exit | Interpretation |
| --- | --- |
| 0 | One candidate in this export. The result can include the timestamp and a reported version label. |
| 2 | No matching warning or multiple matches. `outsideWindow` counts exact warnings for this transaction outside the interval. |
| 1 | Invalid audit, malformed export or input outside the bounds. |

Retries reuse the same transaction. An incomplete export, clock skew, a
different log format or a signer without that warning can prevent a match.
The command neither infers a serving peer nor authorizes restart. Even one
candidate requires independent request correlation and measurement checks.
The [bounded model](../spec/tla/README.md#distinguish-signer-warnings-from-serving-evidence)
covers ambiguous, unrelated and delayed warnings.

### Correlate the serving verifier

In arkd v0.9.28 the [signer configuration](https://github.com/arkade-os/arkd/blob/v0.9.28/pkg/arkd-signer/config/config.go#L77) creates an in-process emulator. [Offchain signing](https://github.com/arkade-os/arkd/blob/v0.9.28/pkg/arkd-signer/core/application/service.go#L138-L148) runs that emulator before signing the transaction or checkpoints. On that path a scheme rejection precedes signing. Check the linked verifier for the exact Quicknet min-signature scheme, with a 0x13 tag, 96-byte G2 public key and 48-byte G1 signature. Generic BLS support is insufficient. The [public version field](https://github.com/arkade-os/arkd/blob/v0.9.28/internal/interface/grpc/handlers/arkservice.go#L75) comes from arkd and cannot identify the serving signer.

For arkd v0.9.28 the [outgoing signer client](https://github.com/arkade-os/arkd/blob/v0.9.28/internal/infrastructure/signer/client.go#L195-L200) installs its tracing handler only with a configured telemetry collector. The [signer warning](https://github.com/arkade-os/arkd/blob/v0.9.28/pkg/arkd-signer/interface/grpc/handlers/signerservice.go#L229) does not attach the request context. The [logging hook](https://github.com/arkade-os/arkd/blob/v0.9.28/pkg/arkd-signer/telemetry/logrus_hook.go#L47-L60) needs a valid span in that context to add trace IDs. Use the existing outbound connection evidence when the warning lacks a trace ID. These details describe the tagged source. The build serving MutinyNet still needs independent verification.

1. Use the audit's UTC interval and Cloudflare Ray ID, when present, to locate the arkd instance that handled `/ark.v1.ArkService/SubmitTx`. Follow its outgoing `/signer.v1.SignerService/SignOffchainTx` call to the actual peer. Match the signer warning by candidate transaction ID and time, or correlate the signer call through a shared trace. The same candidate can be retried, so retain the request window and destination.
2. With existing operator access, check the matched instance's logs or traces. Where supported, the enclave supervisor's `enclave log` and `enclave trace` commands can read recent telemetry over AWS Systems Manager. The `--history` option requires CloudWatch export. Verify command availability and log fields on the installed versions. A warning can omit the transaction ID, and a `service.version` field reports the service label.
3. If the correlated signer uses enclave TLS, verify a fresh Nitro quote from that peer against the AWS certificate chain, challenge nonce and expected release PCR0. Match the attested leaf certificate to the outbound connection. The inspected enclave framework hashes the full DER leaf certificate. Arkd v0.9.28's optional `SIGNER_TLS_KEY_PIN` hashes the leaf's SubjectPublicKeyInfo. Compare each digest to its own evidence from the same certificate.

A Ray ID identifies ingress. A quote verified against the connection's certificate identifies the measured TLS peer. Without the matching outbound request, a quote from a configured hostname leaves the serving verifier unconfirmed. Readiness, public signer keys and service version labels also leave the build unconfirmed. This procedure never submits a transaction or clears a recovery hold.

## Reconciling an interrupted submission

A successful admission, settlement or refund can reach the index before the operator's final HTTP reply reaches CoinFlip. The keeper starts an independent read after two seconds, then backs off to at most one check every 15 seconds per unresolved transaction. It sends nothing extra. It checks every input's outpoint, value, script, spending checkpoint and Ark transaction ID, then the first output and the indexed transaction itself. A settlement still passes draw, payout and order checks before any receipts are recorded.

If the first index lookup itself hangs, a second read can start at six seconds. At most two checks run for that transaction and ten across the keeper. A late reply cannot start new checks after resolution. The browser gives each saved wager connection, receipt lookup and vault check up to eight seconds. A timeout preserves the journal so the next check can try again.

The SDK joins identical VTXO lookups while it waits for the response body. The [pool indexer](../packages/lib/src/pool-indexer.ts) uses one SDK reader per one-second window for those lookups. Simultaneous callers can share a request. A later recovery probe can reach the same endpoint even when the previous response has stopped midway through the JSON. This applies to the server wallet, player wallet and public verification worker. The SDK still handles rate limits, retries, pagination and coin decoding. A new read never repeats a submission.

Public snapshots, activity, receipt lookups and keeper reads have separate limits in each pool. A late read loses its place in the shared response cache but still counts against its work limit until it finishes. One ticket can occupy at most two of the 24 receipt slots. A saturated reader returns an error. It cannot consume the keeper’s own read slots.

No timeout releases a reserved input. A confirmed competing spend or renewal makes the old attempt obsolete. The keeper reads fresh state before acting again. Missing inputs, inconsistent source data, or an unreachable index leave the attempt unresolved. The browser continues to look for an indexed result during a slow helper submission. Its refund lock covers just the specific order across tabs, independently of the vault queue.

## Pending orders

The keeper treats a failed order separately from a failed draw. If the operator identifies a specific order input that failed script execution before signing, the keeper skips that order for six seconds and scans the remaining queue after 250 ms. Input zero belongs to the vault. A vault error, a rejected proof or an ambiguous network response never identifies an individual player for this purpose. The next scan reads the indexed state again.

A failed refund defers only that order’s refund for 15 seconds. The retry queue holds up to 1,024 entries per keeper and resets on restart. The signed expiry, payout script and amount stay fixed. A malformed indexed transaction is skipped individually so valid orders on the same page can still progress.

If the operator has yet to answer a refund submission, the keeper stops waiting after one second. The pending send keeps its slot and input reservation. Each keeper allows four unresolved refunds. On mixed vaults two slots belong to wagers and two to LP transfers. Even if both slots in one queue remain occupied, the other queue can submit. A shared operator outage can still delay both. A slow admission reserves every order in that proposed batch. After a successful submission the keeper ignores those inputs for another 15 seconds to avoid acting on a stale scan.

The running keeper checks each refund queue on its own timer, with a separate client and index read budget. The first check starts after two seconds. A successful refund schedules the next check after 100 ms. Otherwise the next check starts two seconds after the last one finished. Finishing a game or filling an LP order cannot cancel that timer. Only one scan per queue runs at a time. Stopping and restarting the same service preserves input reservations and outstanding scans. Shutdown stops new submissions.

Mixed vaults allow 750 ms for discovery per queue. A late read remains available for five seconds after it completes. A one-shot cleanup checks both queues in parallel and chooses the older eligible candidate by indexed funding time, then transaction ID and output index. A fresh keeper makes the same choice from the same observations. If only one queue responds, its candidate can proceed.

During discovery, if the index rejects a page of up to 32 transaction IDs, the keeper reads both halves and follows a single failing half. When both halves fail, it checks up to four unresolved sources individually, two at a time. Each queue rotates its own window across successive scans. An unreadable source stays queued. A stable position on a full page gets an individual check within eight complete scans if the provider continues rejecting both halves. Short pages wrap earlier. An incomplete scan cannot establish that a payment or refund happened. Receipt, renewal and settlement checks still require exact indexed evidence.

A separate two-second timer keeps Executor registrations and due renewal checks active even when settlement or a refund stalls. Only one local maintenance call may run at a time. The watcher can attempt a state-preserving renewal through the normal handoff checks. It never submits a second settlement, changes the draw or releases an order reservation. The original observer continues checking for a spend or a replacement output in the index.

After eight seconds without a completed game scan, the server reports `admissionPause: "keeper-delayed"` unless a proof or recovery hold already applies. The game and pool pages pause new wagers and deposits for that pool. Receipt lookup and otherwise eligible withdrawals remain available. A successful scan clears the temporary pause. Only the original recovery rules can clear a proof hold.

The public state endpoint returns HTTP 503 after four seconds without a result. Activity and receipt requests have six seconds. The underlying shared read can still finish, so a client can retry without resubmitting its wager.

During a vault renewal the keeper continues checking for expired, unadmitted orders to refund. A slow maintenance call keeps the vault reserved until that call finishes and any pending renewal is reconciled. The refund path spends only the separate order output. An admitted player’s stake remains part of the funded batch until settlement.

The receipt endpoint retains `status: "pending"` until it finds a settlement or refund. A pending response may also contain `admission` with `orderTxid`, `round`, zero-based `slot`, `stakeSats` and selection `code`. An unknown ID or lagging index can return pending without an admission. No pending record enters the settled receipt database.

The reader follows order and vault renewals. For a funded batch, it fetches all referenced checkpoints in one request. Spellbook's `identifyBeaconAdmission` checks each input's script, stake and outpoint before matching the original ticket bytes at the corresponding slot. This distinguishes identical ticket bytes funded by separate orders. A guest sees the pool's report. A connected browser reads the index directly and checks the vault. The settlement path still checks the signed draw and payout outputs.

If the wallet observes a rejected signature scheme while helping settlement, it rechecks the index. A matching rejection for the same funded output and round releases the player from the foreground wait. The signed journal stays in place and the background watcher keeps checking. A competing settlement, a renewed output or a missing relay proof follows the ordinary recovery path.

## Public vault history

`GET /api/beacon/activity` returns the active vault's control transaction ID in `head`, decimal strings for satoshi totals and up to 60 events in reverse order. Match `head` against `snapshot.outpoint.txid` before using the numbers. A missing snapshot, an ambiguous chain or a missing checkpoint yields HTTP 503. Retry after the index catches up. The browser starts reading history alongside the overview. It waits for the matching vault output and uses Spellbook’s `assertVaultActivityTotals` to check settled profit against stakes minus payouts and reconcile equity to opening capital plus deposits, minus withdrawals, plus game profit. Unsettled stakes stay separate. A mismatched history cannot replace the overview.

The [reader](../packages/lib/src/pool-activity.ts) checks the bootstrap, follows the unique control asset, reads source transactions, checks continuation checkpoints and treats same-state renewals as transfers of zero economic value. It excludes the 330-sat control reserve. Spellbook's `summarizeVaultActivity` matches changes in supply and equity to the vault's fixed fee quotes. It records locked stakes separately until settlement. The service reuses a verified prefix only for the same descriptor and matching indexed outputs.

The pool page retries a transient network failure, HTTP 502, 503 or 504, or a stale output up to four times. A hidden tab pauses scheduled retries. When visible again, the page resumes the same retry budget for that vault. A malformed report or an accounting mismatch remains unavailable.

The activity report covers the active vault through its current control output. It exposes aggregate economics and transaction IDs without identifying share owners. Verify particular wagers with the receipt tools below.

### After the final withdrawal

When the current output disappears, the pool page checks the approved vault directly against the Arkade index in a browser worker. It marks the pool closed only after the history, final share burn, payout and reserve reconcile. The page shows the withdrawal transaction and lifetime totals. The final payout is already included in withdrawals. Remaining equity and outstanding shares are both zero. The final payout excludes the share carrier and reserve.

A missing output or incomplete proof leaves the pool syncing. The browser cancels obsolete checks when the vault changes or a live head returns. Saved transfers stay recoverable, and recent wagers remain available for receipt verification. When a pool is syncing, closed or restricted to recovery, both guests and connected wallets can review another checked pool. A saved wager, pending transfer or open receipt keeps the user on the original pool. Following a link never moves tickets or shares. A rejected proof still blocks suggestions for that operator.

For automated readers, request `GET /api/beacon/retirement` on the pool’s own path. It returns the verified closing report, HTTP 404 for an active or unconfigured pool, or HTTP 503 when verification cannot finish. The server coalesces concurrent reads and waits 30 seconds before repeating a failed index replay. The browser verifies the withdrawal independently. Neither read clears a settlement hold or opens a new pool.

## Receipt recovery across renewals

A proof renewal replaces an outpoint while retaining its value and contract state. For a wager lookup, CoinFlip follows the funded vault forward from the original admission with Spellbook's `traceRenewalChain`. It keeps that admission to verify the order checkpoints against the settlement. A keeper starting from a renewed vault instead uses `traceRenewalOrigin` to find the original admission. Both paths check the control asset, supply, funding phase, round and ordered ticket bytes. Every renewal must carry a proof input.

An incomplete index leaves the receipt pending and the signed order in the wallet journal. Retry the lookup after the indexer publishes the successor. An ambiguous chain or a cycle stops verification. Receipt recovery does not submit a replacement wager.

## Renewal and operation

Before registering a vault or wallet renewal, CoinFlip waits up to eight seconds for the operator’s event subscription acknowledgement. It saves the signed registration attempt before sending it. The worker stops waiting for a registration reply or event after two minutes, or earlier on cancellation. Closing an unresponsive subscription cannot block the next inspection. An unresolved registration keeps the inputs reserved. Inspect the index for the exact successor before considering any other action.

A batch can start before its registration reply arrives. If the observer stops early, CoinFlip retains the live subscription for up to 15 seconds, capped by the original two-minute deadline and the signed intent expiry. Another interruption cannot extend this deadline. Only the same reservation, request, provider and topics can reuse the connection. Receiving an event cannot sign or release funds. A retry must still arrive within the operator’s confirmation window. A full two-minute timeout can leave no time to resume. See the [batch-start model](../spec/tla/README.md#retaining-the-batch-start-during-registration).

If the delayed response arrives while the wallet is still open, recovery can use its ID for the same reservation, signed proof and registration message. The keeper retries automatically. Wallet recovery requires an explicit retry. The response alone cannot update a journal or sign. A restart loses a response that has not been saved. An expired registration cannot start another signing session. Keep the saved records for reconciliation. The [renewal model and tests](../spec/tla/README.md#renewal-after-a-delayed-operator-response) describe what can still prevent progress.

Set `BEACON_EXECUTOR_URL` and `BEACON_EXECUTOR_ADMIN_URL` to an Executor for the same operator and network. Keep the admin listener private. Registration checks the derived contract addresses and installs separate idle, funded, order and member watches. The vault’s renewal window is the larger of 7,200 seconds and the recovery margin plus 4,800 seconds. New activity requires a separate lifetime margin. The test stack charges zero for proof renewals. Fee-charging operators need working sponsorship. Wallet-owned coins and LP share carriers still depend on wallet management.

A finalization event can precede both the operator's broadcast and the last reply to the wallet. CoinFlip records the event before running the forfeit handler. When the transaction might have been sent, a timeout or even a later batch failure cannot release the vault, fee sponsor, or wallet inputs. The proposed commitment ID constrains recovery. Only matching indexed consumption and exact renewed outputs establish success. When no such evidence arrives the affected inputs remain reserved. Unrelated requests can still progress on independent inputs. The [finalization model](../spec/tla/README.md#finalization-before-commitment-acknowledgement) describes the assumptions.

SQLite closes an incomplete renewal only while it still owns the same operation and no finalization exists. At startup it can restore the most recent automatic expiry as unknown when that row already contains finalization and no later owner has superseded it. The browser uses IndexedDB version 3 to exclude earlier writers while preserving its existing stores. Reload older tabs before using a wallet. A historical aborted wallet record with conflicting finalization evidence retains its input holds for inspection.

After a renewal returns a commitment ID, CoinFlip saves it and switches to index reconciliation. Even after the intent expiry margin, that journal cannot be abandoned or sent back through batch signing. A committed renewal still needs proof of its exact outputs. The vault checks the historical successor even if another transaction has moved the current head. A wallet checks its share carriers and any bitcoin change.

Each renewal provider read has an eight-second response budget. A scan checks a two-minute deadline before starting further reads. There are two slots per request scope and method, up to 16 per wallet for each role. Vault and wallet lookups have separate limits. A timed-out call may keep running inside the provider, so its slot stays occupied until it finishes. If both slots fill, further attempts wait for available capacity by returning an error for later retry. The [index recovery model](../spec/tla/README.md#a-commitment-survives-an-unavailable-index) lists the progress assumptions. A delayed or missing index result is never a payment receipt.

On the public pool and pending ticket, **Vault output and renewal** shows the last registration result for the displayed output. The public `renewalWatch` record contains a version, outpoint, phase, status and optional last successful registration time in Unix milliseconds. The service reports registration only after all four delegations match the configured contracts. It refreshes every ten minutes. A failed refresh shows a retry. After the refresh deadline, a previous check cannot count as current. When the Executor endpoints are absent the keeper alone handles vault renewal. Watch IDs, admin URLs, private error messages and the retry timetable stay on the operator side.

The registration budget is 45 seconds for the set and ten seconds per request, including the endpoint identity checks. An interrupted attempt can leave successful watches in place. The service retries the idempotent set and retains the previous IDs to check for an active renewal before local fallback. Only an indexed replacement confirms renewal. A renewed funded batch carries the original round and stakes forward until settlement.

Use **Refresh status** in the operator console to check whether Executor is disabled, waiting for vault setup, registering, registered, or retrying. The console shows the watch count, the last registration time, and the next retry when available. The authenticated `GET /api/admin/beacon` endpoint returns these fields in `executor`, with timestamps in Unix milliseconds. A registered watch means Executor accepted its registration. Check the head expiry and indexed successor outpoint to confirm that a renewal landed.

A stopped operator, a delayed Executor, a lost journal, or a fee change can interrupt recovery. The SDK tracks a funded head across renewal before matching its settlement with the admitting checkpoints. Keep the original application data and wallet backup until every claim is resolved.

For a reproducible installation and funded walk-through, see [local regtest](REGTEST_BEACON.md). The [funded batch test](../packages/e2e/src/beacon-vault.test.ts) exercises six tickets, a rejected past round, all winner outputs, independent receipt recovery, and a timed refund. Set `BEACON_TEST_RENEWAL=1` on a short-lifetime stack with 7,168-second expiry to renew the funded vault before settlement. The [Executor test](../packages/e2e/src/beacon-executor.test.ts) uses that short profile to check actual renewals.
