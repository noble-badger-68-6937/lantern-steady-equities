// Lantern Steady Equities — live US equities bot for predicted-stocks-week-01.
//
// Objective: maximize annualized MPPM(gamma=10) over the five NYSE session
// splits (Dec 23, Dec 24 early close 13:00 ET, Dec 28, 29, 30; closed
// Dec 25 and weekends). Gamma 10 punishes variance hard, so this bot is a
// lantern, not a lottery ticket: small scheduled tranches (2% of equity)
// into the most liquid ETFs / mega-caps, ranked by gentle intraday
// momentum, a slide filter, tight take-profit / stop-loss, a trailing
// give-back exit, a time exit, per-session and overall drawdown breakers,
// and a full flatten 15 minutes before every close (no overnight gap
// risk across the holiday weekend). At most ~14% gross exposure, so at
// least 86% cash ballasts every session split.
//
// Scheduled tranches (up to 6 per session) plus a late-session
// fill-guarantee round trip clear the >=10 window-fill gate with a wide
// buffer; every race order is tagged mf1.<commit8>.<n> with a persisted
// monotonic counter (>=80% tagged-orders gate; the bind order is the only
// untagged accepted order).
//
// Market data: Yahoo Finance chart API (free, no key), 1-minute closes,
// with a last-good-price cache fallback. predicted.gg serves no quotes.
// Orders: POST /v1/orders on https://api.predicted.gg, asset_class=stock,
// market, time_in_force=day, extended_hours=false. Paper trading only.
// The universe is intersected with GET /v1/instruments at startup so the
// bot never orders an unsupported symbol. Outside NYSE hours the bot
// sleeps in short polls and places no orders; state persists across
// restarts (seq counter, tranches done, session equity anchors), so a
// watchdog can relaunch it at any time without double-trading a tranche.
//
// Required env: CT_API_KEY, RACE_COMMIT8 (first 8 hex of submitted commit).
// Optional env: PREDICTED_API_URL/CT_API_URL, STATE_FILE, POLL_SEC,
//   DRY_RUN=1 (mock prices, no orders, simulated session).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Regular NYSE sessions in the race window, UTC (EST = UTC-5).
export const SESSIONS = [
  { date: '2026-12-23', open: '2026-12-23T14:30:00Z', close: '2026-12-23T21:00:00Z' },
  { date: '2026-12-24', open: '2026-12-24T14:30:00Z', close: '2026-12-24T18:00:00Z' }, // early close 13:00 ET
  { date: '2026-12-28', open: '2026-12-28T14:30:00Z', close: '2026-12-28T21:00:00Z' },
  { date: '2026-12-29', open: '2026-12-29T14:30:00Z', close: '2026-12-29T21:00:00Z' },
  { date: '2026-12-30', open: '2026-12-30T14:30:00Z', close: '2026-12-30T21:00:00Z' },
];
const DEADLINE_MS = Date.parse('2026-12-30T22:13:00Z');

const SYMBOLS = ['SPY', 'QQQ', 'DIA', 'AAPL', 'MSFT', 'NVDA'];
const GUARANTEE_SYMBOL = 'IWM'; // only for fill-guarantee round trips
const TRANCHE_FRAC = 0.02;          // 2% of equity per tranche
const MAX_GROSS_FRAC = 0.14;        // never more than 14% invested
const MAX_PER_SYMBOL_FRAC = 0.05;   // at most ~2 tranches in one name
const TAKE_PROFIT = 0.0030;         // +0.30%
const STOP_LOSS = -0.0040;          // -0.40%
const TRAIL_ARM = 0.0050;           // trail once +0.50% seen
const TRAIL_EXIT = 0.0020;          // ...exit if it fades to +0.20%
const TIME_EXIT_MIN = 110;          // recycle capital after 110 minutes
const SESSION_DRAWDOWN_HALT = 0.005; // flatten + halt session at -0.5%
const TOTAL_DRAWDOWN_HALT = 0.015;   // flatten + halt week at -1.5% peak
const TRANCHE_MINUTES = [10, 50, 90, 130, 170, 210]; // after the open
const FLATTEN_BEFORE_CLOSE_MIN = 15;
const TARGET_FILLS = 16;            // gate is 10; keep a buffer

const log = (...args) => console.log(`[${new Date().toISOString()}]`, ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Session containing `nowMs` (open..close), or null when market closed. */
export function sessionAt(nowMs) {
  for (const s of SESSIONS) {
    if (nowMs >= Date.parse(s.open) && nowMs < Date.parse(s.close)) return s;
  }
  return null;
}

/** Gentle momentum score: fast-vs-slow mean gap plus 30m drift, in bps. */
export function momentumBps(closes) {
  if (!closes || closes.length < 20) return 0;
  const fast = mean(closes.slice(-5));
  const slow = mean(closes.slice(-20));
  const drift = closes[closes.length - 1] / closes[closes.length - 20] - 1;
  return ((fast - slow) / slow + drift * 0.5) * 10000;
}

/** Intraday return since the first close we saw, as a fraction. */
export function dayReturn(closes) {
  if (!closes || closes.length < 2) return 0;
  return closes[closes.length - 1] / closes[0] - 1;
}

/** A name is unbuyable while it is in a steep intraday slide. */
export function inSlide(closes) {
  if (!closes || closes.length < 16) return false;
  const last15 = closes[closes.length - 1] / closes[closes.length - 16] - 1;
  return dayReturn(closes) < -0.008 && last15 < -0.0025;
}

export function tagFor(commit8, n) {
  return `mf1.${commit8}.${n}`;
}

function loadState(path) {
  if (path && existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fresh */ }
  }
  return { seq: 0, lots: [], peakEquity: 0, haltedWeek: false,
           haltedSessions: [], tranchesDone: [], sessionStartEquity: {},
           tradedNotional: 0, lastGuaranteeMs: 0 };
}

function saveState(path, state) {
  if (path) writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

async function api(cfg, path, init = {}) {
  // Retries are safe: GETs are reads and POST /v1/orders is idempotent on
  // client_order_id. The local egress proxy occasionally drops sockets.
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${cfg.base}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
          'user-agent': 'Mozilla/5.0 lantern-steady-equities',
          ...(init.headers ?? {}),
        },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : {};
    } catch (err) {
      lastErr = err;
      if (/^HTTP 4/.test(err.message)) throw err; // client errors will not heal
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** Yahoo 1-minute closes for one symbol; returns {price, closes} or null. */
async function fetchYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1m&range=1d`;
  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
      break;
    } catch (err) {
      if (attempt === 2) throw err;
      await sleep(1200 * (attempt + 1));
    }
  }
  if (!res.ok) throw new Error(`yahoo HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((v) => Number.isFinite(v) && v > 0);
  const price = Number(result?.meta?.regularMarketPrice) || closes[closes.length - 1];
  if (!Number.isFinite(price) || price <= 0) return null;
  return { price, closes: closes.length ? closes : [price] };
}

async function refreshPrices(cfg, cache) {
  for (const symbol of cfg.universe) {
    try {
      const got = cfg.dryRun ? mockQuote(symbol) : await fetchYahoo(symbol);
      if (got) cache.set(symbol, { ...got, at: Date.now() });
    } catch (err) {
      log(`price feed ${symbol} failed (${err.message}); using cache if any`);
    }
  }
  return cache;
}

// Deterministic gentle mock for DRY_RUN self-testing (no orders placed).
let mockTick = 0;
function mockQuote(symbol) {
  const base = { SPY: 700, QQQ: 650, DIA: 480, IWM: 250, AAPL: 340, MSFT: 460, NVDA: 140 }[symbol] ?? 100;
  const closes = [];
  for (let i = 0; i < 60; i++) {
    closes.push(base * (1 + 0.0006 * Math.sin(i / 9) + i * 0.000012));
  }
  mockTick += 1;
  const price = closes[closes.length - 1] * (1 + 0.0002 * Math.sin(mockTick / 3));
  return { price, closes: [...closes, price] };
}

async function placeOrder(cfg, state, order) {
  state.seq += 1;
  const clientOrderId = tagFor(cfg.commit8, state.seq);
  const body = { client_order_id: clientOrderId, asset_class: 'stock',
                 type: 'market', time_in_force: 'day', extended_hours: false, ...order };
  saveState(cfg.stateFile, state); // persist counter before sending: no reuse
  if (cfg.dryRun) {
    log(`DRY order ${body.side} ${body.symbol} ${body.notional ?? body.qty} id=${clientOrderId}`);
    return { order: { status: 'dry' } };
  }
  try {
    const accepted = await api(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log(`order ${body.side} ${body.symbol} ${body.notional ?? body.qty} id=${clientOrderId} ` +
        `status=${accepted.order?.status} order=${accepted.order?.id ?? ''}`);
    return accepted;
  } catch (err) {
    // Idempotent client_order_id: one retry with the identical body is safe.
    log(`order ${clientOrderId} failed (${err.message}); retrying identical body once`);
    await sleep(3000);
    const accepted = await api(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log(`order ${body.side} ${body.symbol} id=${clientOrderId} status=${accepted.order?.status} (retry)`);
    return accepted;
  }
}

async function countWindowFills(cfg) {
  if (cfg.dryRun) return 0;
  try {
    const page = await api(cfg, '/v1/fills?limit=500');
    const items = page.items ?? [];
    return items.filter((f) => f.asset_class === 'stock').length;
  } catch (err) {
    log(`fills read failed (${err.message})`);
    return -1;
  }
}

async function cycle(cfg, state, cache, session) {
  const now = Date.now();
  const openMs = Date.parse(session.open);
  const closeMs = Date.parse(session.close);
  const minute = Math.floor((now - openMs) / 60000);
  const minutesToClose = Math.floor((closeMs - now) / 60000);
  await refreshPrices(cfg, cache);

  const account = cfg.dryRun
    ? { equity: '100000', cash: '100000', fees_total: '0' }
    : await api(cfg, '/v1/account');
  const equity = Number(account.equity);
  const fees = Number(account.fees_total ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  if (!(session.date in state.sessionStartEquity)) {
    state.sessionStartEquity[session.date] = equity;
    log(`session ${session.date} start equity=${equity.toFixed(2)}`);
  }

  const posPage = cfg.dryRun ? { items: [] } : await api(cfg, '/v1/positions');
  const positions = new Map((posPage.items ?? [])
    .filter((p) => p.asset_class === 'stock' && Number(p.qty) !== 0)
    .map((p) => [p.symbol, { qty: Number(p.qty), avgCost: Number(p.avg_cost),
                              mark: p.mark_price != null ? Number(p.mark_price) : null }]));
  const gross = [...positions.values()]
    .reduce((sum, p) => sum + Math.abs(p.qty) * (p.mark ?? p.avgCost), 0);

  const priceLine = cfg.universe.map((s) => {
    const q = cache.get(s);
    return q ? `${s}=${q.price.toFixed(2)}(${momentumBps(q.closes).toFixed(1)}bp)` : `${s}=?`;
  }).join(' ');
  log(`${session.date} min=${minute} toClose=${minutesToClose} equity=${equity.toFixed(2)} ` +
      `gross=${gross.toFixed(0)} fees=${fees} ${priceLine}`);

  // Fee-aware take-profit: widen if venue fees are material vs traded size.
  const feeBps = state.tradedNotional > 0 ? (fees / state.tradedNotional) * 10000 : 0;
  const takeProfit = feeBps > 4 ? TAKE_PROFIT + feeBps / 10000 : TAKE_PROFIT;

  // --- drawdown breakers ---------------------------------------------------
  const sessionDd = 1 - equity / state.sessionStartEquity[session.date];
  if (sessionDd >= SESSION_DRAWDOWN_HALT && !state.haltedSessions.includes(session.date)) {
    state.haltedSessions.push(session.date);
    log(`session drawdown breaker ${session.date}: ${(sessionDd * 100).toFixed(2)}%; flattening`);
  }
  const totalDd = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  if (totalDd >= TOTAL_DRAWDOWN_HALT && !state.haltedWeek) {
    state.haltedWeek = true;
    log(`week drawdown breaker: ${(totalDd * 100).toFixed(2)}% from peak; flattening, halted`);
  }
  const halted = state.haltedWeek || state.haltedSessions.includes(session.date);
  const flattenAll = minutesToClose <= FLATTEN_BEFORE_CLOSE_MIN;

  // --- exits first ---------------------------------------------------------
  for (const [symbol, pos] of positions) {
    const q = cache.get(symbol);
    const price = pos.mark ?? q?.price;
    if (!price || !(pos.qty > 0)) continue;
    const pnl = price / pos.avgCost - 1;
    const lot = state.lots.find((l) => l.symbol === symbol);
    if (lot) lot.peakPnl = Math.max(lot.peakPnl ?? pnl, pnl);
    const ageMin = lot ? (now - lot.at) / 60000 : 999;
    let reason = null;
    if (flattenAll) reason = 'flatten';
    else if (halted) reason = 'drawdown';
    else if (lot?.guarantee && ageMin >= 6) reason = 'guarantee-exit';
    else if (pnl >= takeProfit) reason = 'take-profit';
    else if (pnl <= STOP_LOSS) reason = 'stop-loss';
    else if (lot && (lot.peakPnl ?? 0) >= TRAIL_ARM && pnl <= TRAIL_EXIT) reason = 'trail';
    else if (ageMin >= TIME_EXIT_MIN && pnl > -0.001) reason = 'time';
    else if (ageMin >= TIME_EXIT_MIN + 60) reason = 'time-hard';
    if (!reason) continue;
    await placeOrder(cfg, state, { symbol, side: 'sell', qty: pos.qty.toFixed(6) });
    state.tradedNotional += pos.qty * price;
    state.lots = state.lots.filter((l) => l.symbol !== symbol);
    log(`exit ${symbol} pnl=${(pnl * 100).toFixed(3)}% age=${ageMin.toFixed(0)}m reason=${reason}`);
    positions.delete(symbol);
  }
  if (flattenAll || halted) { saveState(cfg.stateFile, state); return; }
  if (minutesToClose <= FLATTEN_BEFORE_CLOSE_MIN + 20) { saveState(cfg.stateFile, state); return; }

  // --- entries -------------------------------------------------------------
  const trancheKey = (i) => `${session.date}:${i}`;
  const dueTranche = TRANCHE_MINUTES.findIndex(
    (m, i) => minute >= m && m < (closeMs - openMs) / 60000 - 40
      && !state.tranchesDone.includes(trancheKey(i)));
  let wantEntry = dueTranche >= 0;
  let guarantee = false;
  if (!wantEntry && minutesToClose <= 75 && now - (state.lastGuaranteeMs || 0) > 12 * 60000
      && cfg.universe.includes(GUARANTEE_SYMBOL)
      && !positions.has(GUARANTEE_SYMBOL)) {
    const fills = await countWindowFills(cfg);
    const projected = fills + positions.size; // open lots will each sell once
    // Only the final two sessions need the guarantee top-up; earlier
    // sessions accumulate fills from scheduled tranches.
    const sessionsLeft = SESSIONS.filter((s) => Date.parse(s.close) > now).length;
    if (fills >= 0 && projected < TARGET_FILLS && sessionsLeft <= 2) {
      wantEntry = true;
      guarantee = true;
      log(`fill guarantee: fills=${fills} open=${positions.size} projected=${projected} < ${TARGET_FILLS}`);
    }
  }
  if (wantEntry && gross < equity * MAX_GROSS_FRAC) {
    const ranked = SYMBOLS.filter((s) => cfg.universe.includes(s))
      .map((s) => ({ s, q: cache.get(s) }))
      .filter(({ q }) => q && Date.now() - q.at < 10 * 60000)
      .map(({ s, q }) => ({ s, q, score: momentumBps(q.closes), slide: inSlide(q.closes) }))
      .sort((a, b) => b.score - a.score);
    let pick = null;
    if (guarantee) {
      const q = cache.get(GUARANTEE_SYMBOL);
      if (q) pick = { s: GUARANTEE_SYMBOL, q, score: momentumBps(q.closes) };
    } else {
      pick = ranked.find(({ s, slide }) => !slide
        && (positions.get(s)?.qty ?? 0) * (cache.get(s)?.price ?? 0) < equity * MAX_PER_SYMBOL_FRAC)
        ?? null;
    }
    if (pick) {
      const notional = equity * (guarantee ? TRANCHE_FRAC * 0.5 : TRANCHE_FRAC);
      await placeOrder(cfg, state, { symbol: pick.s, side: 'buy', notional: notional.toFixed(2) });
      state.tradedNotional += notional;
      state.lots.push({ symbol: pick.s, at: now, entryPrice: pick.q.price,
                        peakPnl: 0, guarantee: Boolean(guarantee) });
      if (dueTranche >= 0) state.tranchesDone.push(trancheKey(dueTranche));
      if (guarantee) state.lastGuaranteeMs = now;
      log(`entry ${pick.s} notional=${notional.toFixed(2)} score=${pick.score.toFixed(1)}bp ` +
          `${guarantee ? '(guarantee)' : `(tranche ${dueTranche})`}`);
    } else {
      log('entry skipped: no ranked symbol passed slide/exposure filters');
      if (dueTranche >= 0 && minute > TRANCHE_MINUTES[dueTranche] + 25) {
        state.tranchesDone.push(trancheKey(dueTranche)); // do not chase stale
      }
    }
  }
  saveState(cfg.stateFile, state);
}

export function selfTest() {
  const rising = Array.from({ length: 40 }, (_, i) => 100 * (1 + i * 0.0004));
  const falling = Array.from({ length: 40 }, (_, i) => 100 * (1 - i * 0.0006));
  console.assert(momentumBps(rising) > 0, 'rising momentum positive');
  console.assert(momentumBps(falling) < 0, 'falling momentum negative');
  console.assert(inSlide(falling) === true, 'steep fall is a slide');
  console.assert(inSlide(rising) === false, 'rise is not a slide');
  console.assert(tagFor('abcd1234', 7) === 'mf1.abcd1234.7', 'tag shape');
  console.assert(SESSIONS.length === 5, 'five NYSE sessions');
  console.assert(sessionAt(Date.parse('2026-12-24T17:00:00Z'))?.date === '2026-12-24',
    'Dec 24 early-close session open at 17:00Z');
  console.assert(sessionAt(Date.parse('2026-12-24T19:00:00Z')) === null,
    'Dec 24 closed after 18:00Z');
  console.assert(sessionAt(Date.parse('2026-12-25T16:00:00Z')) === null,
    'Christmas Day closed');
  console.assert(sessionAt(Date.parse('2026-12-26T16:00:00Z')) === null,
    'Saturday closed');
  console.assert(TRANCHE_MINUTES.length * SESSIONS.length * 2 >= TARGET_FILLS,
    'scheduled round trips cover fill gate');
  log('selftest ok');
}

async function resolveUniverse(cfg) {
  if (cfg.dryRun) return [...SYMBOLS, GUARANTEE_SYMBOL];
  try {
    const available = new Set();
    let cursor = null;
    for (let pageNo = 0; pageNo < 10; pageNo++) {
      const path = '/v1/instruments?asset_class=stock&limit=500'
        + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const page = await api(cfg, path);
      for (const item of page.items ?? []) available.add(item.symbol);
      cursor = page.next_cursor ?? null;
      if (!cursor || !(page.items ?? []).length) break;
    }
    const universe = [...SYMBOLS, GUARANTEE_SYMBOL].filter((s) => available.has(s));
    log(`instruments: ${available.size} stock symbols; universe=${universe.join(',')}`);
    if (universe.length >= 3) return universe;
    log('universe intersection too small; falling back to full list');
  } catch (err) {
    log(`instruments read failed (${err.message}); using full universe list`);
  }
  return [...SYMBOLS, GUARANTEE_SYMBOL];
}

async function main() {
  if (process.argv.includes('--selftest')) { selfTest(); return; }
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const cfg = {
    base: (process.env.PREDICTED_API_URL || process.env.CT_API_URL
      || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: (process.env.CT_API_KEY ?? '').trim(),
    commit8,
    stateFile: process.env.STATE_FILE?.trim() || null,
    dryRun: process.env.DRY_RUN === '1',
    pollSec: Math.max(20, Number(process.env.POLL_SEC ?? '60')),
    universe: [...SYMBOLS, GUARANTEE_SYMBOL],
  };
  if (!cfg.apiKey && !cfg.dryRun) throw new Error('missing CT_API_KEY');
  cfg.universe = await resolveUniverse(cfg);
  const state = loadState(cfg.stateFile);
  const cache = new Map();
  log(`Lantern bot start commit8=${commit8} dryRun=${cfg.dryRun} seq=${state.seq} ` +
      `universe=${cfg.universe.join(',')}`);

  if (cfg.dryRun) { // a few simulated cycles inside session 1, then exit
    const fake = { ...SESSIONS[0] };
    for (let i = 0; i < 3; i++) {
      // Pretend we are 12 minutes into the session for tranche 0.
      const realNow = Date.now;
      Date.now = () => Date.parse(fake.open) + (12 + i) * 60000;
      try { await cycle(cfg, state, cache, fake); } finally { Date.now = realNow; }
    }
    log('dry run complete');
    return;
  }

  let lastClosedLogMs = 0;
  while (Date.now() < DEADLINE_MS) {
    const session = sessionAt(Date.now());
    if (!session) {
      if (Date.now() - lastClosedLogMs > 30 * 60000) {
        const next = SESSIONS.find((s) => Date.parse(s.open) > Date.now());
        log(`market closed; next session ${next ? `${next.date} opens ${next.open}` : 'none'}; ` +
            `seq=${state.seq}`);
        lastClosedLogMs = Date.now();
      }
      await sleep(Math.min(cfg.pollSec, 60) * 1000);
      continue;
    }
    try {
      await cycle(cfg, state, cache, session);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    await sleep(cfg.pollSec * 1000);
  }
  const fills = await countWindowFills(cfg);
  log(`Lantern bot done; stock fills=${fills} seq=${state.seq}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
