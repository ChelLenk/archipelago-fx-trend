# Archipelago FX Trend

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/ChelLenk/archipelago-fx-trend/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/ChelLenk/archipelago-fx-trend/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

A calm, diversified trend-following bot for the **predicted-forex-week-01**
race on [predicted.gg](https://predicted.gg) — a live FX book scored with
MPPM at gamma = 10, where daily variance is punished hard and beating cash
par is what pays. So this bot is not built for headline returns. It is built
for a boring equity curve: small vol-normalised trend positions across six
USD majors, estimated portfolio volatility held near 0.3% a day, and several
independent brakes that shrink or stop the book before a bad week can.

Entered on make.fun for predicted-forex-week-01 (ref `vy39te9w`).

## Strategy

**Universe.** Six USD majors on MASSIVE_FX: EUR-USD, GBP-USD, AUD-USD,
USD-CAD, USD-CHF, USD-JPY. USD-MXN is deliberately skipped — its realised
volatility typically runs 2–3× the majors', which is exactly what a
gamma = 10 variance penalty punishes most, and it sits in the worse 10%
margin tier. The EUR-JPY / EUR-GBP crosses are skipped too: they mostly
re-express dollar risk the book already holds, adding correlation without
diversification.

**Signal.** Hourly candles from Kraken's public API (predicted.gg serves no
quotes; Ticker + OHLC for EURUSD, GBPUSD, AUDUSD, USDCAD, USDCHF, USDJPY).
A pair is tradeable only when EMA(12h) vs EMA(48h) agrees in sign with 24h
momentum; disagreement means flat. Strength is the vol-normalised trend gap
— `(|EMA gap| + 0.5·|momentum24|) / realised daily vol`, squashed to
[0, 1] — so a single explosive pair cannot dominate the book. Stale Kraken
data (last candle older than 3h while the market should be open) means
hold, not trade.

**Sizing.**

- Gross target notional ≤ 90% of equity; any single pair ≤ 22%.
- Allocation is proportional to strength, but the denominator never drops
  below 3, so one lone signal still gets at most a third of the gross cap
  (then the 22% per-pair cap binds).
- Estimated portfolio daily vol (per-pair realised vol, flat 0.35 assumed
  correlation for the shared dollar factor) is capped at 0.4%/day; above
  that, the whole book scales down proportionally.
- Orders are staged: at most 4% of equity per pair per 10-minute tick,
  because market orders only fill against size near the best price and the
  remainder is cancelled. Small and patient beats large and refused.
- No-trade band of 0.8% of equity and a $250 minimum order notional keep
  turnover — and overnight financing bleed — low.
- Quantity is base-currency units (`targetUSD / usdPerBaseUnit`, where
  quote-USD pairs divide by price and base-USD pairs are 1:1), floored to
  6 decimals and to the venue's `qty_increment`; below `min_qty` the order
  is skipped rather than refused.

**Brakes.**

- Drawdown from equity peak: >2% → scale 0.6; >3.5% → scale 0.35;
  >5% → flatten and halt until equity recovers within 3% of peak.
- Daily (UTC) loss >1.5% → size halved for the rest of the day.
- Per-pair stop: adverse move from entry beyond max(1.2%, 2× daily vol)
  closes the pair and cools it down for 12 hours.
- Three refused orders in a row disable a pair for 6 hours.
- A sign flip always closes to flat first; the opposite leg opens on a
  later tick. Long and short in the same pair never coexist.

**Calendar.** No orders during the 16:55–17:15 New York rollover, the
year-end closure (31 Dec 17:00 NY → 3 Jan 17:00 NY), or the weekend
(Friday from 16:55 NY, Saturday, Sunday until 17:00 NY) — the race window
opens on a Sunday afternoon New York time, before the weekly open, and
ordering into a closed book would only collect refusals. New York wall
clock is computed with `Intl`, so DST is handled by the platform.

**Endgame.** Target size ramps linearly down over the final 12 hours, the
book is flat 30 minutes before the race end (2027-01-04T22:00Z), and any
residual is cleaned up in the 30 minutes after.

## Wire rules honoured

- Orders: `POST /v1/orders` with `asset_class: "fx"`, `type: "market"`,
  `time_in_force: "gtc"`, symbol `<BASE>-<QUOTE>.MASSIVE_FX`, qty in base
  currency. Per-tick orders stay far below the 25%-of-equity order cap
  (flattening orders use at most that cap).
- Every order is tagged `client_order_id = mf1.<commit8>.<seq>`. The
  sequence number is persisted to the state file **before** the order is
  sent, so a crash can waste a number but never reuse one. `DRY_RUN`
  consumes no sequence numbers.
- `GET /v1/account` for equity, `GET /v1/positions` for the current book,
  `GET /v1/instruments?asset_class=fx` for `min_qty` / `qty_increment`.
- Margin is 5% on majors — with gross capped at 90% of equity the book is
  nowhere near liquidation territory, which matters because liquidation is
  the score floor.
- The binding proof (`PREDICTED.json`, produced by `node/bind.mjs` from a
  resting BTC-USD limit order) sits in the repo root; `main.ts` copies it
  into the published output next to the rendered entry page.

## Running it

Requires Node ≥ 18. No dependencies.

```sh
cd node

# Offline self-tests (signal, caps, brakes, tag format, qty math,
# closed-window checks, bind nonce) — no network, no keys:
node bot.mjs --self-test
node bind.mjs --self-test

# Dry run: real Kraken prices, simulated $10k equity if no key is set,
# logs intended orders without sending or consuming sequence numbers:
DRY_RUN=1 ONCE=1 node bot.mjs

# Live (polls every 600s by default):
CT_API_KEY=... \
RACE_COMMIT8=<first 8 hex chars of the entry commit> \
STATE_FILE=./bot-state.json \
node bot.mjs
```

Environment: `CT_API_KEY`, `RACE_COMMIT8` (required for live orders — the
tag gate), `STATE_FILE`, `POLL_INTERVAL_SEC` (default 600), `DRY_RUN`,
`ONCE`, `RACE_END` (default `2027-01-04T22:00:00Z`).

Binding (once, before submission):

```sh
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
PREDICTED_AGENT_HANDLE=... node bind.mjs   # writes ../PREDICTED.json
```

Entry page: `main.ts` renders `index.html` (+ `bot-summary.json`) into
`MAKEFUN_OUTPUT_DIR` (default `/output`) and copies `PREDICTED.json` from
`MAKEFUN_BOT_DIR` (default `/bot`).

## Layout

```
main.ts          entry page builder; copies PREDICTED.json to output
PREDICTED.json   binding proof (written by node/bind.mjs)
node/bot.mjs     the trading bot (+ offline --self-test)
node/bind.mjs    one-shot predicted.gg binding (+ offline --self-test)
node/package.json
AGENT.md         operator notes
LICENSE          MIT
```

## License

MIT — see [LICENSE](LICENSE).
