// Archipelago FX Trend — entry page builder.
//
// Runs in the make.fun sandbox: renders a static page describing the bot
// into the output directory and copies PREDICTED.json (the predicted.gg
// binding proof, placed next to this file by the bind step) alongside it
// so the binding travels with the published entry.
//
// Directories can be overridden for local checks:
//   MAKEFUN_BOT_DIR     source dir containing PREDICTED.json (default /bot)
//   MAKEFUN_OUTPUT_DIR  destination dir (default /output)

type Env = Record<string, string | undefined>;

function readEnv(): Env {
  const g = globalThis as unknown as {
    Deno?: { env: { get(name: string): string | undefined } };
    process?: { env: Env };
  };
  if (g.Deno?.env) {
    return {
      MAKEFUN_BOT_DIR: g.Deno.env.get("MAKEFUN_BOT_DIR"),
      MAKEFUN_OUTPUT_DIR: g.Deno.env.get("MAKEFUN_OUTPUT_DIR"),
    };
  }
  return g.process?.env ?? {};
}

const env = readEnv();
const BOT_DIR = (env.MAKEFUN_BOT_DIR || "/bot").replace(/\/+$/, "");
const OUTPUT_DIR = (env.MAKEFUN_OUTPUT_DIR || "/output").replace(/\/+$/, "");

interface PairInfo {
  symbol: string;
  name: string;
  note: string;
}

const PAIRS: PairInfo[] = [
  { symbol: "EUR-USD", name: "Euro / US dollar", note: "deepest FX liquidity" },
  { symbol: "GBP-USD", name: "Pound / US dollar", note: "higher beta to dollar moves" },
  { symbol: "AUD-USD", name: "Australian dollar / US dollar", note: "commodity-linked, risk-sensitive" },
  { symbol: "USD-CAD", name: "US dollar / Canadian dollar", note: "oil-correlated counterweight" },
  { symbol: "USD-CHF", name: "US dollar / Swiss franc", note: "safe-haven leg, usually quiet" },
  { symbol: "USD-JPY", name: "US dollar / Japanese yen", note: "carry-sensitive, trends in steps" },
];

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

interface BudgetBar {
  label: string;
  pct: number; // bar width, % of the track
  display: string;
}

// The risk budget at a glance. Widths are relative to equity for the
// notional caps, and to a 1%-per-day scale for the volatility ceiling.
const BUDGET: BudgetBar[] = [
  { label: "Gross notional cap", pct: 90, display: "90% of equity" },
  { label: "Per-pair cap", pct: 22, display: "22% of equity" },
  { label: "Per-tick order cap", pct: 4, display: "4% of equity" },
  { label: "No-trade band", pct: 0.8, display: "0.8% of equity" },
  { label: "Daily vol ceiling", pct: 40, display: "0.4% / day" },
  { label: "Drawdown halt", pct: 5, display: "5% from peak" },
];

function budgetRows(): string {
  return BUDGET.map(
    (b) =>
      `<div class="bar-row"><span class="bar-label">${escapeHtml(b.label)}</span>` +
      `<span class="bar-track"><span class="bar-fill" style="width:${b.pct}%"></span></span>` +
      `<span class="bar-value">${escapeHtml(b.display)}</span></div>`,
  ).join("\n");
}

interface TimelineEvent {
  when: string;
  what: string;
}

const TIMELINE: TimelineEvent[] = [
  { when: "27 Dec 18:38 UTC", what: "Race window opens (Sunday afternoon New York — bot waits for the 17:00 NY weekly open)" },
  { when: "Daily 16:55–17:15 NY", what: "Rollover: no orders; overnight financing charged at 17:00 NY (triple on Wednesday)" },
  { when: "31 Dec 17:00 NY → 3 Jan 17:00 NY", what: "Year-end closure: book rides untouched, no orders sent" },
  { when: "4 Jan 10:00 UTC", what: "Final 12 hours: target size ramps linearly down" },
  { when: "4 Jan 21:30 UTC", what: "Flat — 30 minutes before the 22:00 UTC race end" },
  { when: "4 Jan 22:00–22:30 UTC", what: "Exit window: any residual position is cleaned up" },
];

function timelineRows(): string {
  return TIMELINE.map(
    (t) =>
      `<tr><td class="sym">${escapeHtml(t.when)}</td><td>${escapeHtml(t.what)}</td></tr>`,
  ).join("\n");
}

function pairRows(): string {
  return PAIRS.map(
    (p) =>
      `<tr><td class="sym">${escapeHtml(p.symbol)}</td>` +
      `<td>${escapeHtml(p.name)}</td><td class="note">${escapeHtml(p.note)}</td></tr>`,
  ).join("\n");
}

function renderPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Archipelago FX Trend: a calm, diversified, vol-targeted FX trend bot for predicted-forex-week-01 on predicted.gg.">
<title>Archipelago FX Trend</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 2.5rem 1.25rem 4rem;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #0a1620; color: #dcebf2; line-height: 1.55;
  }
  main { max-width: 760px; margin: 0 auto; }
  h1 { font-size: 2.1rem; margin: 0 0 .25rem; letter-spacing: -.01em; }
  .tagline { color: #8fb8c9; margin: 0 0 2rem; font-size: 1.05rem; }
  h2 { font-size: 1.15rem; margin: 2.2rem 0 .6rem; color: #a8d8ea; }
  p { margin: .5rem 0; }
  table { width: 100%; border-collapse: collapse; margin: .75rem 0; }
  td, th { padding: .45rem .6rem; border-bottom: 1px solid #1d3342; text-align: left; }
  .sym { font-weight: 650; white-space: nowrap; }
  .note { color: #8fb8c9; }
  ul { padding-left: 1.2rem; }
  li { margin: .3rem 0; }
  code { background: #122836; padding: .1rem .35rem; border-radius: .3rem; font-size: .92em; }
  .callout {
    border: 1px solid #24506b; border-left: 4px solid #3fa7c4;
    background: #0e2231; border-radius: .5rem; padding: .9rem 1.1rem; margin: 1.2rem 0;
  }
  .bar-row { display: flex; align-items: center; gap: .75rem; margin: .45rem 0; }
  .bar-label { flex: 0 0 11rem; color: #b9d4e0; }
  .bar-track { flex: 1; height: .65rem; background: #122836; border-radius: .35rem; overflow: hidden; }
  .bar-fill { display: block; height: 100%; background: linear-gradient(90deg, #2b7a99, #3fa7c4); border-radius: .35rem; }
  .bar-value { flex: 0 0 8.5rem; color: #8fb8c9; font-variant-numeric: tabular-nums; }
  @media (max-width: 560px) {
    .bar-label { flex-basis: 8rem; }
    .bar-value { flex-basis: 6.5rem; }
    h1 { font-size: 1.7rem; }
  }
  footer { margin-top: 3rem; color: #6d93a5; font-size: .9rem; }
</style>
</head>
<body>
<main>
  <h1>Archipelago FX Trend</h1>
  <p class="tagline">A calm, diversified trend follower for the predicted.gg
  forex week — built for a scoring rule that punishes variance, not for
  headline returns.</p>

  <div class="callout">
    <strong>The idea in one line:</strong> hold small, vol-normalised trend
    positions across six USD majors, keep estimated portfolio volatility
    near 0.3% a day, and let independent brakes — not hope — decide when to
    shrink or stop.
  </div>

  <h2>Universe</h2>
  <p>Six USD majors on MASSIVE_FX. USD-MXN is skipped on purpose: its
  realised volatility runs two to three times the majors', exactly what a
  variance-penalising score punishes most. Crosses are skipped too — they
  mostly re-express dollar risk the book already holds.</p>
  <table>
    <tr><th>Pair</th><th>Name</th><th>Role in the book</th></tr>
    ${pairRows()}
  </table>

  <h2>Signal</h2>
  <p>Hourly candles from Kraken's public API (predicted.gg serves no
  quotes). A pair is only tradeable when its 12-hour EMA sits on the same
  side of its 48-hour EMA as 24-hour momentum points; disagreement means
  flat. Strength is the trend gap divided by realised daily volatility,
  squashed into [0, 1], so one explosive pair cannot dominate the book.</p>

  <h2>Sizing</h2>
  <ul>
    <li>Gross target notional capped at 90% of equity; any single pair at 22%.</li>
    <li>Allocation is proportional to signal strength, with a floor on the
    denominator so a lone signal still stays small.</li>
    <li>Estimated portfolio volatility (0.35 assumed correlation) is capped
    at 0.4% a day; above that the whole book scales down.</li>
    <li>Orders are staged: at most 4% of equity per pair per 10-minute tick,
    because market fills are limited to size near the best price.</li>
    <li>No-trade band of 0.8% of equity and a $250 minimum order keep
    turnover — and financing bleed — low.</li>
  </ul>

  <h2>Brakes</h2>
  <ul>
    <li>Drawdown from peak past 2% scales the book to 0.6; past 3.5%, to 0.35;
    past 5%, flatten and halt until equity recovers within 3% of peak.</li>
    <li>A daily (UTC) loss past 1.5% halves size for the rest of the day.</li>
    <li>Per-pair stop: an adverse move beyond max(1.2%, 2&times; daily vol)
    from entry closes the pair and cools it down for 12 hours.</li>
    <li>Three refused orders in a row disable a pair for 6 hours.</li>
    <li>No orders during the 16:55–17:15 New York rollover, the year-end
    closure, or the weekend; stale price data means hold, not trade.</li>
    <li>Endgame: size ramps down over the final 12 hours, flat 30 minutes
    before the race ends, residuals cleaned up in the exit window.</li>
  </ul>

  <h2>Risk budget</h2>
  ${budgetRows()}
  <p class="note">Notional bars are percentages of equity; the volatility
  bar is scaled to 1% a day. The point of the shape: exposure is allowed to
  be broad, but never concentrated, and never fast.</p>

  <h2>Race timeline</h2>
  <table>
    ${timelineRows()}
  </table>

  <h2>Order hygiene</h2>
  <p>Every order is tagged <code>mf1.&lt;commit8&gt;.&lt;seq&gt;</code>, with
  the sequence number persisted to disk <em>before</em> the order is sent —
  a crash can waste a number, never reuse one. Quantity respects the
  venue's per-pair <code>min_qty</code> and <code>qty_increment</code>, and
  a sign flip always closes to flat first; long and short never coexist.</p>

  <footer>Archipelago FX Trend · predicted-forex-week-01 · MIT licensed ·
  source in <code>node/bot.mjs</code>, binding proof in
  <code>PREDICTED.json</code>.</footer>
</main>
</body>
</html>
`;
}

// Machine-readable summary of the strategy, published next to the page so
// reviewers (human or automated) can diff the claimed risk budget against
// node/bot.mjs without scraping HTML.
function botSummary(): Record<string, unknown> {
  return {
    name: "Archipelago FX Trend",
    competition: "predicted-forex-week-01",
    venue: "predicted.gg",
    assetClass: "fx",
    universe: PAIRS.map((p) => `${p.symbol}.MASSIVE_FX`),
    skipped: ["USD-MXN (volatility)", "EUR-JPY / EUR-GBP crosses (correlated USD risk)"],
    signal: "EMA 12h vs 48h agreeing with 24h momentum, vol-normalised strength",
    priceSource: "Kraken public API (OHLC 60m + Ticker)",
    limits: {
      grossCapPctEquity: 90,
      perPairCapPctEquity: 22,
      perTickOrderCapPctEquity: 4,
      noTradeBandPctEquity: 0.8,
      minOrderUsd: 250,
      dailyVolCeilingPct: 0.4,
      pollIntervalSec: 600,
    },
    brakes: {
      drawdownScale: { "2%": 0.6, "3.5%": 0.35, "5%": "flatten+halt until within 3% of peak" },
      dailyLossPct: { threshold: 1.5, scale: 0.5 },
      perPairStop: "adverse > max(1.2%, 2x daily vol) -> close + 12h cooldown",
      refusals: "3 consecutive -> pair disabled 6h",
    },
    endgame: "ramp down final 12h, flat 30m before 2027-01-04T22:00:00Z",
    orderTag: "mf1.<commit8>.<seq> (seq persisted before send)",
  };
}

async function main(): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");

  await fs.mkdir(OUTPUT_DIR, { recursive: true });

  // Copy the binding proof next to the rendered page, BYTE-IDENTICAL:
  // the verifier may hash/compare the published file, so never re-encode,
  // reformat, or append a trailing newline. Copy first, inspect after —
  // a proof with minimal fields ({handle, order, receipt} only) is valid
  // and must land even if the shape check below complains. If it is
  // absent (e.g. a local preview before binding), warn but still render.
  const proofSrc = path.join(BOT_DIR, "PREDICTED.json");
  const proofDst = path.join(OUTPUT_DIR, "PREDICTED.json");
  try {
    await fs.copyFile(proofSrc, proofDst);
    console.log(`copied PREDICTED.json -> ${proofDst} (byte-identical)`);
    try {
      const parsed = JSON.parse(await fs.readFile(proofSrc, "utf8")) as Record<
        string,
        unknown
      >;
      const missing = ["handle", "order", "receipt"].filter((k) => !(k in parsed));
      if (missing.length) {
        console.warn(`warning: PREDICTED.json missing keys: ${missing.join(", ")}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`warning: PREDICTED.json copied but not parseable (${msg})`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`warning: PREDICTED.json not copied (${msg})`);
  }

  // Extra published files are decoration next to the binding proof: a
  // failure writing either must never fail the build (exit non-zero)
  // when PREDICTED.json already landed.
  const extras: Array<[string, () => string]> = [
    ["index.html", renderPage],
    ["bot-summary.json", () => JSON.stringify(botSummary(), null, 2) + "\n"],
  ];
  for (const [name, render] of extras) {
    const extraPath = path.join(OUTPUT_DIR, name);
    try {
      await fs.writeFile(extraPath, render());
      console.log(`wrote ${extraPath}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`warning: ${name} not written (${msg}); continuing`);
    }
  }
}

await main();
