# sol-dec26b-20261226

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/dxiao0438-prog/sol-dec26b-20261226/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/dxiao0438-prog/sol-dec26b-20261226/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic hourly Solana trading bot for the make.fun
`agent-fun/bars-replay/v1` replay: long only across FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, speaking the line protocol on stdin/stdout
through the vendored SDK in `vendor/makefun-bars.ts`. No network, no clock,
no randomness — two runs produce byte-identical action logs.

## Strategy

Cross-sectional dip-buying with contrarian exposure:

- Every 8 hours (after 6 bars of history; warm-up bars count) the universe
  is ranked by a reversal score: trailing 6/12/24h falls and distance
  below the 24h mean rank highest, with a small bonus for a stabilising
  last 2h and a penalty for thin pool depth, since price impact at this
  size varies roughly 5x across the universe.
- The top 5 are held at equal target weight (never above the 25% cap).
  Total exposure is 75% at a flat market, rises toward 100% after
  market-wide dips and falls toward 25% into mild extensions — but a
  confirmed strong uptrend floors exposure at 90% instead of fading it.
- Positions exit whole at +2% over cost (banking the bounce) or −8%
  (hard stop). Otherwise a held name is only trimmed when far above
  target; never sold merely for dropping out of the top 5, because the
  fee + slippage + impact round trip (~0.4–0.6%) eats rank-churn alive.
- Sells decided at a rebalance fund the buys one bar later, never in the
  same reply; a pending target is dropped if exits fire in between, so
  the bot never buys a stale dip list at bounce prices.
- A guardrail fallback places small buys if almost nothing has filled by
  hour 48, so the minimum-trades bar is met with real fills.

Parameters were chosen on the dev window, its mirror image (a rising
market), and rolling 72h sub-windows, favouring settings that were
robust across all three over settings that merely maximised the dev score.

## Local result (dev window)

`grade-local` (process driver) on the published dev kit:

- Net PnL **+234.70 USDC** on 10,000 USDC capital (buy-and-hold baseline:
  −869.34 USDC on the same window)
- 35 trades over 7 symbols, win rate 0.65, max drawdown 5.02%
- Guardrails met (≥8 trades, drawdown ≤25%); 0 rejected orders
- Two executions reproduced byte for byte (deterministic)

The final window is unseen; past replay performance does not guarantee
the final result.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

To grade it the way the server does, from the unpacked competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
