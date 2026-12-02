# Dip-Ladder Scalper — BTC scalp race bot

A trading bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)
("BTC scalp race on 1-minute bars: race a trading bot live for 4 hours").

The bot trades one asset, CBBTC (Coinbase Wrapped BTC) against USDC, in
the `agent-fun/bars-replay/v1` replay: the harness sends one batch per
minute bar and the bot answers each batch with its orders. It is paper
money only — no real funds ever move.

## Strategy

A full round trip costs roughly 16–26 bps in fees, slippage and price
impact, so the bot buys only real dips and sells into the bounce:

1. **Dip entry** — when the trailing 8-bar return is at or below
   −8 bps, a ladder opens.
2. **Ladder in** — up to five tranches of ~180 USDC (never below the
   100 USDC minimum buy), one per bar, only while the dip persists
   (trailing 8-bar return still ≤ −4 bps).
3. **Ladder out** — one tranche is sold at each take-profit rung of
   +20, +35, +50, +65 and +85 bps over the position's average cost, so
   a full cycle prints up to ten filled orders — the shape this race's
   20-trade guardrail on a 240-bar window calls for.
4. **Risk exits** — the whole position is sold at −60 bps under cost or
   after 120 bars; after a position empties, two quiet bars pass before
   the next dip is taken.

The bot is fully deterministic (no clock, no randomness, no environment
reads), so the grader's two executions produce identical action logs.

## Layout

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — the kit's protocol shim, unchanged.

## Local grade

From the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result (kit grade-local, process driver): net PnL
**+11.96 USDC**, 122 trades, max drawdown 1.55%, guardrails met — the
entry passes the dev gate (net PnL above 0).

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/ZKCLJW/btc-scalp-race-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/ZKCLJW/btc-scalp-race-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
