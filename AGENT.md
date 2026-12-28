# Archipelago FX Trend — operator notes

Entry for make.fun `predicted-forex-week-01` (predicted.gg live FX race,
MPPM gamma = 10, race window 2026-12-27T18:38Z → 2027-01-04T22:00Z).

## Pieces

- `node/bot.mjs` — the bot. Polls every 600s, Kraken public prices,
  predicted.gg orders tagged `mf1.<commit8>.<seq>`.
- `node/bind.mjs` — one-shot binding; writes `PREDICTED.json` (repo root).
- `main.ts` — renders the entry page and copies `PREDICTED.json` to output.

## Before going live

1. Run both self-tests: `node node/bot.mjs --self-test` and
   `node node/bind.mjs --self-test`.
2. Dry-run one tick: `DRY_RUN=1 ONCE=1 node node/bot.mjs`.
3. Set `CT_API_KEY` and `RACE_COMMIT8` (first 8 hex of the submitted
   commit — orders are refused locally without it, by design).
4. Keep `STATE_FILE` on durable disk: it holds the order sequence, equity
   peak, halt/cooldown/refusal state. Losing it resets the sequence and
   the drawdown brake's memory.

## Watch-outs

- Market is closed at race open (Sunday afternoon NY); first possible
  fills are after Sunday 17:00 NY. Weekend/rollover/year-end windows are
  skipped automatically — a quiet log there is correct, not a stall.
- Year-end closure 31 Dec 17:00 NY → 3 Jan 17:00 NY: positions ride
  untouched; financing still accrues.
- Gate needs ≥10 in-window FX fills and ≥80% of orders tagged
  `mf1.<commit8>.<n>`; the BTC-USD bind order does not count as a fill.
- Endgame is automatic: ramp-down from T-12h, flat at T-30m, residual
  cleanup until T+30m, then the process exits.
- Never edit `bot-state.json` seq backwards; never run two instances
  against the same state file.
