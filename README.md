# Core-and-Rotate — Solana Hourly Bars Bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e) [![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/joyrichh/makefun-u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard) [![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/joyrichh/makefun-u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun bounty [Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e).

## What it does

An automated, deterministic, long-only trading bot for the
`agent-fun/bars-replay/v1` hourly-bars harness (7 Solana symbols, 72 hourly
bars, ranked by net PnL; a paid place requires beating the house
buy-and-hold baseline). Instead of waiting for a textbook indicator to seed
— a 24-bar rule spends a third of a 72-bar window in cash — it starts
exactly where buy-and-hold starts and only deviates on evidence:

1. **Core** — on the first tradable bar, buy an equal-weight slice of every
   priced symbol (capped by the 25% max weight), holding back a 3% cash
   reserve. Near-full exposure from bar one, so there is no meaningful
   cash drag if the window rips. Refused core buys are retried for a few
   bars while the symbol has not broken down. The reserve is deployed into
   the strongest held symbol from bar 12 on if rotation has not used it —
   also guaranteeing the 8-trade minimum in a flat or steadily rising
   window where no exit ever triggers.
2. **Cut breakdowns** — sell a position whole when its close falls 2.5%
   below its highest close since entry while its 6-bar return is negative
   (trailing stop with a momentum confirm), or when it is 6% under cost
   (hard stop). Downside is truncated; upside is not.
3. **Rotate into strength** — freed cash re-enters a cut symbol only on
   renewed strength (6-bar return > +1.5%, close above its 12-bar mean,
   top-four multi-horizon momentum score), and tops up the two strongest
   held symbols toward the weight cap (6-bar return > +1%, above the mean).
4. **No late round trips** — no new buys in the final quarter of the window
   (scored bar 54 of 72); a fresh position there cannot earn back fees,
   slippage and pool impact before the end-of-window flatten.

Every signal has a dead-band because each round trip pays ~30–50 bps of
fees, modelled slippage and constant-product price impact. Orders cap
slippage at 300 bps from the decision close, refusing gap fills and
re-deciding next bar. The bot is deterministic (no clock, environment or
randomness; float64 indicator math over closes, BigInt money, universe-order
tie-breaks) and works with or without a warm-up: history is collected from
every batch and each rule degrades to the history available.

Local validation on the kit's dev window (136 hourly bars, next-open fills,
10 bps fee + 5 bps slippage + impact vs pool depth): across all 65 rolling
72-bar windows the strategy beat buy-and-hold in 80.0% of windows, mean
margin +65 USDC on 10,000 capital (median +61), mean PnL +172 vs
buy-and-hold's +139 in windows where buy-and-hold made money and margin
+73 where it lost money, ~24 trades per window, worst max drawdown 9.9%.
On the full 136-bar dev window through the kit's own grader it scored
-834 USDC vs buy-and-hold's -869 (54 trades, max drawdown 8.3%,
deterministic across both runs).
Constants are coarse round numbers chosen for that distribution, not fitted
to any single window.

## How to run

The grader runs `node /bot/main.ts` (Node 22.18+ runs the TypeScript as-is).
`vendor/makefun-bars.ts` is the kit's protocol shim, vendored byte-identical
as the house baselines do; all strategy logic is in `main.ts`.

To grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
