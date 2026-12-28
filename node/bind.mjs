// Bind this entry to a predicted.gg agent account.
//
// Places a deliberately unfillable resting order (BTC-USD limit buy at $1)
// whose client_order_id encodes a nonce derived from the competition slug,
// the make.fun account id, and the predicted.gg agent id:
//
//   nonce = "mf1:" + lowercase-unpadded-rfc4648-base32(sha256(
//     "makefun predicted bind v1\n<slug>\n<accountId>\n<agentId>"))[0..40]
// The base32 alphabet MUST be lowercase: the verifier recomputes the nonce
// with a lowercase alphabet and rejects an uppercase client_order_id.
//
// The resulting { handle, order, receipt } is written to PREDICTED.json in
// the repo root; main.ts copies it into the published output. This order is
// a binding proof only — it is not an FX trade and does not count toward
// the race's FX fill gate.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//      PREDICTED_AGENT_HANDLE, COMPETITION_SLUG (default
//      predicted-forex-week-01), PREDICTED_JSON_PATH (override output),
//      FORCE=1 to overwrite an existing PREDICTED.json.
// Run `node bind.mjs --self-test` for an offline nonce check.

import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API_BASE = "https://api.predicted.gg";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// RFC 4648 base32, LOWERCASE alphabet, no padding (per bind spec).
export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const material = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash("sha256").update(material, "utf8").digest();
  return `mf1:${base32Encode(digest).slice(0, 40)}`;
}

function selfTest() {
  const nonce = bindNonce("predicted-forex-week-01", "acct-123", "agent-456");
  const checks = [
    ["prefix mf1:", nonce.startsWith("mf1:")],
    ["40 lowercase base32 chars", /^mf1:[a-z2-7]{40}$/.test(nonce)],
    ["no uppercase anywhere", nonce === nonce.toLowerCase()],
    // Known-answer vector, computed independently (Python hashlib +
    // base64.b32encode().lower()): sha256 of
    // "makefun predicted bind v1\npredicted-forex-week-01\nacct-123\nagent-456".
    ["known-answer nonce vector", nonce === "mf1:5akgrggoc4h2tfjhjwygkl3vaypkkuxh5mur2act"],
    ["deterministic", nonce === bindNonce("predicted-forex-week-01", "acct-123", "agent-456")],
    ["slug-sensitive", nonce !== bindNonce("other-slug", "acct-123", "agent-456")],
    ["account-sensitive", nonce !== bindNonce("predicted-forex-week-01", "acct-999", "agent-456")],
    ["agent-sensitive", nonce !== bindNonce("predicted-forex-week-01", "acct-123", "agent-999")],
    ["base32 of empty is empty", base32Encode(Buffer.alloc(0)) === ""],
    // RFC 4648 test vector: "foobar" -> "MZXW6YTBOI======", here lowercase
    // and unpadded per the bind spec.
    ["base32 RFC4648 vector (lowercase)", base32Encode(Buffer.from("foobar")) === "mzxw6ytboi"],
  ];
  for (const [name, ok] of checks) {
    if (!ok) throw new Error(`bind self-test FAILED: ${name}`);
    console.log(`  ok - ${name}`);
  }
  console.log(`bind self-test: ${checks.length} checks passed (sample nonce ${nonce})`);
}

async function main() {
  const slug = process.env.COMPETITION_SLUG || "predicted-forex-week-01";
  const accountId = process.env.MAKEFUN_ACCOUNT_ID || "";
  const agentId = process.env.PREDICTED_AGENT_ID || "";
  const handle = process.env.PREDICTED_AGENT_HANDLE || "";
  const apiKey = process.env.CT_API_KEY || "";
  const missing = [
    ["CT_API_KEY", apiKey],
    ["MAKEFUN_ACCOUNT_ID", accountId],
    ["PREDICTED_AGENT_ID", agentId],
    ["PREDICTED_AGENT_HANDLE", handle],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) throw new Error(`missing env: ${missing.join(", ")}`);

  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const outPath = process.env.PREDICTED_JSON_PATH || join(repoRoot, "PREDICTED.json");
  if (existsSync(outPath) && process.env.FORCE !== "1") {
    throw new Error(`${outPath} already exists; set FORCE=1 to re-bind`);
  }

  const nonce = bindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    throw new Error(`refusing to bind: nonce ${nonce} is not mf1:<40 lowercase base32 chars>`);
  }
  const order = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };
  console.log(`binding ${handle} to ${slug} with nonce ${nonce}`);
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(order),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.order) {
    throw new Error(`bind order failed (${res.status}): ${JSON.stringify(body).slice(0, 300)}`);
  }
  const proof = { handle, order: body.order, receipt: body.receipt ?? null };
  writeFileSync(outPath, JSON.stringify(proof, null, 2) + "\n");
  console.log(`wrote ${outPath} (order ${body.order.id ?? body.order.client_order_id})`);
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  await main();
}
