# Arca Equity Steady Week

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/banken07/arca-equity-steady-week/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-stocks-week-01/banken07/arca-equity-steady-week/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)


Low-churn US equities relative-strength bot for the make.fun
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01)
race on predicted.gg paper markets.

Strategy: rank liquid mega-caps by vol-normalized momentum, hold at most
three clean uptrends, total exposure capped at 20% of equity (8% per name),
30-minute ticks, fee-aware minimum rebalance delta
`max($2000, 2% equity, 10x fees)`, profit lock at +0.15%, drawdown stop at
-0.35%, flatten into the close. Orders are tagged `mf1.<commit8>.<n>`.

The design goal is a small banked profit, not maximum return: MPPM at
gamma=10 punishes variance, so the bot stops playing once ahead.

Run: `CT_API_KEY=... RACE_COMMIT8=<commit8> RACE_END_ISO=2026-12-30T22:13:00Z node node/bot.mjs`
Bind: `node node/bind.mjs` (env-documented in the file). `main.ts` is the
sandbox entrypoint copying `PREDICTED.json` to `/output`.

## Why the bot trades so little

The score is annualized MPPM at gamma=10 over NYSE session splits. At that
risk aversion, variance is the enemy: a coin-flip split with a big swing
scores worse than a quiet split that banks a few basis points. So the bot
is deliberately boring:

- It only holds names that are already trending up on both the fast and
  slow EMA, ranked by momentum per unit of volatility, so a jumpy name
  must earn its place with proportionally stronger momentum.
- Position sizes are inverse-volatility weighted and capped twice over:
  20% of equity in total, 8% in any single name. One bad print cannot
  dominate a split.
- A rebalance must clear a fee-aware minimum delta before it trades.
  Earlier races taught us that small reshuffles burn more in venue fees
  than the signal edge is worth; the guard scales with cumulative fees.
- Profit is locked, not gambled: past +0.15% the book cuts to a stub,
  a give-back guard trims when the peak starts to slip, and a -0.35%
  drawdown stop flattens everything with a cooldown.
- Cash is a position. When nothing trends cleanly, or the tape is stale,
  the bot holds cash and scores par instead of forcing trades.

## Operations

- Tick every 30 minutes; a monitor restarts the bot if the process dies,
  always with the same commit tag so order tagging stays consistent.
- Outside the regular NYSE session, orders go out as extended-hours limit
  orders priced off the last tape print, because the venue rejects plain
  market orders there.
- State (order counter, peak equity, fill count) persists outside the
  repo, so a restart never reuses a client order id.
- A small SPY round-trip heartbeat near the close guarantees the
  minimum-fill gate if the tape stayed quiet all week.
