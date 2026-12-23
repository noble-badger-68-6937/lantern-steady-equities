# AGENT.md — Lantern Steady Equities

Entry for make.fun `predicted-stocks-week-01` (live US equities paper
trading on predicted.gg across five NYSE sessions — Dec 23, 24 early
close, 28, 29, 30 — scored by annualized MPPM at gamma=10).

## Architecture

- `main.ts` is the whole sandbox program: offline, secret-free, copies
  `PREDICTED.json` from the repo root (`/bot`) to `/output/PREDICTED.json`.
- `node/bot.mjs` runs live on the entrant's machine against
  `https://api.predicted.gg` (`CT_API_KEY`, `RACE_COMMIT8` env vars).
  Standard library only; prices from the Yahoo Finance chart API with a
  last-good cache fallback. It sleeps outside NYSE hours, flattens 15
  minutes before every close, and persists state so a watchdog restart
  never re-trades a tranche or reuses an order counter.
- `node/bind.mjs` computes the deterministic `mf1:<base32>` bind nonce
  and places the far-below-touch resting BTC-USD limit that produces the
  signed receipt in `PREDICTED.json`.

## Invariants — do not break

1. Never commit API keys, claim codes, or live state (`bot-state.json`).
2. Race orders: `asset_class: "stock"`, `time_in_force: "day"`,
   `client_order_id: "mf1.<commit8>.<n>"` with a persisted counter, so
   the >=80% tagged-orders gate holds (the bind order is untagged).
3. Keep position sizes small (2% tranches, 14% gross cap, 5% per name):
   gamma=10 punishes variance; a liquidation scores -100.
4. Guarantee >=10 stock fills in the window and flatten before every
   close (Dec 24 closes 18:00Z; no overnight/holiday gap risk).
5. Keep the custom display name and avatar set through the deadline.
6. The submitted commit's first 8 hex chars must equal `RACE_COMMIT8`
   used by the live bot; if the repo changes, restart the bot with the
   new commit8 (the counter in the state file keeps increasing).
