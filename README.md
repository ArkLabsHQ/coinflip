# CoinFlip Arcade

Play slots, coinflip, dice, wheel, rocket or lottery against a shared Bitcoin pool. Slots offers three ways to match symbols, Wheel lets you cover up to four pockets, and Lottery lets you pick a single ball or a group. Start in **Practice** while the table connects. Each practice play uses a [live drand proof](docs/ARCADE.md#practice-with-live-draws) and spends no sats. Switch to **Live** to submit a ticket that fixes the stake, game and selection before the draw. [Elastic](https://coinflip.mutinynet.arkade.sh/) routes the ticket to an eligible game vault before signing. One transaction funds and admits the wager, and each vault settles independently. You can try another game while waiting and return to the original ticket with **View live** or **View result**. Open the wallet from the drawer when you need it.

Elastic wagers and single-player practice use the live [drand evmnet mainnet](https://docs.drand.love/developer/API-v2/drand-http-api/). Bitcoin stays on MutinyNet. The [BN254 security warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) makes this a test-funds-only configuration.

For a two-player practice round, open **Coinflip → Challenge a friend**, choose your side and send the invitation. Your opponent takes the other side. Both browsers independently verify [one shared Quicknet draw](docs/ARCADE.md#two-player-coinflip). Duels require no wallet or sats.

At [Liquidity pool](https://coinflip.mutinynet.arkade.sh/pool), one transferable Arkade token represents shares of the treasury and four game vaults. Game payouts and retained fees affect every share. A [partial withdrawal](docs/TOKEN_VAULT.md#elastic-transactions) prices redeemed shares against the entire pool while games remain open. The treasury pays the portion it can cover and the wallet gets the other shares back.

The Arkade operator still controls the signing key and clock and must enforce the VM. Public randomness does not provide a unilateral Bitcoin exit or guarantee availability. Executor watches require an online operator and a compatible fee policy.

- [Try the Arcade on regtest](docs/REGTEST_BEACON.md)
- [Compare the six games, odds and exposure limits](docs/ARCADE.md)
- [Verify a draw or recover an order](docs/BEACON.md)
- [Understand shares, fees and liquidity recovery](docs/TOKEN_VAULT.md)

## Local preview

With Docker Compose and Node 22.13 through 26, run from the repository root.

```sh
npm ci --include=dev
npm run build:server
node scripts/beacon-local.mjs
```

Open [the local Arcade](http://127.0.0.1:49113/). The preview reuses or creates an isolated regtest operator and uses public drand relays for signed rounds.

With Chrome installed and the preview running, use `npm run test:arcade` for the six games, two funded deposits and withdrawals, public pool accounting and reload recovery. Use `npm run test:duel` for two browsers with a simulated relay outage. After the funded walkthrough, run `npm run test:guest-start` to check public reads with the app bundle held back. Use `npm run test:recent-plays` to check the feed against modified receipts while its verifier is stalled. [Regtest setup and funded tests](docs/REGTEST_BEACON.md)

After `npm run build:server`, run `npm run benchmark:mutinynet` with Chrome. It follows a funded wager on the [deployed Arcade](https://coinflip.mutinynet.arkade.sh/), selecting an active game or a recent receipt. Set `COINFLIP_BENCH_ORDER` to follow a specific public order transaction ID. If no live wager is available, the command exits with code 2.

The [live timeline](docs/BEACON.md#measuring-a-live-wager) uses indexed transactions and the committed drand round. On a completed receipt, select **Verify settlement** to check the ticket and payout against Arkade and see the indexed timeline. No wallet is needed. A pending wager has no settlement time. For a pending wager, open **Check wager with Arkade** to compare the ticket, its admission and the current vault output with indexed transactions. **Vault output and renewal** shows the expiry and the earliest renewal and fallback times. The schedule does not confirm that renewal or settlement has happened. Separate read-only guest checks measure the receipt lookup and pool page on desktop and a 390 px touch viewport with 4× CPU throttling. They never submit a wager or open a wallet.

## Install and build

npm workspaces and the root lockfile cover the client, library, server and tests.

```sh
npm ci --include=dev
npm run build
npm run contracts:check
npm run test:unit
npm run test:packages:unit
```

The public table reads odds, funding limits and delay rules from `arkade-coinflip/beacon-market` and schedules from the vault’s pinned Spellbook clock. For receipt checks, import `verifyFlipReceipt` from `arkade-coinflip/beacon-receipt`. A guest can see the table before loading the BLS verifier, wallet recovery tools or Lightning invoice decoder. The receipt and pool share a verified round for the same chain within the same tab. Each ticket, quoted payout and settlement still needs its own checks. The connected wallet loads the signing path in parallel with the network check and restores reserved inputs before enabling transactions.

The [Spellbook package](https://github.com/arkade-os/ts-sdk/blob/07b40cbb944fb0130e6df13244560263f0085251/packages/spellbook/README.md) supplies the treasury and LP order contracts, token pricing, split and merge planning, multi-vault accounting, and drand clocks and proofs. CoinFlip defines the game covenant, odds, routing policy and wallet transactions.

The root lockfile pins the [local Spellbook package archive](vendor/arkade-os-spellbook-0.1.0-ad971104985a.tgz). This unpublished build comes from [Spellbook PR #1379](https://github.com/arkade-os/ts-sdk/pull/1379) at [07b40cbb](https://github.com/arkade-os/ts-sdk/commit/07b40cbb944fb0130e6df13244560263f0085251). npm installs the archive from this checkout. Its SHA-256 is `ad971104985ad8eaf7a81ac686357a696fcdd47f20e98fb0e10c5921d9d4fbea`. See the installed package's README at `node_modules/@arkade-os/spellbook/README.md` for its imports and compiler compatibility.

| Path | Responsibility |
| --- | --- |
| `contracts/` | Arcade covenant and its Spellbook imports |
| `vendor/` | Reusable Arkade sources and TypeScript helpers |
| `packages/lib/` | Compiled programs, transaction builders, game types and indexed recovery |
| `packages/server/` | Vault wallet, keeper, public API, admin console and SQLite state |
| `src/` | Vue Arcade, wallet drawer, deposit and share redemption flows |
| `packages/e2e/` | Package unit tests and funded regtest integration tests |

## Deployment and API

Deploy the root `Dockerfile` as a Dokploy Application with the repository's `master` branch as its source and Auto Deploy enabled. The image serves the SPA and public API on port `3000` and the admin console on port `3002`.

| Domain | Port | Access |
| --- | --- | --- |
| `coinflip.mutinynet.arkade.sh` | `3000` | Public HTTPS |
| `admin-coinflip.mutinynet.arkade.sh` | `3002` | HTTPS with Basic Auth on the entire host |

Use a single replica with stop-first updates and rollbacks. Keep the two HTTPS domains on their respective container ports. Do not publish host ports. Supply `ADMIN_BASIC_AUTH_B64` in the application's runtime environment. It is the base64 encoding of a single `username:bcrypt-hash` htpasswd line without its newline. Keep that value private. Authentication covers the entire admin listener. The server refuses to expose that listener off loopback without a valid entry. Set `ARK_SERVER_URL=https://mutinynet.arkade.sh` for MutinyNet. An operator must explicitly [provision Elastic](#open-a-new-pool) on an empty volume. After setup, set `REQUIRE_EXISTING_WALLET=1` to prevent creating a replacement wallet on a missing volume. A missing database or wallet keeps Elastic offline.

For delegated renewal, set both `BEACON_EXECUTOR_URL` and `BEACON_EXECUTOR_ADMIN_URL` in the server's runtime environment. Both must match the configured operator. Verify the treasury, four game vaults and pending liquidity orders have the expected renewal watches. The [operator console](docs/BEACON.md#keeping-a-draw-through-a-restart) also checks whether the current draw can be recovered from a locally stored signature after restart. [Renewal requirements and failure modes](docs/BEACON.md)

Mount a dedicated persistent volume at `/app/data`. Stop the previous service before running a new instance against the volume. Back up the entire volume, including the provisioning marker, wallet, treasury database, all four game journals and SQLite sidecars. Keep the same Arkade operator. If funded data is missing, restore the original volume. Deleting a database cannot close a vault or cancel a wager on Arkade.

The [standalone receipt verifier](docs/ARCADE.md#verify-draws-without-a-wallet) checks a drand draw and quoted payout in a worker. For a wager's actual settlement, use a connected wallet to replay the indexed transactions.

Open **Recent plays → Your wagers** with the same wallet and browser to recheck recent settlements. The browser keeps up to 12 completed wager IDs per wallet and network. The history view verifies each payment directly against Arkade and can work while the table API is offline.

The public API serves network configuration at `GET /api/network`, the treasury, four game vaults and recent results at `GET /api/beacon`, [pool performance](docs/ARCADE.md#pool-performance) at `GET /api/beacon/activity` and result lookup at `GET /api/beacon/receipts/:orderTxid`. The browser requests a routing hint at `POST /api/beacon/route` before signing and submits the completed wager to `POST /api/beacon/direct`. The following operations run on the [authenticated admin host](https://admin-coinflip.mutinynet.arkade.sh/).

| Admin route | Purpose |
| --- | --- |
| `POST /api/admin/provision` | Create the Elastic wallet on a fresh volume |
| `GET /api/admin/beacon` | Inspect bootstrap status and vault state |
| `POST /api/admin/beacon/bootstrap` | Create or resume Elastic with the reviewed terms |
| `POST /api/admin/beacon/scale` | Open or close a game vault, or restore automatic scaling |
| `POST /api/admin/beacon/resume` | Recheck eligibility before resuming paused admissions |
| `GET /api/wallet` | Read the seed wallet's addresses and balance |
| `POST /api/wallet/settle` | Settle a confirmed seed wallet deposit |

### Elastic on MutinyNet

The [games](https://coinflip.mutinynet.arkade.sh/), [liquidity page](https://coinflip.mutinynet.arkade.sh/pool) and `GET /api/beacon` use the [same activation](https://explorer.mutinynet.arkade.sh/tx/5d675f9787e83488f69dd95a233e6203ed175ca34d0c0901725ca89ca0aad3a2). Automatic scaling targets four open game vaults during play and two after ten quiet minutes, subject to available funds. Opening or closing a game vault moves equity within the pool and preserves all LP shares.

A delayed draw ties up one game vault. Other eligible vaults can keep taking wagers. Deposits and final retirement require parked games. A partial withdrawal needs five readable controls, available treasury cash and a working signer. An outage at the common operator or indexer can affect the entire pool.

### Replace a founder-owned test pool

On the authenticated console, close all four games and wait for pending orders and renewals to clear. The retirement review checks that the founder owns the entire supply in one spendable output. Confirm the reviewed heads and LP amount. The keeper must complete the fee-free withdrawal before the console can archive the verified burn and its bootstrap journal. This permanently ends the old series. Keep the same volume, run a new compatibility check, create the replacement, verify its activation and share ID, then update [the public pin](src/services/mutinynet.json) and explicitly resume automatic scaling. A retry uses the saved withdrawal until the index proves its outcome.

`GET /live` checks the HTTP listener. `GET /health` checks wallet readiness. Check the treasury, each game and their renewal watches separately before opening play. See [restart checks](docs/BEACON.md#checking-restart-readiness).

### Open a new pool

On an intentionally empty MutinyNet volume, set `REQUIRE_EXISTING_WALLET=0` and open the authenticated [Elastic console](https://admin-coinflip.mutinynet.arkade.sh/). Select **Create Elastic wallet**, then wait for **Create Elastic pool**. If the wallet already exists, resume setup with its original data.

1. Check the network and choose the initial equity. Allow another 1,980 sats for the treasury, four game controls and founder share output. At 1% edge and 20% exposure, a 500-sat single-ball Lottery ticket needs 155,900 sats in the selected vault. With the treasury and four vaults funded equally, that takes 779,500 sats of starting equity.
2. Send fresh, asset-free coins to the operator wallet. On MutinyNet, select **Copy Arkade address**, open the [MutinyNet faucet](https://faucet.mutinynet.com/), choose **Arkade**, paste the address and request the remaining amount shown in the console. Return to the console and select **Refresh status** before requesting more. If you used the boarding address, wait for confirmation and select **Settle confirmed deposit**.
3. On MutinyNet, select **Run drand evmnet (BN254) check** and confirm the 1,000-sat test from the operator wallet. After the indexed return, the console automatically uses the verified check. [Check recovery](docs/BEACON.md#mutinynet-compatibility-check)
4. Select **Review terms** and check the fees before selecting **Fund pool**. Bootstrap locks the asset IDs, exposure limit and payout terms for the lifetime of the vault. An interrupted setup must resume with the original terms. Never fund a replacement wallet to resume an existing vault.
5. Match the activation transaction to the indexed outputs and pin `activations.elastic` and `shareAssets.elastic` in `src/services/mutinynet.json` before opening the public table. Verify the treasury, all four game vaults and their renewal watches. Use **Open vault** or **Close vault** for manual capacity changes. **Resume automatic scaling** restores the traffic-based policy.

Run `npm run test:pool-setup` to check the operator flow in Chrome with intercepted requests and a simulated faucet page. [Bootstrap request and liquidity terms](docs/TOKEN_VAULT.md)
