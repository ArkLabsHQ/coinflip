# Arcade demo

Run the [local regtest preview](docs/REGTEST_BEACON.md) and open [the Arcade](http://127.0.0.1:49113/).

1. Try Slots in **Practice**, then switch to Dice and choose a different win threshold. All six games use a live drand evmnet draw without a wallet. Open the numbered link beside the result to inspect the proof.
2. Open **Wallet**, create a separate regtest wallet and fund it with the local faucet. Wait for the confirmed deposit to settle.
3. Select **Live**, choose a game and place a ticket. Switch to another game in Practice while the live ticket waits for its drand draw.
4. Choose **View result** when the ticket settles. The lobby restores the original stake and selection. Copy the transaction ID from the receipt, reload and look it up in **Recent plays**.
5. Open **Liquidity pool**, deposit into the vault and review the shares received. Withdraw one share lot and check the reviewed and settled amounts.

Run `npm run test:arcade` with that preview open to exercise the full flow in a disposable browser wallet. Run `npm run test:arcade:draws` to check practice while the table API is delayed.
