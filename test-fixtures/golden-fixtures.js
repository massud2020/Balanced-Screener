'use strict';
// Deterministic synthetic market data + fingerprint helpers for characterization ("golden") tests.
// No Date.now / Math.random: everything derives from a seed, so results are reproducible.
const crypto = require('crypto');

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const START = Date.UTC(2026, 11, 14, 0, 0, 0) / 1000; // Monday 00:00 UTC

const PROFILES = {
  EURUSD:  { price0: 1.1,   vol: 0.0004, spread: 0.00002 },
  XAUUSD:  { price0: 2000,  vol: 1.2,    spread: 0.05 },
  BTCUSDT: { price0: 40000, vol: 60,     spread: 0 }
};

// Regime-switching M5 series. Trend segments are built from explicit cycles: a with-trend leg,
// then a 3-candle counter pullback and one with-trend impulse (the "3+1" shape). Range segments
// are mean-reverting oscillations that periodically poke outside Bollinger bands.
function buildM5(symbol, seed, bars) {
  const prof = PROFILES[symbol];
  const rnd = mulberry32(seed * 7919 + symbol.length);
  const out = [];
  let p = prof.price0, t = START, segLeft = 0, kind = 'trend', dir = 1, level = p;
  let cycle = []; // queue of upcoming candle steps (in vol units) for trend cycles
  const push = (o, c, wickUp, wickDn) => {
    const hi = Math.max(o, c) + wickUp * prof.vol, lo = Math.min(o, c) - wickDn * prof.vol;
    const cd = { time: t, open: o, high: hi, low: lo, close: c, volume: 100 + Math.floor(rnd() * 50) };
    if (prof.spread > 0) { // executable quotes (non-crypto): entry uses open, stop exits use bidLow/askHigh
      const h = prof.spread / 2;
      cd.bidOpen = o - h; cd.askOpen = o + h; cd.bidLow = lo - h; cd.askHigh = hi + h;
    }
    out.push(cd);
    p = c; t += 300;
  };
  while (out.length < bars) {
    if (segLeft <= 0) {
      kind = rnd() < 0.5 ? 'trend' : 'range';
      segLeft = 160 + Math.floor(rnd() * 300);
      dir = rnd() < 0.5 ? -1 : 1; level = p; cycle = [];
    }
    segLeft--;
    if (kind === 'trend') {
      if (!cycle.length) {
        const leg = 7 + Math.floor(rnd() * 8);
        for (let k = 0; k < leg; k++) cycle.push(dir * (0.2 + rnd() * 0.5));
        for (let k = 0; k < 3; k++) cycle.push(-dir * (0.12 + rnd() * 0.18));
        cycle.push(dir * (0.45 + rnd() * 0.5));
      }
      const step = cycle.shift() * prof.vol;
      const o = p; push(o, o + step, rnd() * 0.15, rnd() * 0.15);
    } else {
      const wob = (rnd() - 0.5) * prof.vol * 1.3;
      const kick = rnd() < 0.06 ? (rnd() < 0.5 ? -1 : 1) * prof.vol * (1.5 + rnd() * 1.5) : 0;
      const o = p; push(o, o + (level - o) * 0.07 + wob + kick, rnd() * 0.3, rnd() * 0.3);
    }
  }
  return out;
}

function aggregate(m5, sec) {
  const out = [];
  for (const c of m5) {
    const bucket = Math.floor(c.time / sec) * sec;
    const last = out[out.length - 1];
    if (!last || last.time !== bucket) {
      out.push({ time: bucket, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
    } else {
      last.high = Math.max(last.high, c.high); last.low = Math.min(last.low, c.low);
      last.close = c.close; last.volume += c.volume;
    }
  }
  return out;
}

const r8 = (x) => (typeof x === 'number' && Number.isFinite(x)) ? Math.round(x * 1e8) / 1e8 : x;
// 'correlationGroup' is excluded on purpose: the correlation rule is governed (and tested) separately in
// engine.phase4 / btengine.phase4, so a change there must not invalidate the Trend/Range golden baseline.
const SKIP_KEYS = new Set(['correlationGroup']);
function norm(v) {
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) { if (!SKIP_KEYS.has(k)) o[k] = norm(v[k]); } return o; }
  return r8(v);
}
const sha = (obj) => crypto.createHash('sha256').update(JSON.stringify(norm(obj))).digest('hex').slice(0, 16);

const ZERO_COST = { spreadPips: 0, commissionPips: 0, slippagePips: 0 };
const OPTION_SETS = {
  trend_gates_on:  { ...ZERO_COST, mode: 'pattern' },
  trend_permissive:{ ...ZERO_COST, mode: 'pattern', h1: false, m15: false, pa: false, nc: false, rsi: false, adx: false, maxDistATR: 0 },
  range_pending:   { ...ZERO_COST, mode: 'range' },
  auto_regime:     { ...ZERO_COST },
  regime_h1:       { ...ZERO_COST, regimeSelector: 'h1', h1AdxThreshold: 25 },
  regime_m5:       { ...ZERO_COST, regimeSelector: 'm5' }
};

function fingerprintBacktest(Backtest, symbol, optName, seeds, bars) {
  const perSeed = {};
  for (const seed of seeds) {
    const m5 = buildM5(symbol, seed, bars);
    const trades = Backtest.runBacktestOnSymbol(symbol, m5, aggregate(m5, 900), aggregate(m5, 3600), { ...OPTION_SETS[optName], costR: 0 });
    const why = {}; let longs = 0, shorts = 0, sumR = 0;
    for (const tr of trades) {
      if (tr.side === 'LONG') longs++; else if (tr.side === 'SHORT') shorts++;
      const w = String(tr.why || tr.exitReason || tr.status || 'NA'); why[w] = (why[w] || 0) + 1;
      sumR += Number(tr.r != null ? tr.r : (tr.R != null ? tr.R : 0)) || 0;
    }
    perSeed[seed] = { n: trades.length, longs, shorts, sumR: r8(sumR), why: norm(why), sha: sha(trades) };
  }
  return perSeed;
}

function fingerprintEvaluate(Engine, symbol, optName, seeds, bars, every) {
  const perSeed = {};
  for (const seed of seeds) {
    const m5 = buildM5(symbol, seed, bars), m15 = aggregate(m5, 900), h1 = aggregate(m5, 3600);
    const sig = { LONG: 0, SHORT: 0 }, fails = {}, modes = {}, pend = {}, rows = [];
    let pending = null;
    for (let i = 250; i < m5.length - 1; i += every) {
      const now = m5[i].time + 300 + 1;
      const opts = { ...OPTION_SETS[optName], __useRangePending: true, __rangePending: pending };
      const r = Engine.evaluate(symbol, m5.slice(0, i + 1), m15.filter(c => c.time + 900 <= now), h1.filter(c => c.time + 3600 <= now), opts, now);
      pending = (r && r.mode === 'range') ? (r.pendingRange || null) : null;
      if (!r) continue;
      if (r.side) sig[r.side]++;
      if (r.fail) { const f = String(r.fail).slice(0, 60); fails[f] = (fails[f] || 0) + 1; }
      modes[r.mode] = (modes[r.mode] || 0) + 1;
      if (r.pendingStatus) pend[r.pendingStatus] = (pend[r.pendingStatus] || 0) + 1;
      rows.push([r.side, r.mode, r.fail, r.pendingStatus, r.scorePercent, r.sl, r.tp, r.tp1, r.tp2, r.exitPolicy]);
    }
    perSeed[seed] = { sig, modes: norm(modes), pend: norm(pend), failKinds: Object.keys(fails).length, sha: sha(rows) };
  }
  return perSeed;
}

module.exports = { buildM5, aggregate, OPTION_SETS, PROFILES, fingerprintBacktest, fingerprintEvaluate, norm };
