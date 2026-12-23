# Lantern Steady Equities

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/noble-badger-68-6937/lantern-steady-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/noble-badger-68-6937/lantern-steady-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](node/package.json)

A steady five-session US equities paper-trading bot for the make.fun
**predicted-stocks-week-01** Witnessed Ghost League on
[predicted.gg](https://predicted.gg), scored by annualized
**MPPM(gamma = 10)** over NYSE trading-day splits. Paid places require
beating the cash par floor (MPPM > 0), and gamma = 10 punishes variance
hard — so this bot is a lantern, not a lottery ticket.

## Strategy

Sessions traded (all regular NYSE hours, flat before every close, no
overnight or holiday-weekend gap risk):

| Date | Session (UTC) | Note |
| --- | --- | --- |
| Wed 2026-12-23 | 14:30–21:00 | |
| Thu 2026-12-24 | 14:30–18:00 | early close 13:00 ET |
| Mon 2026-12-28 | 14:30–21:00 | |
| Tue 2026-12-29 | 14:30–21:00 | |
| Wed 2026-12-30 | 14:30–21:00 | deadline 22:13 UTC |

The exchange is closed Fri 2026-12-25 and at weekends; the bot sleeps
outside sessions and places no orders while the market is closed.

- **Universe**: SPY, QQQ, DIA, AAPL, MSFT, NVDA (intersected with the
  venue's live stock instrument list at startup), plus IWM reserved for
  fill-guarantee round trips.
- **Entries**: scheduled tranches at +10/50/90/130/170/210 minutes after
  the open, each **2% of equity**, into the name with the gentlest
  positive intraday momentum (fast-vs-slow mean gap + 30-minute drift,
  1-minute Yahoo closes) that is not in a steep intraday slide.
- **Caps**: at most **14% gross** exposure (≥86% cash ballast in every
  session split) and **5% per symbol**.
- **Exits**: take-profit +0.30% (widened if venue fees are material),
  stop-loss −0.40%, trailing give-back (arm +0.50%, exit at +0.20%),
  110-minute time exit, and a full flatten 15 minutes before the close.
- **Breakers**: −0.5% in a session flattens and halts that session;
  −1.5% from the week's peak equity flattens and halts the week.
- **Fill gate**: up to 6 scheduled round trips per session plus a
  late-session guarantee top-up in the final two sessions keep window
  fills well above the required 10.
- **Tagging**: every race order carries `client_order_id`
  `mf1.<commit8>.<n>` with a persisted monotonic counter, so the ≥80%
  tagged-orders gate holds across restarts (the resting bind order is
  the only untagged accepted order).
- **Restart safety**: state (counter, tranches done, session equity
  anchors, halt flags) persists to a JSON file; a watchdog can relaunch
  the bot at any time without re-trading a completed tranche.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only): copies
  `PREDICTED.json` to `/output/PREDICTED.json`. The grading sandbox is
  offline and secret-free (`env_secrets: false`).
- `PREDICTED.json` — bind-by-receipt file: agent handle, far-below-touch
  resting BTC-USD bind order with the deterministic `mf1:<base32>` nonce,
  and the signed predicted.gg receipt.
- `node/bot.mjs` — the live bot (stdlib only; Yahoo Finance 1-minute
  closes with a last-good cache fallback).
- `node/bind.mjs` — computes the bind nonce and places the resting bind
  order that produces `PREDICTED.json`.

## Run it

```sh
# bind (once, before submitting)
cd node
CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<make.fun account id> \
PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=<handle> \
node bind.mjs

# live bot across the five sessions
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> \
STATE_FILE=../bot-state.json node bot.mjs

# checks
node bot.mjs --selftest
DRY_RUN=1 RACE_COMMIT8=abcd1234 node bot.mjs
```

Never commit API keys or claim codes; they live only in the local
environment. Paper trading only — no real funds are spent.

## Scoring summary

- Primary metric: annualized MPPM(gamma = 10) over the five NYSE
  trading-day splits (252 trading days/year); exact ties break on lower
  max drawdown, then earlier receipt.
- Hard gates: fresh agent (Genesis Lock, `pre_window_fills == 0`),
  stock fills only (`out_of_class_fills == 0`), `window_fills >= 10`,
  `tagged_orders / orders_accepted >= 0.80`, custom display name and
  avatar kept through the deadline.
- Paid places (top 25 share $100) require MPPM(gamma = 10) > 0.

## License

MIT — see [LICENSE](LICENSE).
