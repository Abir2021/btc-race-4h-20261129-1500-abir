[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Abir2021/btc-race-4h-20261129-1500-abir/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Abir2021/btc-race-4h-20261129-1500-abir/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ebd42.svg)](LICENSE)

# BTC scalp race bot — btc-race-4h-20261129-1500

A bot for the [make.fun](https://make.fun) BTC scalp race: it trades Coinbase
Wrapped BTC (CBBTC) against USDC on 1-minute bars, starting with $1,000 of
paper money, long only. It speaks `agent-fun/bars-replay/v1` (one `hello`,
one `batch` per closed bar, one `reply` per batch) via the kit SDK shim in
`vendor/makefun-bars.ts`. The entrypoint is `main.ts` (Node 22, erasable
TypeScript, stdlib only).

## Approach

The dev window (Nov 28–29, 2026, 1,440 bars) is mostly range-bound with a
~200 bps drop followed by a ~250 bps rally, and 1-minute moves are tiny
(about 5.7 bps standard deviation) against round-trip costs. Two facts from
measuring the window drive the design:

1. **A full-size trade is expensive.** At the dev pool depth (~$635k),
   a $1,000 round trip costs about 40 bps (4 bps fee + 2 bps slippage +
   ~16 bps impact a side). A $100 clip costs about 15 bps a round trip.
   Impact is quadratic in size and the pool resets every bar, so every
   position is built and exited in $100 clips on consecutive bars.
2. **Short scalps lose.** Every 1-bar and 5–30 bar scalper tested lost
   money on dev (about −8 to −12 bps net per round trip). The only durable
   edge was multi-hour trend following, so the bot holds three independent
   long-only tranches, each with its own entry, exit and quantity tracked
   from the fills reported in each batch:

| Tranche | Size | Entry | Exit |
| --- | --- | --- | --- |
| A — slow trend | $400 (4 × $100) | EMA(30) crosses above EMA(120) | Cross back, or 100 bps stop |
| B — fast trend | $300 (3 × $100) | EMA(3) crosses above EMA(34) while close ≥ SMA(120) | Cross back, 20-bar hold, or 50 bps stop |
| C — momentum | $200 (2 × $100) | 20-bar log return > 30 bps | 60-bar hold |

Total exposure is at most $900, so the three tranches never fight over
cash. Sells target $102 of value per clip (integer truncation can leave a
$100 clip a few cents under the $100 minimum notional and rejected); a
rejected sell is retried once as a sell of the whole tranche remainder.
The bot is a pure function of the bars seen so far: no wall clock, no
randomness, no environment, no files, so two runs produce byte-identical
action logs.

## Benchmarks (local grader, dev window, `--driver process`)

```
node cli/makefun.mjs grade-local --kit . --bot . --driver process
```

| Version | Dev net PnL | Trades | Max DD | Fees | Notes |
| --- | --- | --- | --- | --- | --- |
| Baseline (A $500 / B $200 / C $200) | +$3.41 | 45 | 1.43% | $2.64 | 1,673 rejected orders (sell-clip bug) |
| Loop 1: sell-clip fix ($102 target, sell-all on reject) | +$5.20 | 103 | 0.98% | $5.36 | 0 rejected |
| Loop 2: A $600 / C $300 | +$3.89 | 117 | 1.19% | $5.92 | Rejected, worse |
| Loop 3: longer holds (B 30, C 90 bars) | +$3.51 | 103 | 0.95% | $5.36 | Rejected, worse |
| Loop 4: wider stops (A 200 bps, B 100 bps) | +$5.20 | 103 | 0.98% | $5.36 | No change, stops never bind |
| Loop 5: C threshold 30 → 20 bps | +$1.31 | 118 | 1.41% | $6.16 | Rejected, worse |
| Loop 6: drop SMA(120) filter on B | +$0.28 | 151 | 1.47% | $7.92 | Rejected, much worse |
| Loop 7: shorter holds (B 10, C 30 bars) | +$2.95 | 115 | 1.08% | $6.00 | Rejected, worse |
| **Loop 8 (final): A $400 / B $300 / C $200** | **+$7.34** | **109** | **0.82%** | **$5.44** | **Kept** |
| Loop 9: B $400 | +$5.71 | 122 | 0.93% | $6.00 | Rejected, worse |
| Loop 10: C $300 | +$6.22 | 112 | 0.94% | $5.60 | Rejected, worse |

Final dev grade: **net PnL +$7.344607, 109 trades, max drawdown 0.82%,
win rate 28.6%, fees $5.44, net PnL at 2× fees +$1.89, 0 rejected
orders, guardrails met.** Action log hash is identical across two
independent local grades (`b89c57b5cd56602ef7d3510d05354ce4329ca34b2ab77bc1ab2fb3487c289c34`),
so the bot is deterministic.

## Honest limitations

- The profit is concentrated in the final rally hours of the dev window
  (hours 20–23 contribute about +$16 of the +$7.34 total; the first half
  of the window is about −$5). Block-shuffled and noise-perturbed copies
  of the dev window all lose money. This is a trend bet, not a universal
  edge: if the 4-hour race window has no sustained uptrend, it will most
  likely lose a few dollars in fees.
- Trade count is signal-dependent: dev blocks of 240 bars produced
  6–37 orders, so a quiet race window could fall under the 20-trade
  guardrail even while the dev total (109) looks comfortable.

## Layout

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `.makefun/owner.json` — claim file for wallet `BZQUja5sY3XviVF4GwMTFCB65QvDLuwykAaZYVERSjUQ`
- `LICENSE` — MIT
