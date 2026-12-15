# Run the Beacon table on regtest

Use Docker with Compose and Node 22.13 through 26. The [local preview script](../scripts/beacon-local.mjs) starts or reuses the pinned Quicknet regtest stack, funds a 600,000-sat vault and starts the API and Vite on loopback.

From the repository root, run:

```sh
npm ci --include=dev
npm run build:server
node scripts/beacon-local.mjs
```

Open [the Beacon table](http://127.0.0.1:49113/). The API listens at `127.0.0.1:49111` and Vite proxies `/api` to it. The [local admin dashboard](http://127.0.0.1:49112/) controls the seed wallet. The preview uses regtest coins and verifies draws against the public Quicknet beacon, so settlement requires access to a drand relay.

The script selects an ignored data directory based on the public API port. The default is `.dev-beacon-49111-data`. Running the same command after stopping the preview reuses that vault and its bootstrap journal. To run a separate table against the same chain, choose three free ports:

```sh
node scripts/beacon-local.mjs --api-port 49121 --admin-port 49122 --port 49123
```

The seed uses a 1% edge, 20% aggregate exposure limit, 0.5% entry fee and 0.75% withdrawal fee. These terms stay fixed for the lifetime of this vault. The withdrawal fee is waived only when the last outstanding shares in the entire pool are redeemed.

Keep the process running while you use the preview. Ctrl+C stops its API and Vite processes. The regtest containers and database persist. You can stop the shared containers, when nothing else is using them, with `npm run regtest -- stop`. If you change server or SDK code, rebuild with `npm run build:server` before restarting the preview.

## Check an existing pool history

With the isolated preview running and a recent admission in the main pool, run `npm run test:pool-history` with the same `REGTEST_ENV` and `COINFLIP_BEACON_PORT`. Keep the vault stable during this read-only check. The test reorders real indexed rows and withholds one checkpoint from its own reader. It checks that the incomplete history fails, the next replay matches the server report and a third read can reuse the verified entries. It creates no wallet or transaction.

## Try a funded game and a liquidity operation

Guests can try [all six games](ARCADE.md) in Practice. Select **Live** to enter a funded wager.

1. Select **Wallet**, create a separate regtest wallet, and save its recovery phrase. In **Receive**, copy its **On-chain address**. It starts with `bcrt1`.
2. Fund the browser wallet with the same regtest faucet. Replace `REGTEST_ADDRESS` with that address.

   ```sh
   npm run regtest -- faucet REGTEST_ADDRESS 0.0005 --confirm
   ```

3. Use the wallet's settlement action to move the confirmed deposit to Arkade. Wait for the spendable balance. If the coin is near its renewal window, review the renewal fee and sign the wallet renewal before playing. This returns funds to the same wallet. You still need to submit the wager separately.
4. On the table, select **Live**, choose a game, check the win probability and gross payout, and place a 1,000-sat wager. Try changing the odds with the Dice or Rocket slider. Open the receipt after settlement and select **Verify settlement**. Copy the receipt link into a fresh browser without a wallet. Choose **View receipt** and **Verify settlement** and compare the admission, scheduled draw and settlement with the first browser.
5. In **Liquidity**, make two deposits and check **Your position** for the combined share balance. Select **Withdraw**, choose a **Share lot**, and use **Max this lot** to redeem it in full. Compare the fee and payout with the quote and check that the other lot remains. The withdrawal uses the exact lot you reviewed. If it becomes unavailable, review a new quote. Lots near expiry count toward the position and appear in the renewal summary.

Loading [the API state through Vite](http://127.0.0.1:49113/api/beacon) confirms the browser is using the configured vault. A fresh initialized preview has `descriptor.network` equal to `regtest`, `descriptor.beacon.games` equal to `2`, `status` equal to `ready`, and `snapshot.readyForOperations` equal to `true`. If a batch is settling, the state can temporarily be `busy`.

The preview configures the local Executor on ports 46882 and 46883. Check the API logs for **Executor watches active**. That line confirms registration. To verify actual renewal, also check that the indexed vault outpoint advances and that its payout rules and share supply are preserved.

For a second isolated stack, set `REGTEST_ENV` to an absolute path to a copy of `.env.regtest.quicknet` in both terminals. Give that copy a unique `coinflip-` project name, a unique `cf` container prefix ending in a dash and unused ports. Start the preview with distinct API, admin and web ports. Set `COINFLIP_BEACON_PORT` to the chosen web port for browser tests. Keep the 16,384-second tree lifetime for normal play. A lifetime of 7,168 seconds puts every fresh output inside the Executor renewal window, so the preview rejects that configuration. Use the short stack for the dedicated renewal tests.

## Automated browser walkthrough

With Chrome installed and the preview running, `npm run test:arcade:draws` holds the table API request open. It checks all six games at 1440 and 390 pixels, including cancellation, exact future round selection and a verified proof link for the same round. The check requires public Quicknet relays and uses no funds. Set `COINFLIP_BEACON_PORT` when using a nondefault preview port.

The funded `beacon-arcade.test.ts` test also checks settlement recovery. It simulates a failed relay before the proof is available, then a rejected submission after verification. The retry settles that same ticket with a relay that would return HTTP 503 and checks that no new proof was requested.

After a funded game has settled, `npm run test:guest-start` uses that receipt to check how the page loads. It holds the application bundle until the browser has requested state and any data needed for a direct pool or receipt link. It then checks that the page consumes those responses once. The rules page should request none of them. This is a functional check with no new wagers. Set `COINFLIP_BEACON_PORT` when using a nondefault preview port.

With the default preview open, run `npm run test:arcade` from a second terminal. Install Chrome locally or set `CHROME_PATH` to a Chromium executable. Playwright runs headlessly in disposable browser contexts. The script checks the local network, vault version and Compose project. It funds a new browser wallet with 100,000 sats through the local Bitcoin faucet, settles the boarding output in the wallet and verifies the balance. No personal wallet is used. This path still works if the operator CLI's own test coins have expired.

The [walkthrough](../scripts/test-arcade.mjs) exercises all six practice games at widths of 320, 390 and 1440 pixels. It then creates a temporary wallet, reviews renewal when required, verifies a live ticket in each game and checks a receipt again after a reload. For the first funded ticket, the test holds a browser index read after funding, plays Dice at 390 by 844 pixels, releases the read and checks that View result restores the original stake and the same transaction ID. It also deposits 20,000 and 10,000 sats, reconciles the combined position, redeems the smaller lot at 390 pixels and redeems the remaining lot at 1440 pixels. Leave that preview idle during the run so other wagers do not change the expected NAV. The local vault and its history persist after this test. The browser wallet is discarded, including any test sats left in it.

To exercise the confirmation delay, set `COINFLIP_TEST_UNCONFIRMED=1` before running `npm run test:arcade`. The faucet sends the deposit without mining. Chrome must see the pending deposit and keep settlement unavailable. The test then mines one block and checks that the wallet notices confirmation within 25 seconds. While the drawer is visible and a deposit is unconfirmed, it rechecks the balance after three seconds and backs off to 15 seconds between reads.

To run just the funded liquidity walkthrough, set `COINFLIP_BEACON_LIQUIDITY_ONLY=1` before running `npm run test:arcade`. It compares the wallet’s withdrawal estimate and profit or loss with the pool page before and after the first redemption. It checks both deposit amounts and withdrawal credits in Activity. The full run also checks the game labels and Slots outcome.

Regtest never registers a public Lightning address. The receive tests in `src/services/walletReceive.spec.ts` run the installed LNURL client with an isolated wallet and simulated HTTP responses, including an interrupted registration and recovery. The browser continues to offer the combined Arkade and on-chain payment request on regtest.

To check parallel play, start the preview with `BEACON_LANES=north` and run `npm run test:arcade -- --independent-pool` against that preview. The test first plays in North with Main's public endpoints blocked in the browser. With a fresh wallet, it then holds a confirmed Main wager's index read and opens North in a second tab. The test explicitly places a separate wager, checks that both orders are saved at the same time and verifies the two receipts and their separate histories. This delays the browser's observation of Main. The keeper remains free to settle it.

On an idle regtest chain the test may mine six blocks before sending faucet funds. This advances the median block time before the deposit's confirmation so the confirmation itself does not consume the boarding delay.

### Direct admission and a lost relay response

Start the preview with the Direct pool enabled, then run `npm run test:arcade -- --direct` in a second terminal. For the default port this test opens `http://127.0.0.1:49113/lanes/direct/`. The pool uses local regtest coins and verifies draws against the public evmnet beacon.

```powershell
$env:BEACON_LANES = 'direct'
node scripts/beacon-local.mjs
```

The browser test forwards one signed wager to the relay, drops the response and verifies the original settled receipt and the Slots entry in Activity using the index. It checks that the browser sends only one admission request. Set `COINFLIP_BEACON_PORT` when using a nondefault preview port.

## Funded checks

With the standard Quicknet preview running, use PowerShell in a separate terminal. These tests fund independent wallets and vaults on the same local operator.

```powershell
$env:ARK_SERVER_URL = 'http://127.0.0.1:46870'
$env:ESPLORA_URL = 'http://127.0.0.1:46800/api'
$env:REGTEST_ENV = (Resolve-Path .env.regtest.quicknet).Path
$env:REGTEST_PROJECT = 'coinflip-beacon-regtest'
$env:REGTEST_CONTAINER_PREFIX = 'cfbeacon-'
$env:REGTEST_BTC_CONTAINER = 'cfbeacon-bitcoin'
npm run test -w arkade-coinflip-e2e -- --runTestsByPath src/beacon-vault.test.ts src/beacon-arcade.test.ts
npm run test -w arkade-coinflip-e2e -- --runTestsByPath src/direct-wager.test.ts
npm run test -w arkade-coinflip-e2e -- --runTestsByPath src/paired-direct.test.ts
npm run test -w arkade-coinflip-e2e -- --runTestsByPath src/elastic-direct.test.ts
npm run test:live -- --run src/services/beaconLiquidity.live.spec.ts
```

The Direct test rejects missing and invalid wallet checkpoint signatures before submission. It verifies that the disconnected player’s stake and the idle vault remain untouched. A second wallet admits and settles twice on the same vault. Between draws the original request fails against the newer output. The test replays the receipts and checks the wallet balances and pool ledger.

The [Elastic test](../packages/e2e/src/elastic-direct.test.ts) exercises four simultaneous admissions, a partial cash-only withdrawal during a stalled game, later settlement and fee-free retirement of all five controls. It uses isolated test wallets and local regtest balances.

For the earlier two-vault contract, the [paired Direct test](../packages/e2e/src/paired-direct.test.ts) opens both vaults from one genesis, funds two wagers before either settles and replays each receipt. It checks that both lineages reconcile to one share supply and one pool ledger. It also checks that a staged LP deposit waits when either vault is funded, then exercises the joint deposit, partial withdrawal and fee-free final redemption.

The regular LP test exercises the Arcade vault, including a real renewal of the test wallet’s share asset under an early renewal threshold.

The [CI jobs](../.github/workflows/e2e.yml) also run a shorter 7,168-second tree on a fresh stack for forced renewal. The vault suite uses `BEACON_TEST_RENEWAL=1`, the LP suite uses `BEACON_TEST_LP_RENEWAL=1` and the separate `src/beacon-executor.test.ts` exercises idle and funded states for Arcade. It checks that Executor renewal preserves the original ticket, member authorization, assets, balances and any accepted draw. The mixed batch test advances only the local supervisor's scheduling threshold so the funded output qualifies for an early renewal check. It withholds the first sponsor lookup, confirms the unprepared claim is rejected, and renews the same funded output through the server and SQLite journal on the second attempt. It then releases the delayed result and checks that there was one reservation, one renewal and no change to the original batch before settling it. The normal preview has a longer lifetime and will not immediately enter the renewal window. Use a separate Compose project, port range, container prefix and environment file to run the shorter test alongside it.
