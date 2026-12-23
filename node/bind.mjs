// Lantern Steady Equities bind-by-receipt helper (Node 22+, stdlib only).
//
// Computes the deterministic make.fun bind nonce for
// predicted-stocks-week-01, places one far-below-touch resting limit buy
// on BTC-USD (24/7, never fills, so out_of_class_fills stays 0), and
// writes {handle, order, receipt} to PREDICTED.json at the repo root.
//
// Required env (never commit keys):
//   CT_API_KEY             predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID     make.fun account id
//   PREDICTED_AGENT_ID     predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE predicted.gg agent handle
// Optional: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG, PREDICTED_OUT

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** 44-char nonce: mf1: + first 40 base32 chars of the bind preimage hash. */
export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || process.env.CT_API_URL
    || 'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const handle = need('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), need('PREDICTED_AGENT_ID'));
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const order = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${need('CT_API_KEY')}`,
      'user-agent': 'Mozilla/5.0 lantern-steady-equities',
    },
    body: JSON.stringify(order),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('response missing order or signed receipt');
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const out = resolve(process.env.PREDICTED_OUT?.trim() || join(here, '..', 'PREDICTED.json'));
  writeFileSync(out, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
