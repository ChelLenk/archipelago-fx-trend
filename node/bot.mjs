// Archipelago FX Trend — a steady, low-turnover FX trend bot for predicted.gg.
//
// Design notes (authored for predicted-forex-week-01):
// - Scoring punishes daily variance hard (MPPM, gamma=10), so this bot aims
//   for a calm equity curve: diversified USD majors, modest gross exposure,
//   slow signal, small staged market orders, and several independent brakes.
// - predicted.gg serves no quotes, so prices come from Kraken's public API
//   (hourly OHLC for the signal, ticker for the latest price).
// - Every live order carries client_order_id "mf1.<commit8>.<seq>" where seq
//   is persisted to the state file BEFORE the order is sent, so a crash can
//   never reuse a sequence number.
// - DRY_RUN=1 logs intended orders without sending and without consuming seq.
//
// Env: CT_API_KEY, RACE_COMMIT8, STATE_FILE, POLL_INTERVAL_SEC (default 600),
//      DRY_RUN, ONCE, RACE_END (default 2027-01-04T22:00:00Z).

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

const API_BASE = "https://api.predicted.gg";
const KRAKEN_BASE = "https://api.kraken.com/0/public";

// Universe: six USD majors on MASSIVE_FX. USD-MXN is deliberately skipped:
// its realised vol is typically 2-3x the majors', which is exactly what a
// gamma=10 variance penalty punishes, and the 10% margin tier is worse.
// Crosses (EUR-JPY, EUR-GBP) are skipped too: they mostly re-express USD
// risk we already hold, adding correlation without diversification.
export const PAIRS = [
  { symbol: "EUR-USD.MASSIVE_FX", kraken: "EURUSD", base: "EUR", quote: "USD" },
  { symbol: "GBP-USD.MASSIVE_FX", kraken: "GBPUSD", base: "GBP", quote: "USD" },
  { symbol: "AUD-USD.MASSIVE_FX", kraken: "AUDUSD", base: "AUD", quote: "USD" },
  { symbol: "USD-CAD.MASSIVE_FX", kraken: "USDCAD", base: "USD", quote: "CAD" },
  { symbol: "USD-CHF.MASSIVE_FX", kraken: "USDCHF", base: "USD", quote: "CHF" },
  { symbol: "USD-JPY.MASSIVE_FX", kraken: "USDJPY", base: "USD", quote: "JPY" },
];

export const LIMITS = {
  grossCap: 0.9, // sum |target notional| <= 90% of equity
  perPairCap: 0.22, // per-pair |target| <= 22% of equity
  tickCap: 0.04, // per-tick order notional <= 4% of equity (fills are size-limited)
  flattenCap: 0.25, // flattening orders may use the venue max: 25% of equity
  noTradeBand: 0.008, // ignore deltas below 0.8% of equity
  minOrderUsd: 250, // ignore orders below $250 notional
  targetDailyVol: 0.003, // ~0.3%/day portfolio vol goal (informational)
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const floor6 = (x) => Math.floor(x * 1e6) / 1e6;

// USD value of one unit of base currency. Quote-USD pairs: the price itself.
// Base-USD pairs: exactly 1 USD per unit, whatever the quoted price is.
export function usdPerBaseUnit(pair, price) {
  return pair.quote === "USD" ? price : 1;
}

// Base-currency quantity for a USD notional, floored to 6 decimals so we
// never round an order up past its intended size.
export function qtyForUsd(pair, price, usdNotional) {
  const per = usdPerBaseUnit(pair, price);
  if (!(per > 0)) return 0;
  return floor6(Math.abs(usdNotional) / per);
}

export function clientOrderId(commit8, seq) {
  return `mf1.${String(commit8).toLowerCase()}.${seq}`;
}
export function validCommit8(s) {
  return typeof s === "string" && /^[0-9a-f]{8}$/i.test(s);
}

// The ONLY order constructor in this bot. Hard-guards the wire rules so a
// future edit cannot silently send a non-FX order or an untagged one:
// symbol must be one of the six MASSIVE_FX majors, asset_class is forced
// to "fx", and client_order_id must match mf1.<commit8>.<seq>.
export function buildOrder({ symbol, side, qty, commit8, seq }) {
  if (!PAIRS.some((p) => p.symbol === symbol)) {
    throw new Error(`refusing non-FX/unknown symbol: ${symbol}`);
  }
  if (side !== "buy" && side !== "sell") throw new Error(`bad side: ${side}`);
  if (!(Number(qty) > 0)) throw new Error(`bad qty: ${qty}`);
  if (!validCommit8(commit8)) throw new Error("RACE_COMMIT8 must be 8 hex chars (tag gate)");
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`bad seq: ${seq}`);
  const order = {
    client_order_id: clientOrderId(commit8, seq),
    symbol,
    asset_class: "fx",
    side,
    type: "market",
    qty: String(qty),
    time_in_force: "gtc",
  };
  if (!/^mf1\.[0-9a-f]{8}\.\d+$/.test(order.client_order_id)) {
    throw new Error(`bad client_order_id tag: ${order.client_order_id}`);
  }
  return order;
}

// --- Signal ---------------------------------------------------------------

export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

// Realised daily vol from hourly closes: stdev of hourly log returns
// scaled by sqrt(24). Floored so a dead-quiet tape cannot inflate size.
export function dailyVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 10) return 0.005;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return clamp(Math.sqrt(varr) * Math.sqrt(24), 0.002, 0.03);
}

// Trend signal: EMA(12h) vs EMA(48h) must agree with 24h momentum, else
// flat. Strength is the vol-normalised trend gap, squashed to [0, 1] so a
// single explosive pair cannot dominate the book.
export function trendSignal(closes) {
  if (!closes || closes.length < 60) return { direction: 0, strength: 0, vol: 0.005 };
  const vol = dailyVol(closes.slice(-120));
  const fast = ema(closes.slice(-96), 12);
  const slow = ema(closes.slice(-144), 48);
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25];
  const momentum24 = dayAgo > 0 ? last / dayAgo - 1 : 0;
  const gap = slow > 0 ? fast / slow - 1 : 0;
  let direction = 0;
  if (gap > 0 && momentum24 > 0) direction = 1;
  else if (gap < 0 && momentum24 < 0) direction = -1;
  if (direction === 0) return { direction: 0, strength: 0, vol, momentum24, gap };
  const z = (Math.abs(gap) + 0.5 * Math.abs(momentum24)) / vol;
  const strength = clamp(z / 1.5, 0, 1);
  return { direction, strength, vol, momentum24, gap };
}

// Allocate target weights: proportional to strength, but the denominator
// never drops below 3, so one lone signal still gets at most ~1/3 of the
// gross cap (then the 22% per-pair cap binds). Gross and per-pair caps are
// hard-clamped after allocation.
export function allocateWeights(signals) {
  const active = signals.filter((s) => s.direction !== 0 && s.strength > 0);
  const totalStrength = active.reduce((a, s) => a + s.strength, 0);
  const denom = Math.max(totalStrength, 3);
  const weights = new Map();
  for (const s of signals) {
    if (s.direction === 0 || s.strength <= 0) {
      weights.set(s.symbol, 0);
      continue;
    }
    const w = Math.min(LIMITS.perPairCap, (LIMITS.grossCap * s.strength) / denom);
    weights.set(s.symbol, s.direction * w);
  }
  // Final gross clamp (defensive; allocation already respects it).
  const gross = [...weights.values()].reduce((a, w) => a + Math.abs(w), 0);
  if (gross > LIMITS.grossCap) {
    const f = LIMITS.grossCap / gross;
    for (const [k, w] of weights) weights.set(k, w * f);
  }
  return weights;
}

// Portfolio vol targeting: estimate daily portfolio vol from target
// weights and per-pair realised vol, assuming a flat 0.35 correlation
// between pairs (USD majors share a common dollar factor, so assuming
// independence would flatter the estimate). If the estimate exceeds the
// 0.4%/day ceiling, scale the whole book down proportionally. This is the
// main gamma=10 defence: it keeps daily variance in a narrow, calm band
// even when several pairs trend hard at once.
export function volTargetScale(weights, signals, ceiling = 0.004, rho = 0.35) {
  const volBySymbol = new Map(signals.map((s) => [s.symbol, s.vol || 0.005]));
  const a = [...weights.entries()].map(([sym, w]) => w * (volBySymbol.get(sym) || 0.005));
  if (!a.length) return { scale: 1, estVol: 0 };
  const sum = a.reduce((x, y) => x + y, 0);
  const sumSq = a.reduce((x, y) => x + y * y, 0);
  const variance = Math.max(0, sumSq + rho * (sum * sum - sumSq));
  const estVol = Math.sqrt(variance);
  const scale = estVol > ceiling ? clamp(ceiling / estVol, 0.3, 1) : 1;
  return { scale, estVol };
}

// --- Brakes ---------------------------------------------------------------

// Drawdown brake from the equity peak. Returns a scale in [0, 1] and
// whether the book must be flattened and halted.
export function drawdownBrake(equity, peak, halted) {
  if (!(peak > 0) || !(equity > 0)) return { scale: 1, halt: false, dd: 0 };
  const dd = 1 - equity / peak;
  if (halted) {
    // Stay halted until equity recovers to within 3% of the peak.
    return dd <= 0.03 ? { scale: 0.35, halt: false, dd } : { scale: 0, halt: true, dd };
  }
  if (dd > 0.05) return { scale: 0, halt: true, dd };
  if (dd > 0.035) return { scale: 0.35, halt: false, dd };
  if (dd > 0.02) return { scale: 0.6, halt: false, dd };
  return { scale: 1, halt: false, dd };
}

export function dailyLossScale(equity, dayStartEquity) {
  if (!(dayStartEquity > 0)) return 1;
  return equity / dayStartEquity - 1 < -0.015 ? 0.5 : 1;
}

// Endgame ramp: full size until 12h before the end, then linear down to
// flat at 30 minutes before RACE_END. After the end, scale stays 0 so any
// residual position is flattened during the 30-minute exit window.
export function rampScale(nowMs, raceEndMs) {
  const msLeft = raceEndMs - nowMs;
  if (msLeft <= 30 * 60_000) return 0;
  if (msLeft >= 12 * 3600_000) return 1;
  return clamp((msLeft - 30 * 60_000) / (11.5 * 3600_000), 0, 1);
}

// --- Market-closed windows (New York wall clock) --------------------------

export function nyParts(date) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  return {
    weekday: parts.weekday,
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

// Returns a reason string when orders must not be sent, else null.
// - Daily rollover 16:55-17:15 NY.
// - Year-end closure: 31 Dec 17:00 NY through 3 Jan 17:00 NY.
// - Weekend: Friday from 16:55 NY, all Saturday, Sunday until 17:00 NY.
//   (The race window opens on a Sunday afternoon NY time, before the
//   weekly open; ordering into a closed book would just collect refusals
//   and trip the per-pair disable.)
export function closedReason(date) {
  const { weekday, month, day, hour, minute } = nyParts(date);
  const mins = hour * 60 + minute;
  if (month === 12 && day === 31 && mins >= 17 * 60) return "year-end closure";
  if (month === 1 && (day === 1 || day === 2)) return "year-end closure";
  if (month === 1 && day === 3 && mins < 17 * 60) return "year-end closure";
  if (weekday === "Sat") return "weekend";
  if (weekday === "Sun" && mins < 17 * 60) return "weekend";
  if (weekday === "Fri" && mins >= 16 * 60 + 55) return "weekend";
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) return "daily rollover";
  return null;
}

// Apply venue quantity constraints from GET /v1/instruments?asset_class=fx:
// floor qty down to a whole qty_increment multiple, and return 0 when the
// result is below min_qty (caller skips the order rather than being refused).
export function applyQtyConstraints(qty, instrument) {
  if (!instrument) return qty;
  const inc = Number(instrument.qty_increment);
  const min = Number(instrument.min_qty);
  let q = qty;
  if (inc > 0) q = floor6(Math.floor(q / inc + 1e-9) * inc);
  if (min > 0 && q < min) return 0;
  return q;
}

// --- Order planning -------------------------------------------------------

// Decide the single staged order (if any) moving currentUsd toward
// targetUsd. Returns { deltaUsd, side } or null when inside the no-trade
// band / below the minimum. A sign flip closes to flat first; the opposite
// leg opens on a later tick (long and short never coexist).
export function planOrder({ equity, currentUsd, targetUsd, flatten = false }) {
  let delta = targetUsd - currentUsd;
  if (currentUsd !== 0 && targetUsd !== 0 && Math.sign(currentUsd) !== Math.sign(targetUsd)) {
    delta = -currentUsd; // close only this tick
  }
  const cap = (flatten ? LIMITS.flattenCap : LIMITS.tickCap) * equity;
  delta = clamp(delta, -cap, cap);
  if (!flatten && Math.abs(delta) < LIMITS.noTradeBand * equity) return null;
  if (Math.abs(delta) < LIMITS.minOrderUsd) {
    // A flatten smaller than the minimum is still worth sending if it
    // actually closes a residual position.
    if (!(flatten && Math.abs(currentUsd) > 0 && Math.abs(delta) >= Math.abs(currentUsd) * 0.99)) {
      return null;
    }
  }
  return { deltaUsd: delta, side: delta > 0 ? "buy" : "sell" };
}

// --- State ----------------------------------------------------------------

const STATE_FILE = process.env.STATE_FILE || "./bot-state.json";
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC || 600));
const RACE_END_MS = Date.parse(process.env.RACE_END || "2027-01-04T22:00:00Z");
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const API_KEY = process.env.CT_API_KEY || "";

function defaultState() {
  return {
    seq: 0,
    peakEquity: 0,
    dayKey: "",
    dayStartEquity: 0,
    halted: false,
    cooldownUntil: {}, // symbol -> epoch ms (post-stop cooldown)
    refusals: {}, // symbol -> { count, disabledUntil }
  };
}

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      return { ...defaultState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
    }
  } catch (err) {
    console.error(`[state] unreadable state file, starting fresh: ${err.message}`);
  }
  return defaultState();
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE) || ".", { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE);
}

// --- HTTP helpers ---------------------------------------------------------

async function fetchJson(url, options = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text.slice(0, 300) };
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function api(path, options = {}) {
  return fetchJson(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
}

// Kraken result keys use legacy asset codes (ZEURZUSD, ZUSDZJPY, ...).
// Normalise by stripping the X/Z prefixes so we can match our pair names.
function normaliseKrakenKey(key) {
  return key.replace(/^[XZ](?=[A-Z]{3})/, "").replace(/([A-Z]{3})[XZ](?=[A-Z]{3}$)/, "$1");
}

async function krakenCandles(pair) {
  const url = `${KRAKEN_BASE}/OHLC?pair=${pair.kraken}&interval=60`;
  const { ok, body } = await fetchJson(url);
  if (!ok || !body?.result) throw new Error(`Kraken OHLC ${pair.kraken} failed`);
  const key = Object.keys(body.result).find((k) => k !== "last");
  const rows = (body.result[key] || []).filter((r) => Number(r[4]) > 0);
  return {
    closes: rows.map((r) => Number(r[4])),
    lastCandleSec: rows.length ? Number(rows[rows.length - 1][0]) : 0,
  };
}

// A signal is only tradeable on fresh data. Hourly candles should never be
// more than ~1h old while the market is open; 3h of silence means the feed
// (or the market) is not what we think it is, so we hold rather than trade
// a stale trend. Flattening for brake/endgame reasons is still allowed.
export function isStale(lastCandleSec, nowMs, maxAgeSec = 3 * 3600) {
  if (!(lastCandleSec > 0)) return true;
  return nowMs / 1000 - lastCandleSec > maxAgeSec;
}

async function krakenTickers() {
  const list = PAIRS.map((p) => p.kraken).join(",");
  const { ok, body } = await fetchJson(`${KRAKEN_BASE}/Ticker?pair=${list}`);
  const prices = new Map();
  if (!ok || !body?.result) return prices;
  for (const [key, v] of Object.entries(body.result)) {
    const norm = normaliseKrakenKey(key);
    const pair = PAIRS.find((p) => p.kraken === norm || p.kraken === key);
    const last = Number(v?.c?.[0]);
    if (pair && last > 0) prices.set(pair.symbol, last);
  }
  return prices;
}

// --- One trading tick -----------------------------------------------------

async function tick(state) {
  const now = new Date();
  const nowMs = now.getTime();
  const stamp = now.toISOString();

  const closed = closedReason(now);
  if (closed) {
    console.log(`[${stamp}] market closed (${closed}); skipping tick`);
    return;
  }
  if (nowMs > RACE_END_MS + 30 * 60_000) {
    console.log(`[${stamp}] past race end + 30m exit window; nothing to do`);
    return;
  }

  // Account equity (simulated in dry-run without a key).
  let equity = 10000;
  let positions = [];
  if (API_KEY) {
    const acct = await api("/v1/account");
    if (!acct.ok) throw new Error(`GET /v1/account -> ${acct.status}`);
    equity = Number(acct.body?.equity ?? acct.body?.account?.equity);
    if (!(equity > 0)) throw new Error("account equity missing/non-positive");
    const pos = await api("/v1/positions");
    if (!pos.ok) throw new Error(`GET /v1/positions -> ${pos.status}`);
    positions = pos.body?.items || [];
  } else if (!DRY_RUN) {
    throw new Error("CT_API_KEY is required for live trading");
  }
  const posBySymbol = new Map(positions.map((p) => [p.symbol, p]));

  // Venue quantity constraints (min_qty / qty_increment per pair). Fetched
  // once per tick; on failure we proceed with the $250 minimum notional,
  // which sits well above typical FX min quantities, and let the refusal
  // brake catch anything unexpected.
  const instruments = new Map();
  if (API_KEY) {
    try {
      const inst = await api("/v1/instruments?asset_class=fx");
      const items = inst.body?.items || inst.body?.instruments || [];
      for (const it of items) if (it?.symbol) instruments.set(it.symbol, it);
      if (!inst.ok) console.error(`[instruments] GET -> ${inst.status}, using defaults`);
    } catch (err) {
      console.error(`[instruments] fetch failed: ${err.message}, using defaults`);
    }
  }

  // Peak / day tracking for the brakes.
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const dayKey = stamp.slice(0, 10); // UTC day
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
  }
  const dd = drawdownBrake(equity, state.peakEquity, state.halted);
  state.halted = dd.halt;
  const scale =
    dd.scale * dailyLossScale(equity, state.dayStartEquity) * rampScale(nowMs, RACE_END_MS);
  saveState(state);
  console.log(
    `[${stamp}] equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} ` +
      `dd=${(dd.dd * 100).toFixed(2)}% scale=${scale.toFixed(3)}${dd.halt ? " HALTED" : ""}` +
      `${DRY_RUN ? " (dry-run)" : ""}`,
  );

  // Signals + prices.
  const tickers = await krakenTickers().catch(() => new Map());
  const signals = [];
  for (const pair of PAIRS) {
    let closes = [];
    let lastCandleSec = 0;
    try {
      ({ closes, lastCandleSec } = await krakenCandles(pair));
    } catch (err) {
      console.error(`[signal] ${pair.symbol}: ${err.message}`);
    }
    const sig = trendSignal(closes);
    const price = tickers.get(pair.symbol) || closes[closes.length - 1] || 0;
    signals.push({ ...pair, ...sig, price, stale: isStale(lastCandleSec, nowMs) });
  }
  // Stale pairs get no fresh allocation; existing positions in them are
  // held (not force-closed) unless a brake/endgame flatten is active.
  const allocSignals = signals.map((s) =>
    s.stale ? { ...s, direction: 0, strength: 0 } : s,
  );
  const weights = allocateWeights(allocSignals);
  const volTarget = volTargetScale(weights, signals);
  const bookScale = scale * volTarget.scale;
  console.log(
    `[${stamp}] est. portfolio daily vol=${(volTarget.estVol * 100).toFixed(3)}% ` +
      `volScale=${volTarget.scale.toFixed(3)} bookScale=${bookScale.toFixed(3)}`,
  );

  for (const s of signals) {
    if (!(s.price > 0)) {
      console.log(`[${stamp}] ${s.symbol}: no price, skipping`);
      continue;
    }
    const pos = posBySymbol.get(s.symbol);
    const currentQty = pos ? Number(pos.qty) : 0;
    const currentUsd = currentQty * usdPerBaseUnit(s, s.price);
    if (s.stale && bookScale > 0) {
      console.log(`[${stamp}] ${s.symbol}: stale Kraken data, holding (cur=$${currentUsd.toFixed(0)})`);
      continue;
    }

    // Per-pair stop: adverse move from entry beyond max(1.2%, 2x daily vol)
    // closes the position and starts a 12h cooldown for that pair.
    let targetUsd = equity * (weights.get(s.symbol) || 0) * bookScale;
    let flatten = bookScale === 0;
    if (pos && currentQty !== 0 && Number(pos.avg_entry_price) > 0) {
      const entry = Number(pos.avg_entry_price);
      const adverse =
        currentQty > 0 ? (entry - s.price) / entry : (s.price - entry) / entry;
      const stopDist = Math.max(0.012, 2 * s.vol);
      if (adverse > stopDist) {
        console.log(
          `[${stamp}] ${s.symbol}: stop hit (adverse ${(adverse * 100).toFixed(2)}% > ` +
            `${(stopDist * 100).toFixed(2)}%), closing + 12h cooldown`,
        );
        targetUsd = 0;
        flatten = true;
        state.cooldownUntil[s.symbol] = nowMs + 12 * 3600_000;
        saveState(state);
      }
    }
    if ((state.cooldownUntil[s.symbol] || 0) > nowMs && !flatten) targetUsd = 0;
    const refusal = state.refusals[s.symbol];
    if (refusal && refusal.disabledUntil > nowMs) {
      console.log(`[${stamp}] ${s.symbol}: disabled after repeated refusals, skipping`);
      continue;
    }

    const plan = planOrder({ equity, currentUsd, targetUsd, flatten });
    console.log(
      `[${stamp}] ${s.symbol} px=${s.price} dir=${s.direction} str=${s.strength.toFixed(2)} ` +
        `vol=${(s.vol * 100).toFixed(2)}% cur=$${currentUsd.toFixed(0)} tgt=$${targetUsd.toFixed(0)}` +
        (plan ? ` -> ${plan.side} $${Math.abs(plan.deltaUsd).toFixed(0)}` : " -> hold"),
    );
    if (!plan) continue;

    const qty = applyQtyConstraints(
      qtyForUsd(s, s.price, plan.deltaUsd),
      instruments.get(s.symbol),
    );
    if (!(qty > 0)) {
      console.log(`[${stamp}] ${s.symbol}: qty below venue min_qty/increment, skipping`);
      continue;
    }

    if (DRY_RUN) {
      console.log(
        `[dry-run] would send ${plan.side} ${qty} ${s.symbol} ` +
          `id=${clientOrderId(validCommit8(COMMIT8) ? COMMIT8 : "dryrun00", state.seq + 1)}`,
      );
      continue;
    }
    // Build (and validate: FX symbol only, asset_class fx, mf1 tag) BEFORE
    // consuming a sequence number, so a validation failure wastes nothing.
    // DRY_RUN already continued above, so reaching here means a live send.
    const order = buildOrder({
      symbol: s.symbol,
      side: plan.side,
      qty,
      commit8: COMMIT8,
      seq: state.seq + 1,
    });
    // Persist the sequence number BEFORE sending: a crash after this point
    // wastes a number, never reuses one.
    state.seq += 1;
    saveState(state);
    const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(order) });
    const rejected =
      !res.ok || res.body?.order?.status === "rejected" || res.body?.receipt?.status === "rejected";
    if (rejected) {
      const r = state.refusals[s.symbol] || { count: 0, disabledUntil: 0 };
      r.count += 1;
      if (r.count >= 3) {
        r.disabledUntil = nowMs + 6 * 3600_000;
        r.count = 0;
        console.error(`[order] ${s.symbol}: 3 refusals in a row, disabled 6h`);
      }
      state.refusals[s.symbol] = r;
      saveState(state);
      console.error(`[order] ${s.symbol} refused (${res.status}): ${JSON.stringify(res.body).slice(0, 200)}`);
    } else {
      state.refusals[s.symbol] = { count: 0, disabledUntil: 0 };
      saveState(state);
      console.log(
        `[order] ${order.client_order_id} ${plan.side} ${qty} ${s.symbol} -> ` +
          `${res.body?.order?.status || res.status}`,
      );
    }
  }
}

// --- Self-test (offline) --------------------------------------------------

function selfTest() {
  let passed = 0;
  const check = (name, cond) => {
    if (!cond) throw new Error(`self-test FAILED: ${name}`);
    passed += 1;
    console.log(`  ok - ${name}`);
  };

  // Signal: steady uptrend -> long; steady downtrend -> short; flat -> 0.
  const up = Array.from({ length: 200 }, (_, i) => 1.1 * (1.0008 ** i));
  const down = Array.from({ length: 200 }, (_, i) => 1.1 * (0.9992 ** i));
  const flat = Array.from({ length: 200 }, () => 1.1);
  check("uptrend signal is long", trendSignal(up).direction === 1);
  check("downtrend signal is short", trendSignal(down).direction === -1);
  check("flat signal is flat", trendSignal(flat).direction === 0);
  check("short history is flat", trendSignal([1, 2, 3]).direction === 0);
  check("strength within [0,1]", trendSignal(up).strength >= 0 && trendSignal(up).strength <= 1);

  // Allocation caps.
  const mk = (symbol, direction, strength) => ({ symbol, direction, strength });
  const all = PAIRS.map((p) => mk(p.symbol, 1, 1));
  const w = allocateWeights(all);
  const gross = [...w.values()].reduce((a, x) => a + Math.abs(x), 0);
  check("gross cap <= 90%", gross <= 0.9 + 1e-9);
  check("per-pair cap <= 22%", [...w.values()].every((x) => Math.abs(x) <= 0.22 + 1e-9));
  const lone = allocateWeights([mk(PAIRS[0].symbol, 1, 1), ...PAIRS.slice(1).map((p) => mk(p.symbol, 0, 0))]);
  check("lone signal capped at 22%", Math.abs(lone.get(PAIRS[0].symbol)) <= 0.22 + 1e-9);

  // Vol targeting: calm book untouched, hot book scaled toward 0.4%/day.
  const calmSignals = PAIRS.map((p) => ({ symbol: p.symbol, vol: 0.004 }));
  const calm = volTargetScale(allocateWeights(all), calmSignals);
  check("calm book vol scale = 1", calm.scale === 1 && calm.estVol <= 0.004);
  const hotSignals = PAIRS.map((p) => ({ symbol: p.symbol, vol: 0.02 }));
  const hot = volTargetScale(allocateWeights(all), hotSignals);
  check("hot book scaled down", hot.scale < 1 && hot.estVol > 0.004);
  check("hot book lands near ceiling", hot.estVol * hot.scale <= 0.004 + 1e-9);
  check("empty book vol scale = 1", volTargetScale(new Map(), []).scale === 1);

  // Brakes.
  check("no drawdown -> scale 1", drawdownBrake(10000, 10000, false).scale === 1);
  check("dd 2.5% -> scale 0.6", drawdownBrake(9750, 10000, false).scale === 0.6);
  check("dd 4% -> scale 0.35", drawdownBrake(9600, 10000, false).scale === 0.35);
  const halt = drawdownBrake(9400, 10000, false);
  check("dd 6% -> halt + flatten", halt.halt && halt.scale === 0);
  check("halt persists at dd 4%", drawdownBrake(9600, 10000, true).halt);
  check("halt clears at dd 2%", !drawdownBrake(9800, 10000, true).halt);
  check("daily loss >1.5% -> 0.5", dailyLossScale(9800, 10000) === 0.5);
  check("daily loss small -> 1", dailyLossScale(9950, 10000) === 1);

  // Ramp-down.
  const end = Date.parse("2027-01-04T22:00:00Z");
  check("ramp full at T-24h", rampScale(end - 24 * 3600_000, end) === 1);
  check("ramp ~half at T-6h", Math.abs(rampScale(end - 6 * 3600_000, end) - 0.478) < 0.02);
  check("ramp flat at T-30m", rampScale(end - 30 * 60_000, end) === 0);
  check("ramp flat after end", rampScale(end + 600_000, end) === 0);

  // Tag format.
  check("tag format", clientOrderId("abc12345", 7) === "mf1.abc12345.7");
  check("commit8 validation", validCommit8("abc12345") && !validCommit8("xyz") && !validCommit8(""));

  // Order construction: FX only, forced asset_class, mf1.<commit8>.<n> tag.
  const built = buildOrder({ symbol: PAIRS[0].symbol, side: "buy", qty: 100, commit8: "ABC12345", seq: 7 });
  check("buildOrder asset_class fx", built.asset_class === "fx");
  check("buildOrder tag mf1.<commit8>.<n>", /^mf1\.[0-9a-f]{8}\.\d+$/.test(built.client_order_id)
    && built.client_order_id === "mf1.abc12345.7");
  check("all PAIRS are MASSIVE_FX", PAIRS.every((p) => p.symbol.endsWith(".MASSIVE_FX")));
  const rejects = (args) => { try { buildOrder(args); return false; } catch { return true; } };
  check("buildOrder rejects crypto symbol",
    rejects({ symbol: "BTC-USD", side: "buy", qty: 1, commit8: "abc12345", seq: 1 }));
  check("buildOrder rejects untagged (bad commit8)",
    rejects({ symbol: PAIRS[0].symbol, side: "buy", qty: 1, commit8: "", seq: 1 }));
  check("buildOrder rejects bad side/qty/seq",
    rejects({ symbol: PAIRS[0].symbol, side: "hold", qty: 1, commit8: "abc12345", seq: 1 })
    && rejects({ symbol: PAIRS[0].symbol, side: "buy", qty: 0, commit8: "abc12345", seq: 1 })
    && rejects({ symbol: PAIRS[0].symbol, side: "buy", qty: 1, commit8: "abc12345", seq: 0 }));

  // Qty math: quote-USD divides by price; base-USD is 1:1.
  const eur = PAIRS[0];
  const jpy = PAIRS[5];
  check("EUR qty math", qtyForUsd(eur, 1.25, 1000) === 800);
  check("USD-JPY qty math (base USD)", qtyForUsd(jpy, 155, 1000) === 1000);
  check("qty floored to 6dp", qtyForUsd(eur, 1.23456789, 100) <= 100 / 1.23456789);

  // Order planning: band, minimum, tick cap, flip closes first.
  check("inside band -> hold", planOrder({ equity: 10000, currentUsd: 1000, targetUsd: 1050 }) === null);
  check("below min -> hold", planOrder({ equity: 100000, currentUsd: 0, targetUsd: 200 }) === null);
  const capped = planOrder({ equity: 10000, currentUsd: 0, targetUsd: 2200 });
  check("tick cap 4% equity", capped && Math.abs(capped.deltaUsd) === 400);
  const flip = planOrder({ equity: 100000, currentUsd: 2000, targetUsd: -2000 });
  check("flip closes to flat first", flip && flip.deltaUsd === -2000 && flip.side === "sell");
  const flat2 = planOrder({ equity: 10000, currentUsd: 2000, targetUsd: 0, flatten: true });
  check("flatten cap 25% equity", flat2 && Math.abs(flat2.deltaUsd) === 2000);

  // Closed windows (UTC instants chosen against NY wall clock, EST = UTC-5).
  check("rollover 17:00 NY closed", closedReason(new Date("2026-12-28T22:00:00Z")) !== null);
  check("16:54 NY open", closedReason(new Date("2026-12-28T21:54:00Z")) === null);
  check("17:16 NY open", closedReason(new Date("2026-12-28T22:16:00Z")) === null);
  check("31 Dec 18:00 NY closed", closedReason(new Date("2026-12-31T23:00:00Z")) !== null);
  check("1 Jan midday NY closed", closedReason(new Date("2027-01-01T17:00:00Z")) !== null);
  check("3 Jan 16:00 NY closed", closedReason(new Date("2027-01-03T21:00:00Z")) !== null);
  check("3 Jan 18:00 NY open", closedReason(new Date("2027-01-03T23:00:00Z")) === null);
  check("ordinary morning open", closedReason(new Date("2026-12-29T15:00:00Z")) === null);
  // Weekend: Sat 2 Jan 2027 is inside year-end too, so use a plain weekend
  // outside it: Sat 9 Jan 2027 15:00Z = 10:00 NY; Sun 10 Jan 20:00Z = 15:00
  // NY (closed), Sun 23:00Z = 18:00 NY (open); Fri 8 Jan 23:00Z = 18:00 NY.
  check("Saturday closed", closedReason(new Date("2027-01-09T15:00:00Z")) === "weekend");
  check("Sunday before 17:00 NY closed", closedReason(new Date("2027-01-10T20:00:00Z")) === "weekend");
  check("Sunday after 17:00 NY open", closedReason(new Date("2027-01-10T23:00:00Z")) === null);
  check("Friday evening closed", closedReason(new Date("2027-01-08T23:00:00Z")) === "weekend");
  check("race open Sun 13:38 NY is weekend-closed",
    closedReason(new Date("2026-12-27T18:38:00Z")) === "weekend");

  // Venue quantity constraints.
  check("qty floored to increment",
    applyQtyConstraints(123.456789, { qty_increment: "0.01", min_qty: "1" }) === 123.45);
  check("qty below min_qty -> 0",
    applyQtyConstraints(0.5, { qty_increment: "0.01", min_qty: "1" }) === 0);
  check("no instrument -> qty unchanged", applyQtyConstraints(12.345678, null) === 12.345678);

  // Stale-data guard.
  const nowMs = Date.parse("2026-12-29T15:00:00Z");
  check("fresh candle not stale", !isStale(nowMs / 1000 - 1800, nowMs));
  check("4h-old candle stale", isStale(nowMs / 1000 - 4 * 3600, nowMs));
  check("missing candle stale", isStale(0, nowMs));

  console.log(`self-test: ${passed} checks passed`);
}

// --- Entry point ----------------------------------------------------------

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const state = loadState();
  console.log(
    `Archipelago FX Trend starting: poll=${POLL_SEC}s dry=${DRY_RUN} once=${ONCE} ` +
      `raceEnd=${new Date(RACE_END_MS).toISOString()} seq=${state.seq}`,
  );
  for (;;) {
    try {
      await tick(state);
    } catch (err) {
      console.error(`[tick] error: ${err.message}`);
    }
    if (ONCE) break;
    if (Date.now() > RACE_END_MS + 30 * 60_000) break;
    await sleep(POLL_SEC * 1000);
  }
}
