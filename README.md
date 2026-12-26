# ink-sniper

Sniper bot for [Hookit](https://www.hookit.fun) launches on Ink (chain 57073). It watches Hookit's v3 factories, buys the
ETH-paired coins that pass your filters, then sells on take profit, stop loss, trailing stop or max hold time.
Same dashboard as pons-sniper and ely-sniper.

```bash
npm install
npm start          # dashboard at http://127.0.0.1:3030
npm run sniper     # dry run without the dashboard (add -- --execute to trade)
npm test           # rules
npm run latency    # delay from a new block to signed transactions, on the real chain, sends nothing
npm run test:fork  # full buy and sell cycle on a local copy of Ink (needs anvil, see tools/fork-e2e.ts)
```

- Most coins open with an anti-snipe tax (often 90%) that fades to zero. The bot measures the real fee from the pool on
  every check and waits until the extra is at most `maxSnipeTaxPercent`.
- Up to three wallets buy together, each with its own amount in $ or ETH (`amountUnit`, `buyAmounts`, `activeWallets`).
  `maxTotalSpend` covers all wallets. $ amounts use the ETH price Hookit keeps on chain.
- Low delay: launches and blocks arrive over WebSocket (polling is the backup), one request prices all wallets as of the
  next block, signing needs no network, and each transaction goes to every endpoint at once.
- Wallets that hold the same coin share one profit and one stop, so they sell together. Hookit refuses a sale in the
  same block as the purchase, so the earliest exit is one block later.
- Not traded: coins paired with something other than ETH, Hookit's "open rail" (hooks written by outside builders),
  Classic bonding-curve coins and coins of the older factories.
- An empty `allowedDeployers` buys every new coin that passes the other filters.
- `sniper-config.json` holds the key and is git-ignored.

Trading new launches is high risk.
