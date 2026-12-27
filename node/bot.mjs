// Arca Equity Steady Week — live paper-trading bot, predicted-stocks-week-01.
//
// Why this shape: the race is scored by annualized MPPM at gamma=10 over
// NYSE session splits. That score punishes a swing far more than it rewards
// one, so the bot is built to bank a small clean profit and then stop
// playing, instead of maximizing expected return. Cash scores exactly par;
// a bleeding long book scores below par. Everything below follows:
//
//   * Hold only the strongest clean uptrends from a liquid mega-cap
//     universe, ranked by volatility-normalized momentum on 5-minute bars
//     (30m/1h/2h, pre/post market included). At most three names, long
//     only, inverse-vol weighted, total exposure capped at 20% of equity
//     and 8% per name. No clean uptrend means cash is the position.
//   * Rebalance rarely and only in size: a trade must clear
//     max($2000, 2% of equity, 10x cumulative venue fees). Our earlier
//     5-minute rotation burned hundreds of dollars in fees; the churn
//     guard exists so reshuffles can never eat the split. Risk exits are
//     exempt and always sell in full.
//   * Stop while ahead: +0.15% profit cuts exposure to a 2% stub, a
//     give-back guard trims when most of the peak is surrendered, and
//     -0.35% flattens the book with a cooldown. The book also flattens
//     into the race close whenever profit is banked.
//   * Venue mechanics, learned live: orders are capped at 10% of
//     last-minute volume (slice to <=$1200, halve on volume_cap refusals
//     down to $25), rate limited near one per second (1.1s pause), and
//     outside the regular NYSE session they must be extended-hours limit
//     orders priced off the last tape print. Every order is tagged
//     mf1.<commit8>.<n> from a persisted counter. A small SPY round-trip
//     heartbeat near the end guarantees the >=10 fills gate.
//
// Data: Yahoo Finance public chart API. Execution: predicted.gg HTTP API.
// Env: CT_API_KEY + RACE_COMMIT8 required; optional RACE_END_ISO,
// POLL_INTERVAL_SEC (1800), MAX_EXPOSURE_FRAC, PROFIT_LOCK_FRAC,
// DRAWDOWN_STOP_FRAC, STATE_FILE, DRY_RUN=1, ONCE=1, PREDICTED_API_URL.
// The key is read from the environment only, never stored in the repo.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC || 1800));
const MAX_EXPOSURE = Math.min(0.6, Math.max(0.02, Number(process.env.MAX_EXPOSURE_FRAC || 0.20)));
const PROFIT_LOCK = Number(process.env.PROFIT_LOCK_FRAC || 0.0015);
const DD_STOP = Number(process.env.DRAWDOWN_STOP_FRAC || 0.0035);
const RACE_END = process.env.RACE_END_ISO ? Date.parse(process.env.RACE_END_ISO) : null;
const STATE_FILE = process.env.STATE_FILE
  || join(dirname(fileURLToPath(import.meta.url)), 'bot-state.json');

// Liquid names on predicted.gg. SPY is only the risk-off gauge and the
// fill heartbeat, never a rotation pick.
const UNIVERSE = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA',
  'AMD', 'AVGO', 'NFLX', 'MU', 'PLTR', 'COIN', 'MSTR'];
const stamp = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh below */ }
  }
  return { seq: 0, fills: 0, peakEquity: 0, stoppedUntil: 0, feesSeen: 0, heartbeats: 0, startedAt: stamp() };
}
const saveState = (st) => writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Two days of Yahoo 5-minute bars including pre/post market, so premarket
// ticks still see a full prior session. Thin or failed symbols are skipped.
async function fetchBars() {
  const out = new Map();
  await Promise.all([...UNIVERSE, 'SPY'].map(async (symbol) => {
    try {
      const url = 'https://query1.finance.yahoo.com/v8/finance/chart/'
        + `${symbol}?interval=5m&range=2d&includePrePost=true`;
      const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
      const data = await res.json();
      const result = data.chart?.result?.[0];
      const stamps = result?.timestamp || [];
      const closes = result?.indicators?.quote?.[0]?.close || [];
      const bars = [];
      for (let i = 0; i < stamps.length; i += 1) {
        if (closes[i] != null && Number.isFinite(closes[i])) bars.push({ t: stamps[i], c: closes[i] });
      }
      if (bars.length >= 30) out.set(symbol, bars.slice(-96));
    } catch { /* skip symbol this tick */ }
  }));
  return out;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values) e = v * k + e * (1 - k);
  return e;
}
const lookbackReturn = (bars, n) => bars[bars.length - 1].c / bars[bars.length - 1 - n].c - 1;

function dailyVolatility(bars) {
  const rets = [];
  for (let i = Math.max(1, bars.length - 36); i < bars.length; i += 1) {
    rets.push(Math.log(bars[i].c / bars[i - 1].c));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) * Math.sqrt(78); // 5m bars to one trading day
}

// Rank by momentum per unit of volatility; the freshest leg counts most.
function rankStocks(barsMap) {
  const rows = [];
  for (const symbol of UNIVERSE) {
    const bars = barsMap.get(symbol);
    if (!bars) continue;
    const closes = bars.map((b) => b.c);
    const price = closes[closes.length - 1];
    const r30 = lookbackReturn(bars, 6);
    const r1h = lookbackReturn(bars, 12);
    const r2h = lookbackReturn(bars, Math.min(24, bars.length - 1));
    const trendUp = price > ema(closes, 24) && ema(closes, 6) > ema(closes, 24);
    const vol = Math.max(dailyVolatility(bars), 0.005);
    rows.push({
      symbol, price, r30, r1h, trendUp, vol,
      score: (2.0 * r30 + 1.5 * r1h + 0.7 * r2h) / vol,
      lastT: bars[bars.length - 1].t,
    });
  }
  return rows.sort((a, b) => b.score - a.score);
}

const PRICES = new Map();
function inRegularSession() {
  const d = new Date();
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  const dow = d.getUTCDay();
  return dow >= 1 && dow <= 5 && minute >= 870 && minute < 1260; // 14:30-21:00Z
}

async function placeOrder(st, { symbol, side, notional, qty }) {
  // Slice notionals under the venue's 10%-of-minute-volume cap.
  if (notional && notional > 1200) {
    await placeOrder(st, { symbol, side, notional: notional / 2 });
    await placeOrder(st, { symbol, side, notional: notional / 2 });
    return;
  }
  st.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${st.seq}`;
  const px = PRICES.get(symbol) || 0;
  const useLimit = !inRegularSession() && px > 0;
  const sizeLabel = notional ? `$${notional.toFixed(2)}` : String(qty);
  if (DRY) {
    console.log(`[dry] ${side} ${symbol} ${sizeLabel} id=${clientOrderId}`);
    saveState(st);
    return;
  }
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'stock',
    side,
    type: useLimit ? 'limit' : 'market',
    time_in_force: 'gtc',
    extended_hours: true,
    ...(useLimit
      ? {
        qty: String(Number((notional ? notional / px : qty).toFixed(6))),
        limit_price: (px * (side === 'buy' ? 1.002 : 0.998)).toFixed(2),
      }
      : notional ? { notional: notional.toFixed(2) } : { qty: String(qty) }),
  };
  let accepted;
  try {
    accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    const msg = String(e.message || e);
    if (notional && notional > 25 && /volume_cap|HTTP 5\d\d/.test(msg)) {
      console.log(`[${stamp()}] retry halved ${side} ${symbol} $${notional.toFixed(2)}: ${msg.slice(0, 120)}`);
      await placeOrder(st, { symbol, side, notional: notional / 2 });
      await placeOrder(st, { symbol, side, notional: notional / 2 });
      return;
    }
    console.log(`[${stamp()}] order refused ${side} ${symbol} ${sizeLabel}: ${msg.slice(0, 160)}`);
    saveState(st);
    await sleep(1100);
    return;
  }
  const status = accepted.order?.status || 'accepted';
  if (status === 'filled' || Number(accepted.order?.filled_qty || 0) > 0) st.fills += 1;
  console.log(`[${stamp()}] ${side} ${symbol} ${sizeLabel} id=${clientOrderId} status=${status} fills=${st.fills}`);
  saveState(st);
  await sleep(1100); // venue order rate limit is roughly one per second
}

// Exposure cap from profit state: lock winners, guard give-back, stop
// drawdown, flatten into the close. Returns the cap as an equity fraction.
function exposureCapFor({ profitFrac, peakProfitFrac, minsLeft, now, st }) {
  let cap = MAX_EXPOSURE;
  if (profitFrac >= PROFIT_LOCK) cap = 0.02;
  else if (profitFrac >= PROFIT_LOCK * 0.65) cap = MAX_EXPOSURE * 0.4;
  if (peakProfitFrac > 0.0008 && profitFrac < peakProfitFrac * 0.45) cap = Math.min(cap, 0.03);
  if (profitFrac <= -DD_STOP) { cap = 0; st.stoppedUntil = now + 60 * 60000; }
  if (now < (st.stoppedUntil || 0) && profitFrac < 0) cap = Math.min(cap, 0.03);
  if (minsLeft < 20 && profitFrac > 0) cap = 0;
  if (minsLeft < 5) cap = 0;
  return cap;
}

async function tick(st) {
  const [account, posList, barsMap] = await Promise.all([
    api('/v1/account'), api('/v1/positions'), fetchBars(),
  ]);
  const equity = Number(account.equity);
  const startEquity = Number(account.starting_cash) || 100000;
  const profitFrac = equity / startEquity - 1;
  st.peakEquity = Math.max(st.peakEquity || 0, equity);
  const peakProfitFrac = st.peakEquity / startEquity - 1;
  const feesTotal = Number(account.fees_total ?? account.total_fees ?? account.fees ?? 0) || 0;
  st.feesSeen = feesTotal;
  const minDelta = Math.max(2000, equity * 0.02, feesTotal * 10); // churn guard

  const positions = new Map((posList.items || [])
    .filter((p) => p.asset_class === 'stock')
    .map((p) => [p.symbol, { qty: Number(p.qty), mark: Number(p.mark_price || 0) }]));
  const heldValue = [...positions.values()].reduce((a, p) => a + p.qty * p.mark, 0);
  const now = Date.now();
  const minsLeft = RACE_END ? (RACE_END - now) / 60000 : Infinity;
  console.log(`[${stamp()}] equity=${equity.toFixed(2)} profit=${(profitFrac * 100).toFixed(3)}% `
    + `held=$${heldValue.toFixed(0)} fills=${st.fills} fees=$${feesTotal.toFixed(2)} `
    + `minDelta=$${minDelta.toFixed(0)} minsLeft=${minsLeft === Infinity ? '?' : minsLeft.toFixed(0)}`);

  let cap = exposureCapFor({ profitFrac, peakProfitFrac, minsLeft, now, st });

  const ranked = rankStocks(barsMap);
  for (const r of ranked) PRICES.set(r.symbol, r.price);
  for (const [symbol, p] of positions) if (p.mark) PRICES.set(symbol, p.mark);
  const spyBars = barsMap.get('SPY');
  if (spyBars?.length) PRICES.set('SPY', spyBars[spyBars.length - 1].c);
  const spyR1h = spyBars && spyBars.length > 12 ? lookbackReturn(spyBars, 12) : 0;
  if (spyR1h < -0.004) cap *= 0.5; // risk-off tape halves exposure

  // Stale tape (market shut): no fresh entries, risk exits still run.
  const newestBar = ranked.reduce((a, r) => Math.max(a, r.lastT), 0);
  const tapeStale = newestBar > 0 && now / 1000 - newestBar > 30 * 60;
  let picks = tapeStale ? []
    : ranked.filter((r) => r.trendUp && r.r1h > 0 && r.r30 > -0.001).slice(0, 3);
  if (picks.length === 0 && !tapeStale && cap > 0.03) {
    // Nothing trends cleanly: only the single strongest name, small, and
    // only while it is still rising. Otherwise cash stays the position.
    const top = ranked[0];
    if (top && top.r30 > 0.0005 && top.r1h > 0) { picks = [top]; cap = Math.min(cap, 0.10); }
  }
  console.log(' ranked:', ranked.slice(0, 5)
    .map((r) => `${r.symbol} score=${r.score.toFixed(2)} r1h=${(r.r1h * 100).toFixed(2)}% trend=${r.trendUp ? 'up' : 'dn'}`)
    .join(' | '), `spyR1h=${(spyR1h * 100).toFixed(2)}%${tapeStale ? ' tape=stale' : ''}`);
  console.log(` exposureCap=${(cap * 100).toFixed(1)}% picks=${picks.map((p) => p.symbol).join(',') || 'cash'}`);

  // Inverse-volatility target notionals, capped per name.
  const targets = new Map();
  if (picks.length && cap > 0) {
    const weightSum = picks.reduce((a, p) => a + 1 / p.vol, 0);
    for (const p of picks) {
      targets.set(p.symbol, Math.min(equity * 0.08, (equity * cap * (1 / p.vol)) / weightSum));
    }
  }

  // Sells first, then buys. Reshuffles must clear minDelta; a full risk
  // exit (cap zero) always sells everything regardless of size.
  for (const symbol of new Set([...positions.keys(), ...targets.keys()])) {
    const pos = positions.get(symbol) || { qty: 0, mark: 0 };
    if (pos.qty <= 0) continue;
    const current = pos.qty * pos.mark;
    const target = targets.get(symbol) || 0;
    const riskExit = target === 0 && cap === 0;
    if (current - target > minDelta || riskExit) {
      const frac = riskExit ? 1 : Math.min(1, (current - target) / current);
      const qty = frac >= 0.999 ? pos.qty : pos.qty * frac;
      await placeOrder(st, { symbol, side: 'sell', qty: Number(qty.toFixed(8)) });
    }
  }
  for (const [symbol, target] of targets) {
    const pos = positions.get(symbol) || { qty: 0, mark: 0 };
    const current = pos.qty * pos.mark;
    if (target - current <= minDelta) continue;
    const delta = target - current;
    if (current === 0 && delta > 2000) {
      // Two tranches on a fresh entry build the fill count the gate needs.
      await placeOrder(st, { symbol, side: 'buy', notional: delta / 2 });
      await placeOrder(st, { symbol, side: 'buy', notional: delta / 2 });
    } else {
      await placeOrder(st, { symbol, side: 'buy', notional: delta });
    }
  }

  // Fill-count heartbeat: tiny SPY round trips if short near the end.
  if (minsLeft < 150 && minsLeft > 25 && st.fills < 12 && (st.heartbeats || 0) < 16) {
    st.heartbeats = (st.heartbeats || 0) + 1;
    const spyPos = positions.get('SPY');
    if (!spyPos || spyPos.qty * spyPos.mark < 300) {
      await placeOrder(st, { symbol: 'SPY', side: 'buy', notional: 250 });
    } else {
      await placeOrder(st, { symbol: 'SPY', side: 'sell', qty: spyPos.qty });
    }
  }
  saveState(st);
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const st = loadState();
  console.log(`Arca Equity Steady Week bot start dry=${DRY} commit8=${COMMIT8} seq=${st.seq} fills=${st.fills}`);
  for (;;) {
    try { await tick(st); } catch (e) { console.error('tick error:', e.message); }
    if (ONCE) break;
    if (RACE_END && Date.now() > RACE_END) { console.log('race end reached, exiting'); break; }
    await sleep(POLL_SEC * 1000);
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
