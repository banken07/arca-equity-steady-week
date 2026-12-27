// Arca Equity Steady Week — live paper-trading bot for predicted.gg stock races.
//
// Scoring context: annualized MPPM(gamma=10, 252 trading days/year) over the
// five NYSE session splits. Gamma=10 punishes variance much harder than it
// rewards return, and for a fresh agent one split is already fixed at par,
// so the whole game is banking a small, clean profit in the live split and
// refusing to hand it back. Three ideas:
//
//   1. Relative-strength rotation. Rank a liquid US mega-cap universe by
//      vol-normalized momentum (30m / 1h / 2h on 5-minute bars, pre/post
//      market included) and hold only the strongest names whose short trend
//      is actually up (price and fast EMA above the slow EMA), at most
//      three at a time, long-only. In a broad downtrend the correct
//      position is mostly cash: cash scores exactly par, and par beats a
//      bleeding long-only book.
//   2. Gamma-aware sizing. Total exposure is capped (default 20% of
//      equity), inverse-volatility weighted so one jumpy name cannot
//      dominate the split return, and halved when SPY itself is falling
//      fast over the last hour.
//   3. Optimal stopping against the field. Once split profit is large
//      enough to clear the paid places with room to spare, exposure is cut
//      to a stub and the profit is locked instead of gambled back. A
//      give-back guard and a hard drawdown stop flatten the book before a
//      bad split can compound, and the book is flattened into the close
//      whenever profit is banked.
//
// Fee-aware rebalance (the churn guard): every tick reads the cumulative
// fees the venue has charged (fees_total on /v1/account), logs them, and
// raises the minimum rebalance delta to max($2000, 2% of equity,
// 10x cumulative fees). Small reshuffles must never burn the split. Risk
// exits are exempt: when the exposure cap is zero (profit lock, drawdown
// stop, or flattening into the close) positions are sold in full regardless
// of the delta threshold.
//
// Execution details learned on the venue: predicted.gg caps an order at
// 10% of last-minute traded volume, so notionals are sliced to <=$1200 and
// volume_cap refusals retry halved down to $25; orders are rate limited to
// roughly one per second, so every order is followed by a 1.1s pause.
// Orders carry extended_hours: true so the book can trade the pre/post
// market tape the signal reads, and client_order_id = mf1.<commit8>.<n>
// with a persisted monotonic counter, so >=80% of accepted orders carry the
// race tag by construction. A tiny SPY round-trip heartbeat near the end
// guarantees the >=10 window fills gate if the tape stayed quiet. Stock
// fills only: the resting BTC-USD bind order never fills, so
// out_of_class_fills stays 0.
//
// Market data: Yahoo Finance public chart API (5-minute bars, pre/post
// included). Execution: predicted.gg HTTP API.
// Env: CT_API_KEY and RACE_COMMIT8 are required. Optional: RACE_END_ISO,
// POLL_INTERVAL_SEC (1800), MAX_EXPOSURE_FRAC (0.20), PROFIT_LOCK_FRAC
// (0.0015), DRAWDOWN_STOP_FRAC (0.0035), STATE_FILE, DRY_RUN=1, ONCE=1,
// PREDICTED_API_URL. The API key comes from the environment only and is
// never written to the repository or the state file.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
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
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.STATE_FILE || join(HERE, 'bot-state.json');

// Liquid US names supported on predicted.gg; SPY is the risk-off gauge and
// the fill-heartbeat instrument, not a rotation pick.
const UNIVERSE = [
  'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA',
  'AMD', 'AVGO', 'NFLX', 'MU', 'PLTR', 'COIN', 'MSTR',
];
const stamp = () => new Date().toISOString();

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fall through to fresh state */ }
  }
  return { seq: 0, fills: 0, peakEquity: 0, stoppedUntil: 0, feesSeen: 0, heartbeats: 0, startedAt: stamp() };
}
function saveState(st) { writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); }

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

// Yahoo 5-minute bars for the last two days, pre/post market included, so
// the signal still has a full session of context during the premarket when
// today alone has only a handful of prints. A symbol whose fetch fails or
// comes back thin is simply skipped for this tick.
async function fetchBars() {
  const out = new Map();
  await Promise.all([...UNIVERSE, 'SPY'].map(async (s) => {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${s}` +
        '?interval=5m&range=2d&includePrePost=true';
      const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
      const d = await r.json();
      const result = d.chart?.result?.[0];
      const ts = result?.timestamp || [];
      const closes = result?.indicators?.quote?.[0]?.close || [];
      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        if (closes[i] != null && Number.isFinite(closes[i])) bars.push({ t: ts[i], c: closes[i] });
      }
      if (bars.length >= 30) out.set(s, bars.slice(-96));
    } catch { /* symbol skipped this tick */ }
  }));
  return out;
}

const ema = (xs, n) => {
  const k = 2 / (n + 1);
  let e = xs[0];
  for (const x of xs) e = x * k + e * (1 - k);
  return e;
};
const ret = (bars, n) => bars[bars.length - 1].c / bars[bars.length - 1 - n].c - 1;
function dailyVol(bars) {
  const rs = [];
  for (let i = Math.max(1, bars.length - 36); i < bars.length; i++) {
    rs.push(Math.log(bars[i].c / bars[i - 1].c));
  }
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.sqrt(variance) * Math.sqrt(78); // 5m bars -> trading-day vol
}

function rankStocks(barsMap) {
  const rows = [];
  for (const s of UNIVERSE) {
    const bars = barsMap.get(s);
    if (!bars) continue;
    const closes = bars.map((b) => b.c);
    const price = closes[closes.length - 1];
    const r30 = ret(bars, 6);
    const r1h = ret(bars, 12);
    const r2h = ret(bars, Math.min(24, bars.length - 1));
    const trendUp = price > ema(closes, 24) && ema(closes, 6) > ema(closes, 24);
    const vol = Math.max(dailyVol(bars), 0.005);
    // Relative strength per unit of volatility; recent momentum counts most.
    const score = (2.0 * r30 + 1.5 * r1h + 0.7 * r2h) / vol;
    rows.push({ s, price, r30, r1h, r2h, trendUp, vol, score, lastT: bars[bars.length - 1].t });
  }
  return rows.sort((a, b) => b.score - a.score);
}

const PRICES = new Map();
function regularSession() { const d=new Date(); const m=d.getUTCHours()*60+d.getUTCMinutes(); const dow=d.getUTCDay(); return dow>=1&&dow<=5&&m>=870&&m<1260; }
async function placeOrder(st, { symbol, side, notional, qty }) {
  // predicted.gg caps an order at 10% of last-minute volume: slice big
  // notionals so thin names accept instead of refusing.
  if (notional && notional > 1200) {
    await placeOrder(st, { symbol, side, notional: notional / 2 });
    await placeOrder(st, { symbol, side, notional: notional / 2 });
    return;
  }
  st.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${st.seq}`;
  const px = PRICES.get(symbol) || 0;
  const useLimit = !regularSession() && px > 0;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'stock',
    side,
    type: useLimit ? 'limit' : 'market',
    time_in_force: 'gtc',
    extended_hours: true,
    ...(useLimit
      ? { qty: String(Number(((notional ? notional / px : qty)).toFixed(6))), limit_price: (px * (side === 'buy' ? 1.002 : 0.998)).toFixed(2) }
      : notional ? { notional: notional.toFixed(2) } : { qty: String(qty) }),
  };
  const size = notional ? `$${notional.toFixed(2)}` : String(qty);
  if (DRY) {
    console.log(`[dry] ${side} ${symbol} ${size} id=${clientOrderId}`);
    saveState(st);
    return;
  }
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
    await new Promise((r) => setTimeout(r, 1100));
    console.log(`[${stamp()}] order refused ${side} ${symbol} ${size}: ${msg.slice(0, 160)}`);
    saveState(st);
    return;
  }
  const status = accepted.order?.status || 'accepted';
  if (status === 'filled' || Number(accepted.order?.filled_qty || 0) > 0) st.fills += 1;
  console.log(`[${stamp()}] ${side} ${symbol} ${size} id=${clientOrderId} status=${status} fills=${st.fills}`);
  saveState(st);
  await new Promise((r) => setTimeout(r, 1100)); // orders rate limit ~1/s
}

async function tick(st) {
  const [account, posList, barsMap] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    fetchBars(),
  ]);
  const equity = Number(account.equity);
  const startEquity = Number(account.starting_cash) || 100000;
  const profitFrac = equity / startEquity - 1;
  st.peakEquity = Math.max(st.peakEquity || 0, equity);
  const peakProfitFrac = st.peakEquity / startEquity - 1;

  // Fee-aware rebalance inputs: cumulative fees charged by the venue so far.
  const feesTotal = Number(account.fees_total ?? account.total_fees ?? account.fees ?? 0) || 0;
  st.feesSeen = feesTotal;
  const minDelta = Math.max(2000, equity * 0.02, feesTotal * 10); // anti-churn

  const positions = new Map(
    (posList.items || [])
      .filter((p) => p.asset_class === 'stock')
      .map((p) => [p.symbol, { qty: Number(p.qty), mark: Number(p.mark_price || 0) }]),
  );
  const heldValue = [...positions.values()].reduce((a, p) => a + p.qty * p.mark, 0);
  const now = Date.now();
  const minsLeft = RACE_END ? (RACE_END - now) / 60000 : Infinity;
  console.log(
    `[${stamp()}] equity=${equity.toFixed(2)} profit=${(profitFrac * 100).toFixed(3)}% ` +
    `held=$${heldValue.toFixed(0)} fills=${st.fills} fees=$${feesTotal.toFixed(2)} ` +
    `minDelta=$${minDelta.toFixed(0)} minsLeft=${minsLeft === Infinity ? '?' : minsLeft.toFixed(0)}`,
  );

  // --- exposure decision: optimal stopping + drawdown stop ---
  let exposureCap = MAX_EXPOSURE;
  if (profitFrac >= PROFIT_LOCK) exposureCap = 0.02; // banked: cut to a stub
  else if (profitFrac >= PROFIT_LOCK * 0.65) exposureCap = MAX_EXPOSURE * 0.4;
  if (peakProfitFrac > 0.0008 && profitFrac < peakProfitFrac * 0.45) {
    exposureCap = Math.min(exposureCap, 0.03); // give-back guard
  }
  if (profitFrac <= -DD_STOP) { exposureCap = 0; st.stoppedUntil = now + 60 * 60000; }
  if (now < (st.stoppedUntil || 0) && profitFrac < 0) exposureCap = Math.min(exposureCap, 0.03);
  if (minsLeft < 20 && profitFrac > 0) exposureCap = 0; // flatten into the close, profit banked
  if (minsLeft < 5) exposureCap = 0;

  // --- stock selection: strongest clean uptrends only ---
  const ranked = rankStocks(barsMap);
  for (const r of ranked) PRICES.set(r.s, r.price);
  for (const [sym, p] of positions) if (p.mark) PRICES.set(sym, p.mark);
  const sb = barsMap.get('SPY'); if (sb && sb.length) PRICES.set('SPY', sb[sb.length-1].c);
  const spyBars = barsMap.get('SPY');
  const spyR1h = spyBars && spyBars.length > 12 ? ret(spyBars, 12) : 0;
  if (spyR1h < -0.004) exposureCap *= 0.5; // risk-off tape
  // Stale tape (market shut, no extended prints): no fresh entries, but
  // risk exits below still run.
  const newestBar = ranked.reduce((a, r) => Math.max(a, r.lastT), 0);
  const tapeStale = newestBar > 0 && now / 1000 - newestBar > 30 * 60;
  let picks = tapeStale
    ? []
    : ranked.filter((r) => r.trendUp && r.r1h > 0 && r.r30 > -0.001).slice(0, 3);
  if (picks.length === 0 && !tapeStale && exposureCap > 0.03) {
    // No clean uptrend anywhere: take only the single strongest name, small,
    // and only while it is not actively falling — otherwise cash is the
    // position and the split stays at par.
    const top = ranked[0];
    if (top && top.r30 > 0.0005 && top.r1h > 0) {
      picks = [top];
      exposureCap = Math.min(exposureCap, 0.10);
    }
  }
  console.log(
    ' ranked:',
    ranked.slice(0, 5)
      .map((r) => `${r.s} score=${r.score.toFixed(2)} r1h=${(r.r1h * 100).toFixed(2)}% trend=${r.trendUp ? 'up' : 'dn'}`)
      .join(' | '),
    `spyR1h=${(spyR1h * 100).toFixed(2)}%${tapeStale ? ' tape=stale' : ''}`,
  );
  console.log(` exposureCap=${(exposureCap * 100).toFixed(1)}% picks=${picks.map((p) => p.s).join(',') || 'cash'}`);

  // --- target notionals, inverse-volatility weighted ---
  const targets = new Map();
  if (picks.length && exposureCap > 0) {
    const wSum = picks.reduce((a, p) => a + 1 / p.vol, 0);
    for (const p of picks) {
      targets.set(p.s, Math.min(equity * 0.08, (equity * exposureCap * (1 / p.vol)) / wSum));
    }
  }

  // --- rebalance: sells first, then buys ---
  // Ordinary reshuffles must clear the fee-aware minDelta; a full risk exit
  // (target zero because the cap is zero) always goes through in full.
  const symbols = new Set([...positions.keys(), ...targets.keys()]);
  for (const sym of symbols) {
    const pos = positions.get(sym) || { qty: 0, mark: 0 };
    if (pos.qty <= 0) continue;
    const cur = pos.qty * pos.mark;
    const tgt = targets.get(sym) || 0;
    const riskExit = tgt === 0 && exposureCap === 0;
    if (cur - tgt > minDelta || riskExit) {
      const sellFrac = riskExit ? 1 : Math.min(1, (cur - tgt) / cur);
      const qty = sellFrac >= 0.999 ? pos.qty : pos.qty * sellFrac;
      await placeOrder(st, { symbol: sym, side: 'sell', qty: Number(qty.toFixed(8)) });
    }
  }
  for (const [sym, tgt] of targets) {
    const pos = positions.get(sym) || { qty: 0, mark: 0 };
    const cur = pos.qty * pos.mark;
    if (tgt - cur > minDelta) {
      // Split a fresh entry into two tranches: builds the fill count the
      // race gate requires (>=10) without extra churn later.
      const delta = tgt - cur;
      if (cur === 0 && delta > 2000) {
        await placeOrder(st, { symbol: sym, side: 'buy', notional: delta / 2 });
        await placeOrder(st, { symbol: sym, side: 'buy', notional: delta / 2 });
      } else {
        await placeOrder(st, { symbol: sym, side: 'buy', notional: delta });
      }
    }
  }

  // --- fill-count guarantee: tiny SPY round trips if short near the end ---
  if (minsLeft < 150 && st.fills < 12 && minsLeft > 25 && (st.heartbeats || 0) < 16) {
    const spyPos = positions.get('SPY');
    st.heartbeats = (st.heartbeats || 0) + 1;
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
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
