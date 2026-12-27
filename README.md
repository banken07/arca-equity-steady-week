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
