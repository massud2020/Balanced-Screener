// Background scanner for GitHub Actions
// v42: Full MTF (M5, M15, H1) + Partial TP Logic
const fs = require("fs"),
  { evaluate, dropForming, filterCorrelated, getCorrelationGroups, getAssetClass, isInTradingSession } = require("./engine.js"),
  TradePolicy = require("./trade-policy.js"),
  AL = require("./alerts.js");

const { getPreset } = require("./presets.js");
const symbolsModule = require("./symbols.js");
const U = symbolsModule.U || (Array.isArray(symbolsModule) ? symbolsModule : []);

if (!Array.isArray(U) || U.length === 0) {
  console.error("[Fatal] No valid symbols array found in symbols.js.");
  process.exit(1); 
}

const TOK = (process.env.OANDA_TOKEN || "").replace(/[^A-Za-z0-9-]/g, ""), ENV = /live/i.test(process.env.OANDA_ENV || "") ? "live" : "practice";
const OANDA_ACCOUNT_ID = String(process.env.OANDA_ACCOUNT_ID || "").trim();
const F15 = process.env.M15 !== "0", FH1 = process.env.H1 !== "0", RSI_ON = process.env.RSI !== "0";
const RSI_L = +(process.env.RSI_L || 38), RSI_S = +(process.env.RSI_S || 62), STRICT = process.env.H1_STRICT === "1";
const MODES = (process.env.MODES || "pattern,range").split(",").map(x => x.trim()).filter(x => x === "pattern" || x === "range");
if (!MODES.length) MODES.push("pattern");
function enabledModes() { return MODES; }

const METALS = new Set(["XAUUSD", "XAGUSD", "XCUUSD"]),
  COMMS = new Set(["WTICO", "BRENT", "NATGAS", "CORN", "WHEAT", "SOYBEAN", "SUGAR"]),
  INDS = new Set(["SPX500", "NAS100", "US30", "US2000", "DE30", "UK100", "FR40", "EU50", "JP225", "HK33", "AU200"]);
const mktOf = u => u[1] ? "crypto" : METALS.has(u[0]) ? "metal" : COMMS.has(u[0]) ? "commodity" : INDS.has(u[0]) ? "index" : (u[4] && u[4] !== 0) ? "forex" : "stock";
const NAME = { pattern: "روند / الگوی ۳+۱", range: "استراتژی رنج" };

const MAX_HOLD_SEC = 18 * 3600;

async function J(url, o = {}) {
  const r = await fetch(url, { ...o, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

const okx = async (id, bar) => {
  const j = await J(`https://www.okx.com/api/v5/market/candles?instId=${id}&bar=${bar}&limit=300`);
  if (j.code !== "0") return [];
  // Only fully completed OKX candles may advance the persisted trade cursor.
  return j.data.filter(r => String(r[8]) === "1").map(r => ({
    time: +r[0] / 1000, open: +Number(r[1]).toFixed(5), high: +Number(r[2]).toFixed(5), low: +Number(r[3]).toFixed(5), close: +Number(r[4]).toFixed(5)
  })).sort((a, b) => a.time - b.time);
};

const oanda = async (i, g) => {
  const h = ENV === "live" ? "api-fxtrade" : "api-fxpractice";
  const j = await J(`https://${h}.oanda.com/v3/instruments/${i}/candles?granularity=${g}&count=300&price=MBA`, {
    headers: { Authorization: "Bearer " + TOK }
  });
  return j.candles.filter(c => c.complete === true).map(c => ({
    time: Date.parse(c.time) / 1000,
    open: +Number(c.mid.o).toFixed(5), high: +Number(c.mid.h).toFixed(5), low: +Number(c.mid.l).toFixed(5), close: +Number(c.mid.c).toFixed(5),
    bidOpen: c.bid ? +Number(c.bid.o).toFixed(5) : undefined, bidHigh: c.bid ? +Number(c.bid.h).toFixed(5) : undefined, bidLow: c.bid ? +Number(c.bid.l).toFixed(5) : undefined, bidClose: c.bid ? +Number(c.bid.c).toFixed(5) : undefined,
    askOpen: c.ask ? +Number(c.ask.o).toFixed(5) : undefined, askHigh: c.ask ? +Number(c.ask.h).toFixed(5) : undefined, askLow: c.ask ? +Number(c.ask.l).toFixed(5) : undefined, askClose: c.ask ? +Number(c.ask.c).toFixed(5) : undefined
  })).filter(c => isFinite(c.close));
};

function normalizeExecutableQuote(q, nowSec, maxAgeSec = 60) {
  if (!q || typeof q !== "object") return null;
  const bid = Number(q.bid), ask = Number(q.ask);
  let time;
  if (typeof q.time === "string" && !/^\d+(?:\.\d+)?$/.test(q.time.trim())) {
    const parsed = Date.parse(q.time);
    time = Number.isFinite(parsed) ? parsed / 1000 : NaN;
  } else {
    time = Number(q.time);
    if (time > 1e12) time /= 1000;
  }
  const ageSec = Number(nowSec) - time;
  if (![bid, ask, time, ageSec].every(Number.isFinite) || bid <= 0 || ask <= 0 || ask < bid ||
      ageSec < 0 || ageSec > maxAgeSec) return null;
  return { bid, ask, time, ageSec };
}

function validateRangeExecutableEntry(side, sl, _unusedTarget, oneR, quote, maxSpreadR = 0.28) {
  const stop = Number(sl), risk = Number(oneR);
  if (!quote || ![stop, risk, Number(quote.bid), Number(quote.ask)].every(Number.isFinite) || risk <= 0) {
    return { ok: false, reason: "invalid_quote_or_levels" };
  }
  const normalizedSide = String(side || "").toUpperCase();
  if (normalizedSide !== "LONG" && normalizedSide !== "SHORT") {
    return { ok: false, reason: "invalid_side" };
  }
  const entry = normalizedSide === "LONG" ? Number(quote.ask) : Number(quote.bid);
  const correctStop = normalizedSide === "LONG" ? stop < entry : entry < stop;
  if (!correctStop) return { ok: false, reason: "invalid_stop_direction", entry };
  const spreadR = (Number(quote.ask) - Number(quote.bid)) / risk;
  if (!Number.isFinite(spreadR) || spreadR < 0 || spreadR > Number(maxSpreadR)) {
    return { ok: false, reason: "spread_too_wide", entry, spreadR };
  }
  return { ok: true, entry, spreadR };
}

async function fetchExecutableQuote(u) {
  try {
    if (u && u[1]) {
      const j = await J(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(u[1])}`);
      if (j.code !== "0" || !Array.isArray(j.data) || !j.data[0]) return null;
      const ticker = j.data[0];
      return { bid: ticker.bidPx, ask: ticker.askPx, time: ticker.ts };
    }
    if (u && u[4] && TOK && OANDA_ACCOUNT_ID) {
      const host = ENV === "live" ? "api-fxtrade" : "api-fxpractice";
      const j = await J(`https://${host}.oanda.com/v3/accounts/${encodeURIComponent(OANDA_ACCOUNT_ID)}/pricing?instruments=${encodeURIComponent(u[4])}`, {
        headers: { Authorization: "Bearer " + TOK }
      });
      const price = j.prices && j.prices[0];
      if (!price || !Array.isArray(price.bids) || !price.bids.length || !Array.isArray(price.asks) || !price.asks.length) return null;
      const bid = Math.max(...price.bids.map(x => Number(x.price)).filter(Number.isFinite));
      const ask = Math.min(...price.asks.map(x => Number(x.price)).filter(Number.isFinite));
      return { bid, ask, time: price.time };
    }
  } catch (e) {}
  return null;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
async function yh(sy, iv, rg) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sy)}?interval=${iv}&range=${rg}&includePrePost=false`;
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  const res = j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error("yahoo: empty");
  const q = res.indicators.quote[0], o = [];
  (res.timestamp || []).forEach((t, i) => {
    if ([q.open[i], q.high[i], q.low[i], q.close[i]].every(v => v != null))
      o.push({ time: t, open: +Number(q.open[i]).toFixed(5), high: +Number(q.high[i]).toFixed(5), low: +Number(q.low[i]).toFixed(5), close: +Number(q.close[i]).toFixed(5) });
  });
  return o;
}

// 🛠 آپدیت: پشتیبانی از M15
async function tf(u, which) {
  let a = []; const why = [];
  if (u[4] && TOK) {
    try {
      a = await oanda(u[4], which === "5m" ? "M5" : which === "15m" ? "M15" : "H1");
      if (a.length >= 50) { a._src = "oanda"; return a; }
      why.push("oanda:" + a.length + " bars (<50)");
    } catch (e) { why.push("oanda:" + e.message); }
  } else if (u[4]) why.push("oanda:no token");
  if (u[1]) {
    try {
      a = await okx(u[1], which === "5m" ? "5m" : which === "15m" ? "15m" : "1H");
      if (a.length) { a._src = "okx"; return a; }
      why.push("okx:empty");
    } catch (e) { why.push("okx:" + e.message); }
  }
  if (u[2]) {
    try {
      const y = await yh(u[2], which === "5m" ? "5m" : which === "15m" ? "15m" : "1h", which === "5m" ? "5d" : which === "15m" ? "60d" : "6mo");
      if (y.length > (a.length || 0)) { a = y; a._src = "yahoo"; }
      else why.push("yahoo:not longer");
    } catch (e) { why.push("yahoo:" + e.message); }
  }
  if (why.length) console.log("[src]", u[0], which, "->", a._src || "NONE", "|", why.join("; "));
  return a;
}

async function fetchOandaBarsForActive(activeMap) {
  const out = {};
  if (!TOK) return out;
  const byId = new Map(U.map(u => [u[0], u]));
  const ids = Object.keys(activeMap || {});
  await Promise.all(ids.map(async (id) => {
    const u = byId.get(id);
    if (!u || !u[4]) return;
    try { const bars = await oanda(u[4], "M5"); if (bars && bars.length) out[id] = bars; } catch (e) {}
  }));
  return out;
}

// 🛠 آپدیت کش برای M15
const DC = new Map(), slot5 = t => Math.floor((t - 20) / 300), slot15 = t => Math.floor((t - 20) / 900);
async function loadCached(u, now) {
  const c = DC.get(u[0]) || {};
  const cachedASrc = String(c.aSrc || (c.a && c.a._src) || "").toLowerCase();
  if (c.a && cachedASrc) c.a._src = cachedASrc;
  const backoff = c.fail && now - c.try5 < 120;
  const need5 = (!c.a || slot5(now) > slot5(c.t5)) && !backoff;
  const need15 = (!c.m15 || slot15(now) > slot15(c.t15)) && !backoff;
  const need1 = (!c.h || now - c.t1 > (u[1] ? 600 : 3300)) && !backoff;
  if (!need5 && !need15 && !need1) return [c.a || [], c.m15 || [], c.h || []];
  const e = { ...c }; e.try5 = now;
  await Promise.all([
    need5 && tf(u, "5m").then(a => { if (a.length >= 50) { e.a = a; e.aSrc = String(a._src || "").toLowerCase(); e.t5 = now; e.fail = 0; } else e.fail = (c.fail || 0) + 1; }).catch(() => { e.fail = (c.fail || 0) + 1; }),
    need15 && tf(u, "15m").then(m => { if (m.length >= 50) { e.m15 = m; e.t15 = now; } }).catch(() => {}),
    need1 && tf(u, "1h").then(h => { if (h.length) { e.h = h; e.t1 = now; } }).catch(() => {}),
  ]);
  DC.set(u[0], e);
  const resultA = e.a || [];
  const resultASrc = String(e.aSrc || (resultA && resultA._src) || "").toLowerCase();
  if (resultASrc) resultA._src = resultASrc;
  return [resultA, e.m15 || [], e.h || []];
}

const TH_SIG = String(process.env.TELEGRAM_SIGNALS_THREAD_ID || process.env.TELEGRAM_SIGNAL_THREAD_ID || process.env.TELEGRAM_THREAD_ID || "").trim();
const TH_ALR = String(process.env.TELEGRAM_ALERTS_THREAD_ID || process.env.TELEGRAM_ALERT_THREAD_ID || "").trim();
const tgSleep = ms => new Promise(r => setTimeout(r, ms));

async function tg(text, thread) {
  const TOKEN = process.env.TELEGRAM_TOKEN, CHAT_ID = process.env.TELEGRAM_CHAT_ID;
  if (!TOKEN || !CHAT_ID) return false;
  const url = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
  let th = /^\d+$/.test(thread || "") ? +thread : null;
  for (let i = 0; i < 4; i++) {
    const body = { chat_id: String(CHAT_ID).trim(), text };
    if (th) body.message_thread_id = th;
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) return true;
      if (r.status === 429) { await tgSleep((((j.parameters || {}).retry_after) || 3) * 1000 + 300); continue; }
      if (r.status === 400 && th && /thread/i.test(j.description || "")) { th = null; continue; }
      return false;
    } catch (e) { await tgSleep(1000); }
  }
  return false;
}
const fd = (x, d) => (x == null || !isFinite(x)) ? "-" : (d == null ? String(+Number(x).toPrecision(7)) : Number(x).toFixed(d));

const path = require("path");
const crypto = require("crypto");

const STATE_SCHEMA_VERSION = 1;
const DATA_FILE = path.resolve("data.json");
const MARKER_FILE = path.resolve("state_initialized.json");
const BACKUP_FILE = path.resolve("data.json.last-known-good.bak");
const MIGRATION_TRANSACTION_FILE = path.resolve("state_migration.transaction.json");

let DATA_ENVELOPE = null;
const IS_JEST_TEST =
  process.env.NODE_ENV === "test" &&
  typeof process.env.JEST_WORKER_ID === "string";
let PRODUCTION_PERSISTENCE_READY = false;
let TEST_STATE_READY = false;

function isRecord(x) {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function positiveFinite(x) {
  return typeof x === "number" && Number.isFinite(x) && x > 0;
}
function finiteNumber(x) {
  return typeof x === "number" && Number.isFinite(x);
}
function validId(x) {
  return typeof x === "string" && x.trim().length > 0;
}
function persistenceError(message) {
  const e = new Error(message);
  e.persistenceFatal = true;
  return e;
}
function requireCondition(ok, message) {
  if (!ok) throw new Error(message);
}
function validateMarker(m) {
  requireCondition(isRecord(m), "marker must be an object");
  requireCondition(m.markerVersion === 1, "unsupported markerVersion");
  requireCondition(m.stateSchemaVersion === STATE_SCHEMA_VERSION, "unsupported marker stateSchemaVersion");
  requireCondition(validId(m.initializationId), "invalid marker initializationId");
  requireCondition(
    typeof m.initializedAt === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(m.initializedAt) &&
    Number.isFinite(Date.parse(m.initializedAt)),
    "invalid marker initializedAt"
  );
  return true;
}
function validateActiveTrade(id, a) {
  requireCondition(validId(id) && isRecord(a), "invalid active trade record");
  if (Object.prototype.hasOwnProperty.call(a, "id")) {
    requireCondition(a.id === id, "active trade id does not match map key: " + id);
  }
  requireCondition(a.side === "LONG" || a.side === "SHORT", "invalid active side: " + id);
  requireCondition(positiveFinite(a.entry) && positiveFinite(a.sl), "invalid active entry/sl: " + id);
  requireCondition(
    a.side === "LONG" ? a.sl < a.entry : a.sl > a.entry,
    "initial active SL direction invalid: " + id
  );
  requireCondition(["trend", "pattern", "range"].includes(a.mode), "invalid active mode: " + id);
  requireCondition(positiveFinite(a.time), "invalid active time: " + id);
  if (a.bt !== undefined) {
    requireCondition(positiveFinite(a.bt), "invalid active bt: " + id);
  }
  if (a.lastProcessedBarTime !== undefined && a.lastProcessedBarTime !== null) {
    requireCondition(positiveFinite(a.lastProcessedBarTime), "invalid lastProcessedBarTime: " + id);
    requireCondition(a.lastProcessedBarTime >= (a.bt || a.time), "lastProcessedBarTime precedes trade start: " + id);
  }
  requireCondition(a.policyVersion === 3, "unsupported active policyVersion for " + id + ": " + String(a.policyVersion));
  if (a.policyOpts !== undefined) {
    requireCondition(isRecord(a.policyOpts), "invalid policyOpts: " + id);
  }
  if (a.tp !== undefined && a.tp !== null) {
    requireCondition(positiveFinite(a.tp), "invalid active tp: " + id);
    if (a.mode === "range") {
      requireCondition(a.side === "LONG" ? a.tp > a.entry : a.tp < a.entry, "invalid active TP direction: " + id);
    }
  }
  if (a.structuralSl !== undefined && a.structuralSl !== null) requireCondition(positiveFinite(a.structuralSl), "invalid structuralSl: " + id);
  const trailingActive = a.trailingActive === true;
  if (a.trailingActive !== undefined) {
    requireCondition(typeof a.trailingActive === "boolean", "invalid trailingActive: " + id);
  }
  if (a.peakPrice !== undefined) {
    requireCondition(positiveFinite(a.peakPrice), "invalid peakPrice: " + id);
    requireCondition(
      a.side === "LONG" ? a.peakPrice >= a.entry : a.peakPrice <= a.entry,
      "peakPrice is not favorable to trade side: " + id
    );
  }
  if (a.currentSl !== undefined) {
    requireCondition(positiveFinite(a.currentSl), "invalid currentSl: " + id);
    requireCondition(
      a.side === "LONG"
        ? a.currentSl >= a.sl && (trailingActive ? a.currentSl >= a.entry && a.peakPrice !== undefined && a.currentSl <= a.peakPrice : a.currentSl <= a.entry)
        : a.currentSl <= a.sl && (trailingActive ? a.currentSl <= a.entry && a.peakPrice !== undefined && a.currentSl >= a.peakPrice : a.currentSl >= a.entry),
      "currentSl outside valid stop range: " + id
    );
  }
  if (a.movedToBE !== undefined) {
    requireCondition(typeof a.movedToBE === "boolean", "invalid movedToBE: " + id);
    if (a.movedToBE) {
      requireCondition(
        a.currentSl !== undefined && (a.side === "LONG" ? a.currentSl >= a.entry : a.currentSl <= a.entry),
        "movedToBE requires currentSl at or beyond entry: " + id
      );
    }
  }
  if (trailingActive) {
    requireCondition(a.mode !== "range" && a.movedToBE === true, "invalid trailing state for mode/BE: " + id);
    requireCondition(a.currentSl !== undefined && a.peakPrice !== undefined, "trailing state missing stop/peak price: " + id);
  }
  if (a.currentR !== undefined) requireCondition(finiteNumber(a.currentR), "invalid currentR: " + id);
  if (a.peakFav !== undefined) requireCondition(finiteNumber(a.peakFav) && a.peakFav >= 0, "invalid peakFav: " + id);
  if (a.tp1Hit !== undefined) requireCondition(typeof a.tp1Hit === "boolean", "invalid tp1Hit: " + id);
  if (a.atr !== undefined) requireCondition(positiveFinite(a.atr), "invalid active atr: " + id);
  if (a.signalClose !== undefined) {
    requireCondition(positiveFinite(a.signalClose), "invalid signalClose: " + id);
  }
}
function validateRangePending(id, p) {
  requireCondition(validId(id) && isRecord(p), "invalid rangePending record");
  if (p.phase === "breakout") {
    requireCondition(isRecord(p.pending), "invalid breakout pending payload: " + id);
    const b = p.pending;
    requireCondition(b.side === "LONG" || b.side === "SHORT", "invalid breakout side: " + id);
    requireCondition(positiveFinite(b.breakoutTime), "invalid breakoutTime: " + id);
    requireCondition(positiveFinite(b.breakoutLow) && positiveFinite(b.breakoutHigh), "invalid breakout levels: " + id);
    requireCondition(b.breakoutLow <= b.breakoutHigh, "breakoutLow exceeds breakoutHigh: " + id);
    requireCondition(positiveFinite(b.breakoutAtr), "invalid breakoutAtr: " + id);
    return;
  }
  if (p.phase === "ready") {
    requireCondition(p.side === "LONG" || p.side === "SHORT", "invalid ready side: " + id);
    for (const k of ["sl", "oneR", "atr", "signalEntry"]) {
      requireCondition(positiveFinite(p[k]), "invalid ready " + k + ": " + id);
    }
    requireCondition(
      p.tp === null || positiveFinite(p.tp),
      "invalid ready tp: " + id
    );
    const structuralSl = Number(p.structuralSl ?? p.sl);
    requireCondition(positiveFinite(structuralSl), "invalid ready structuralSl: " + id);
    requireCondition(
      p.side === "LONG"
        ? structuralSl < p.signalEntry && (p.tp === null || p.tp > p.signalEntry)
        : structuralSl > p.signalEntry && (p.tp === null || p.tp < p.signalEntry),
      "invalid ready SL/TP direction: " + id
    );
    requireCondition(positiveFinite(p.confirmationTime), "invalid confirmationTime: " + id);
    requireCondition(p.entryStartTime === p.confirmationTime + 300, "invalid entryStartTime: " + id);
    requireCondition(p.expiresAt === p.confirmationTime + 600, "invalid expiresAt: " + id);
    requireCondition(Array.isArray(p.checks), "invalid ready checks: " + id);
    for (const c of p.checks) {
      requireCondition(isRecord(c) && Object.prototype.hasOwnProperty.call(c, "l"), "invalid ready check label: " + id);
      requireCondition(c.o === 0 || c.o === 1, "invalid ready check outcome: " + id);
    }
    return;
  }
  throw new Error("unsupported rangePending phase for " + id);
}
function validateState(state) {
  requireCondition(isRecord(state), "state must be an object");
  for (const k of ["sent", "alerts", "active", "rangePending"]) {
    requireCondition(isRecord(state[k]), "state." + k + " must be an object");
  }
  for (const id of Object.keys(state.active)) validateActiveTrade(id, state.active[id]);
  for (const id of Object.keys(state.rangePending)) validateRangePending(id, state.rangePending[id]);
  return true;
}
function validateEnvelope(d, marker) {
  requireCondition(isRecord(d), "data.json root must be an object");
  requireCondition(Array.isArray(d.rows), "data.json rows must be an array");
  requireCondition(positiveFinite(d.time), "data.json time must be positive Unix milliseconds");
  requireCondition(d.stateSchemaVersion === STATE_SCHEMA_VERSION, "unsupported data stateSchemaVersion");
  requireCondition(validId(d.initializationId), "invalid data initializationId");
  requireCondition(d.initializationId === marker.initializationId, "data/marker initializationId mismatch");
  requireCondition(d.stateSchemaVersion === marker.stateSchemaVersion, "data/marker schema mismatch");
  validateState(d.state);
  return true;
}
function readJsonStrict(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function atomicWriteJson(file, value, validator) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, "." + path.basename(file) + "." + process.pid + "." + crypto.randomUUID() + ".tmp");
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    const parsed = readJsonStrict(tmp);
    validator(parsed);
    fs.renameSync(tmp, file);
    validator(readJsonStrict(file));
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}
function loadProductionState() {
  requireCondition(
    !fs.existsSync(MIGRATION_TRANSACTION_FILE),
    "unfinished migration transaction detected; run the explicit migration command to complete recovery"
  );
  const marker = readJsonStrict(MARKER_FILE);
  validateMarker(marker);
  const data = readJsonStrict(DATA_FILE);
  validateEnvelope(data, marker);
  STATE = data.state;
  DATA_ENVELOPE = data;
  PRODUCTION_PERSISTENCE_READY = true;
  console.log("[Persistence] state and marker validated; initializationId=" + marker.initializationId);
}
function migrateLegacyActive(state) {
  for (const id of Object.keys(state.active)) {
    const a = state.active[id];
    requireCondition(isRecord(a), "legacy active record malformed: " + id);

    const hasVersion = Object.prototype.hasOwnProperty.call(a, "policyVersion");
    const v = a.policyVersion;

    if (!hasVersion || v === 0) {
      if (a.bt !== undefined) {
        requireCondition(positiveFinite(a.bt), "legacy active bt invalid: " + id);
        a.bt += 300;
      }
      a.policyVersion = 3;
    } else if (v === 1 || v === 2) {
      const risk = positiveFinite(a.entry) && positiveFinite(a.sl)
        ? Math.abs(a.entry - a.sl) : 0;
      const inferred = a.mode === "range" && risk > 0 && positiveFinite(a.tp)
        ? Math.abs(a.tp - a.entry) / risk : 1.5;

      const hasPolicyOpts = Object.prototype.hasOwnProperty.call(a, "policyOpts");
      if (hasPolicyOpts) {
        requireCondition(isRecord(a.policyOpts), "legacy policyOpts malformed: " + id);
      }
      const priorOpts = hasPolicyOpts ? a.policyOpts : {};
      a.policyOpts = { ...priorOpts, rangeTpMult: inferred };
      a.policyVersion = 3;
    } else if (v !== 3) {
      throw new Error("unsupported legacy policyVersion for " + id + ": " + String(v));
    }
  }
}


function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function validateMigrationTransaction(t) {
  requireCondition(isRecord(t), "migration transaction must be an object");
  requireCondition(t.transactionVersion === 1, "unsupported migration transaction version");
  requireCondition(validId(t.initializationId), "invalid migration transaction initializationId");
  requireCondition(
    typeof t.initializedAt === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(t.initializedAt) &&
    Number.isFinite(Date.parse(t.initializedAt)),
    "invalid migration transaction initializedAt"
  );
  requireCondition(
    typeof t.legacySha256 === "string" && /^[a-f0-9]{64}$/.test(t.legacySha256),
    "invalid migration transaction legacy hash"
  );
  requireCondition(
    typeof t.candidateSha256 === "string" && /^[a-f0-9]{64}$/.test(t.candidateSha256),
    "invalid migration transaction candidate hash"
  );
  return true;
}

function buildMigrationCandidate(legacyBytes, transaction) {
  const original = JSON.parse(legacyBytes.toString("utf8"));

  requireCondition(
    isRecord(original) &&
    Array.isArray(original.rows) &&
    positiveFinite(original.time) &&
    isRecord(original.state),
    "legacy backup envelope is incomplete or invalid"
  );

  requireCondition(
    original.stateSchemaVersion === undefined &&
    original.initializationId === undefined,
    "migration backup is not an unmigrated legacy envelope"
  );

  requireCondition(
    isRecord(original.state.sent) &&
    isRecord(original.state.alerts) &&
    isRecord(original.state.active),
    "legacy sent/alerts/active sections must exist and be objects"
  );

  const candidateState = JSON.parse(JSON.stringify(original.state));

  if (candidateState.rangePending === undefined) {
    candidateState.rangePending = {};
  }

  migrateLegacyActive(candidateState);
  validateState(candidateState);

  const candidate = {
    ...original,
    stateSchemaVersion: STATE_SCHEMA_VERSION,
    initializationId: transaction.initializationId,
    state: candidateState
  };

  requireCondition(
    isRecord(candidate) &&
    Array.isArray(candidate.rows) &&
    positiveFinite(candidate.time) &&
    candidate.stateSchemaVersion === STATE_SCHEMA_VERSION &&
    validId(candidate.initializationId),
    "migrated data candidate envelope invalid"
  );

  validateState(candidate.state);

  const candidateBytes = Buffer.from(JSON.stringify(candidate), "utf8");

  return { candidate, candidateBytes };
}

function migrateLegacyState() {
  const markerExists = fs.existsSync(MARKER_FILE);
  const transactionExists = fs.existsSync(MIGRATION_TRANSACTION_FILE);

  requireCondition(
    !markerExists || transactionExists,
    "state marker exists without a migration transaction; refusing reinitialization"
  );

  let transaction;

  if (transactionExists) {
    transaction = readJsonStrict(MIGRATION_TRANSACTION_FILE);
    validateMigrationTransaction(transaction);
  } else {
    requireCondition(!markerExists, "migration marker already exists");

    const originalBytes = fs.readFileSync(DATA_FILE);
    const legacySha256 = sha256Bytes(originalBytes);

    transaction = {
      transactionVersion: 1,
      initializationId: crypto.randomUUID(),
      initializedAt: new Date().toISOString(),
      legacySha256,
      candidateSha256: "pending"
    };

    const built = buildMigrationCandidate(originalBytes, transaction);
    transaction.candidateSha256 = sha256Bytes(built.candidateBytes);
    validateMigrationTransaction(transaction);

    if (fs.existsSync(BACKUP_FILE)) {
      const existingBackup = fs.readFileSync(BACKUP_FILE);
      requireCondition(
        existingBackup.equals(originalBytes),
        "designated backup does not match current legacy data; refusing migration"
      );
    } else {
      fs.copyFileSync(DATA_FILE, BACKUP_FILE, fs.constants.COPYFILE_EXCL);
      const verifiedBackup = fs.readFileSync(BACKUP_FILE);
      requireCondition(
        verifiedBackup.equals(originalBytes),
        "legacy backup verification failed"
      );
    }

    atomicWriteJson(
      MIGRATION_TRANSACTION_FILE,
      transaction,
      validateMigrationTransaction
    );
  }

  validateMigrationTransaction(transaction);

  requireCondition(
    fs.existsSync(BACKUP_FILE),
    "migration transaction exists but designated legacy backup is missing"
  );

  const backupBytes = fs.readFileSync(BACKUP_FILE);

  requireCondition(
    sha256Bytes(backupBytes) === transaction.legacySha256,
    "legacy backup hash does not match migration transaction"
  );

  const built = buildMigrationCandidate(backupBytes, transaction);
  const candidateBytes = built.candidateBytes;

  requireCondition(
    sha256Bytes(candidateBytes) === transaction.candidateSha256,
    "rebuilt migration candidate hash mismatch"
  );

  const currentBytes = fs.readFileSync(DATA_FILE);
  const currentHash = sha256Bytes(currentBytes);

  if (markerExists) {
    requireCondition(
      currentHash === transaction.candidateSha256 &&
      currentBytes.equals(candidateBytes),
      "marker exists but installed data does not match migration transaction"
    );
  } else if (currentHash === transaction.legacySha256) {
    requireCondition(
      currentBytes.equals(backupBytes),
      "legacy data differs from designated migration backup"
    );

    atomicWriteJson(DATA_FILE, built.candidate, d => {
      requireCondition(
        isRecord(d) &&
        d.stateSchemaVersion === STATE_SCHEMA_VERSION &&
        d.initializationId === transaction.initializationId &&
        Array.isArray(d.rows) &&
        positiveFinite(d.time),
        "migrated data candidate invalid"
      );
      validateState(d.state);
    });
  } else {
    requireCondition(
      currentHash === transaction.candidateSha256 &&
      currentBytes.equals(candidateBytes),
      "current data matches neither legacy source nor expected migration candidate"
    );
  }

  const installedBytes = fs.readFileSync(DATA_FILE);

  requireCondition(
    installedBytes.equals(candidateBytes),
    "installed migration data differs from verified candidate"
  );

  const installed = JSON.parse(installedBytes.toString("utf8"));
  validateState(installed.state);

  const marker = {
    markerVersion: 1,
    stateSchemaVersion: STATE_SCHEMA_VERSION,
    initializedAt: transaction.initializedAt,
    initializationId: transaction.initializationId
  };

  if (markerExists) {
    const existingMarker = readJsonStrict(MARKER_FILE);
    validateMarker(existingMarker);

    requireCondition(
      existingMarker.initializationId === transaction.initializationId &&
      existingMarker.stateSchemaVersion === STATE_SCHEMA_VERSION &&
      existingMarker.initializedAt === transaction.initializedAt,
      "existing marker does not match migration transaction"
    );
  } else {
    atomicWriteJson(MARKER_FILE, marker, validateMarker);
  }

  validateEnvelope(
    readJsonStrict(DATA_FILE),
    readJsonStrict(MARKER_FILE)
  );

  fs.unlinkSync(MIGRATION_TRANSACTION_FILE);

  console.log(
    "[Persistence] legacy migration completed; rows=" + installed.rows.length +
    ", active=" + Object.keys(installed.state.active).length +
    ", sent=" + Object.keys(installed.state.sent).length +
    ", alerts=" + Object.keys(installed.state.alerts).length
  );
}

function backupCurrentData() {
  const marker = readJsonStrict(MARKER_FILE);
  validateMarker(marker);
  const current = readJsonStrict(DATA_FILE);
  validateEnvelope(current, marker);
  const tmp = BACKUP_FILE + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.copyFileSync(DATA_FILE, tmp, fs.constants.COPYFILE_EXCL);
    validateEnvelope(readJsonStrict(tmp), marker);
    fs.renameSync(tmp, BACKUP_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}
function persistData(rows, dailyIncompleteCount = 0) {
  try {
    requireCondition(DATA_ENVELOPE && validId(DATA_ENVELOPE.initializationId), "production state envelope is not loaded");
    const marker = readJsonStrict(MARKER_FILE);
    validateMarker(marker);
    const next = {
      ...DATA_ENVELOPE,
      stateSchemaVersion: STATE_SCHEMA_VERSION,
      initializationId: marker.initializationId,
      time: Date.now(),
      rows,
      dailyIncompleteCount,
      state: STATE
    };
    validateEnvelope(next, marker);
    backupCurrentData();
    atomicWriteJson(DATA_FILE, next, d => validateEnvelope(d, marker));
    DATA_ENVELOPE = next;
  } catch (e) {
    e.persistenceFatal = true;
    throw e;
  }
}


let STATE = { sent: {}, alerts: {}, active: {}, rangePending: {} };

function dayKey(ts) {
  const ms = (ts || Date.now() / 1000) * 1000;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tehran",
    year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(ms));
  const part = {};
  for (const p of parts) if (p.type !== "literal") part[p.type] = p.value;
  return part.year + "-" + part.month + "-" + part.day;
}
let dailyCircuitDayKey = ts => dayKey(ts);

function isOpen(id) {
  return !!(STATE.active && STATE.active[id]);
}
function openSig(id, side, entry, mode, now, extra) {
  if (isOpen(id)) return false;
  const e = extra || {};
  // Range persists the frozen confirmation-time target; Trend has no fixed TP.
  const tp1 = mode === "range" ? e.tp : null;
  STATE.active[id] = { side, entry, mode, time: now, sl: e.sl, structuralSl: e.structuralSl, tp: tp1, d: e.d,
      bt: (e.bt != null ? e.bt + 300 : now),
      signalBt: e.bt != null ? e.bt : now,
      tradeKey: e.tradeKey || (id + "|" + side + "|" + mode + "|" + String(e.bt != null ? e.bt : now) + "|" + String(now)),
      histKey: e.histKey || null,
      historyMeta: isRecord(e.historyMeta) ? { ...e.historyMeta } : {},
      policyVersion: 3,
      atr: e.atr, signalClose: entry,
      policyOpts: { ...(e.policyOpts || {}) },
      currentSl: e.sl, movedToBE: false, trailingActive: false,
      peakPrice: entry, peakFav: 0, currentR: 0, tp1Hit: false };
  return true;
}
function calcR(side, entry, sl, exitPx) {
  const risk = Math.abs(entry - sl);
  if (!risk || !isFinite(risk)) return 0;
  const L = side === "LONG";
  return (L ? (exitPx - entry) : (entry - exitPx)) / risk;
}


function activeMaxHoldSec(a) {
  return MAX_HOLD_SEC;
}
function updateTrailingState(a, state) {
  if (!a || !state || state.status !== "open") return;
  a.currentSl = state.currentSl;
  a.movedToBE = state.movedToBE === true ||
    (a.side === "LONG" ? Number(state.currentSl) >= Number(a.entry) : Number(state.currentSl) <= Number(a.entry));
  a.trailingActive = state.trailingActive === true;
  if (state.lastProcessedBarTime != null && Number.isFinite(Number(state.lastProcessedBarTime))) {
    a.lastProcessedBarTime = Number(state.lastProcessedBarTime);
  }
  if (state.peakPrice != null && Number.isFinite(Number(state.peakPrice))) a.peakPrice = Number(state.peakPrice);
  a.currentR = Number.isFinite(Number(state.currentR))
    ? +Number(state.currentR).toFixed(2)
    : a.currentR;
  a.peakFav = Number.isFinite(Number(state.peakFav)) ? Number(state.peakFav) : (a.peakFav || 0);
}

function resolveFromBars(a, bars, now) {
  if (!a || a.entry == null || a.sl == null || !bars || !bars.length) return null;

  const state = TradePolicy.resolveTrade({
    side: a.side, entry: a.entry, sl: a.sl, mode: a.mode,
    bars, startTime: a.bt || a.time, maxHoldSec: activeMaxHoldSec(a),
    opts: {
      ...(a.policyOpts || {}),
      currentSl: a.currentSl != null && Number.isFinite(Number(a.currentSl))
        ? Number(a.currentSl)
        : a.sl,
      movedToBE: a.movedToBE === true || (a.currentSl != null &&
        (a.side === "LONG" ? Number(a.currentSl) >= Number(a.entry) : Number(a.currentSl) <= Number(a.entry))),
      initialAtr: a.atr,
      trailingActive: a.trailingActive === true,
      peakPrice: a.peakPrice,
      peakFav: a.peakFav,
      currentR: a.currentR,
      lastProcessedBarTime: a.lastProcessedBarTime,
      rangeTarget: a.mode === "range" ? a.tp : undefined
    },
    now
  });
  if (state.status === "invalid") return null;
  return state;
}

function appendToDemoLedger(record) {
  const ledgerFile = path.resolve("demo_ledger.json");
  let ledger = [];

  if (fs.existsSync(ledgerFile)) {
    const raw = readJsonStrict(ledgerFile);
    ledger = Array.isArray(raw)
      ? raw
      : (isRecord(raw) && Array.isArray(raw.trades) ? raw.trades : null);
    requireCondition(
      Array.isArray(ledger),
      "invalid demo_ledger.json structure; refusing overwrite"
    );
  }

  const tradeKey = record.tradeKey || record.k;
  requireCondition(validId(tradeKey), "closed ledger record missing tradeKey");

  const index = ledger.findIndex(
    x => x && (x.tradeKey === tradeKey || x.k === tradeKey)
  );
  const nextRecord = { ...record, tradeKey, k: tradeKey };

  if (index >= 0) ledger[index] = { ...ledger[index], ...nextRecord };
  else ledger.push(nextRecord);

  atomicWriteJson(
    ledgerFile,
    { updated: Date.now(), trades: ledger },
    d => requireCondition(
      isRecord(d) && Array.isArray(d.trades),
      "invalid ledger write payload"
    )
  );
}

function applyOutcomeToHistory(history, id, active, outcome, now) {
  const side = active.side;
  const tradeKey = active.tradeKey ||
    (id + "|" + side + "|legacy|" + String(active.bt || active.time));

  let record = history.find(h => h && h.tradeKey === tradeKey);

  if (!record) {
    const meta = isRecord(active.historyMeta) ? active.historyMeta : {};
    record = {
      ...meta,
      id,
      side,
      entry: active.entry,
      sl: active.sl,
      structuralSl: active.structuralSl ?? meta.structuralSl ?? null,
      mode: active.mode,
      time: active.time || now,
      bt: active.signalBt || active.bt || null,
      tradeKey,
      k: tradeKey
    };
    history.push(record);
  }

  if (active.structuralSl != null) record.structuralSl = active.structuralSl;
  const grossR = Number(outcome.R);
  record.exit = outcome.exit;
  record.why = outcome.why;
  record.R = Number.isFinite(grossR) ? +grossR.toFixed(2) : null;
  record.grossR = Number.isFinite(grossR) ? +grossR.toFixed(4) : null;
  const priorNet = record.netR;
  record.netR = Number.isFinite(grossR)
    ? +(grossR - 0.2).toFixed(4)
    : (priorNet !== null && priorNet !== undefined && Number.isFinite(Number(priorNet))
        ? Number(priorNet)
        : null);
  const netResult = record.netR;
  record.result = netResult !== null && netResult !== undefined &&
    Number.isFinite(Number(netResult))
      ? (Number(netResult) > 0 ? "win" : (Number(netResult) < 0 ? "loss" : "flat"))
      : outcome.result;
  record.finalSl = outcome.finalSl != null
    ? outcome.finalSl
    : (active.currentSl != null ? active.currentSl : active.sl);
  record.closeTime = outcome.closeTime || now;
  record.tp1Hit = outcome.tp1Hit;
  record.tradeKey = tradeKey;
  record.k = tradeKey;

  appendToDemoLedger(record);
}


function normalizeClosedM5Bars(input, nowSec) {
  if (!Array.isArray(input) || !Number.isFinite(Number(nowSec))) return [];
  const byTime = new Map();

  for (const raw of input) {
    const c = Array.isArray(raw)
      ? { time: raw[0], open: raw[1], high: raw[2], low: raw[3], close: raw[4] }
      : raw;

    if (!c || typeof c !== "object") return [];

    const time = Number(c.time);
    const open = Number(c.open);
    const high = Number(c.high);
    const low = Number(c.low);
    const close = Number(c.close);

    if (![time, open, high, low, close].every(Number.isFinite)) return [];
    if (time <= 0) return [];
    if (Math.abs(time / 300 - Math.round(time / 300)) > 1e-6) return [];
    if (time > nowSec) return [];
    if (nowSec - time < 300) continue;
    if ([open, high, low, close].some(v => v <= 0)) return [];
    if (high < Math.max(open, close, low)) return [];
    if (low > Math.min(open, close, high)) return [];
    if (byTime.has(time)) return [];

    byTime.set(time, { ...c, time, open, high, low, close });
  }

  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

function hasContinuousM5History(a, bars) {
  if (!a || !Array.isArray(bars) || !bars.length) return false;

  const rawCursor = a.lastProcessedBarTime;
  if (rawCursor === null || rawCursor === undefined || rawCursor === "") return false;

  const cursor = Number(rawCursor);
  if (!Number.isFinite(cursor) || cursor <= 0) return false;
  if (Math.abs(cursor / 300 - Math.round(cursor / 300)) > 1e-6) return false;

  const times = bars.map(b => Number(b && b.time));
  if (!times.every(Number.isFinite)) return false;

  for (let i = 0; i < times.length; i++) {
    if (times[i] <= 0 || Math.abs(times[i] / 300 - Math.round(times[i] / 300)) > 1e-6) {
      return false;
    }
    if (i > 0 && times[i] - times[i - 1] !== 300) return false;
  }

  const first = times[0];
  const last = times[times.length - 1];

  if (last <= cursor) return times.includes(cursor);
  if (first > cursor) return first === cursor + 300;
  return times.includes(cursor);
}

function touchActives(now, barMap, history) {
  const day = dayKey(now);
  for (const id of Object.keys(STATE.active)) {
    const a = STATE.active[id];
    const bars = barMap && barMap[id];

    // Fail closed: never run automated management on gapped history
    // or when the persisted M5 cursor is not covered by the data.
    if (!hasContinuousM5History(a, bars)) continue;

    const state = resolveFromBars(a, bars, now);
    if (state && state.status === "closed") {
      applyOutcomeToHistory(history, id, a, state, now);
      delete STATE.sent[id + "|" + a.side];
      delete STATE.active[id];
    } else if (state && state.status === "open") {
      updateTrailingState(a, state);
    }
  }
}

function pickModeByAdx(adxV) {
  if (adxV == null || !isFinite(adxV)) return "pattern";
  return adxV <= 18 ? "range" : "pattern";
}

const AC = new Map();
async function alertBars(sym, now) {
  const u = AL.resolve(sym, U), c = AC.get(u[0]);
  if (c && now - c.t < 45) return c;
  let bars = [];
  try { bars = await tf(u, "5m"); } catch (e) {}
  if (!bars.length) return c && now - c.t < 900 ? c : null;
  const e = { t: now, dg: u[3], bars: bars.slice(-300).map(b => ({ time: b.time, high: b.high, low: b.low, close: b.close })) };
  AC.set(u[0], e);
  return e;
}
async function processAlerts(now) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync("alerts.json", "utf8")); } catch (e) { return 0; }
  const list = (cfg.alerts || []).filter(a => a && a.on !== false && a.sym && a.id);
  if (!list.length) return 0;
  const data = {};
  await Promise.all([...new Set(list.map(a => a.sym))].map(async s => { const e = await alertBars(s, now); if (e) data[s] = e; }));
  const out = AL.check(list, data, now, STATE.alerts, cfg.tz || "Asia/Tehran");
  let n = 0;
  for (const o of out.slice(0, 20)) {
    const ok = await tg(o.title + "\n" + o.text, TH_ALR);
    if (!ok && process.env.TELEGRAM_TOKEN) { delete STATE.alerts.fired[o.key]; if (STATE.alerts.armed && o.kind === "price") STATE.alerts.armed[o.key] = true; continue; }
    n++;
  }
  return n;
}

const LOOP = +(process.env.LOOP_SECONDS || 0), IV = +(process.env.INTERVAL || 60) * 1000, sleep = ms => new Promise(r => setTimeout(r, ms));

function isServerMarketOpen(u, nowSec) {
  const mkt = mktOf(u);
  if (mkt === "crypto") return true;
  const d = new Date((nowSec || Math.floor(Date.now() / 1000)) * 1000);
  const day = d.getUTCDay();
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (mkt === "forex" || mkt === "metal" || mkt === "commodity") {
    if (day === 0 || day === 6) return false;
    if (day === 5 && mins >= 1290) return false;
    return true;
  }
  if (mkt === "stock" || mkt === "index") {
    return day >= 1 && day <= 5 && mins >= 885 && mins <= 1255;
  }
  return true;
}

async function once(now) {
  let dailyIncompleteCount = 0;
  if (!PRODUCTION_PERSISTENCE_READY) {
    requireCondition(
      IS_JEST_TEST,
      "scanner execution refused: production persistence state is not loaded"
    );

    if (!TEST_STATE_READY) {
      let snapshot;
      try {
        snapshot = readJsonStrict(DATA_FILE);
      } catch (e) {
        throw new Error("Jest test state snapshot is unavailable");
      }

      requireCondition(
        isRecord(snapshot) && isRecord(snapshot.state),
        "Jest test state snapshot is malformed"
      );

      for (const key of ["sent", "alerts", "active", "rangePending"]) {
        requireCondition(
          isRecord(snapshot.state[key]),
          "Jest test state map is malformed: " + key
        );
      }

      STATE = snapshot.state;
      TEST_STATE_READY = true;
    }
  }

  const modes = enabledModes();
  const allRows = [];

  let history = [];
  try {
    const rawHistory = fs.readFileSync("history.json", "utf8");
    const parsed = JSON.parse(rawHistory);
    if (Array.isArray(parsed)) history = parsed;
    else if (parsed && Array.isArray(parsed.history)) history = parsed.history;
  } catch (e) {}

  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < U.length) {
      const u = U[i++];
      if (!u[1] && !u[2] && !(u[4] && TOK)) continue;

      try {
        const [a, m15, h] = await loadCached(u, now);
        const preset = getPreset(u[0]);
        const symbolDisabled = preset.enabled === false;
        const dataSrc = String((a && a._src) || "").toLowerCase();

        if (a.length < 200) { // 🛠 آپدیت: نیاز به ۲۰۰ کندل
          allRows.push({ id: u[0], side: null, d: u[3], mkt: mktOf(u), fail: "No Data (Need 200 M5)", pass: 0, total: 7, mode: modes[0], u: u, checks: [] });
          continue;
        }

        const cl = dropForming(a, 300, now);
        const bt = cl.length ? cl[cl.length - 1].time : 0;
        const packCandles = (arr) => arr.slice(-210).map(c => [c.time, c.open, c.high, c.low, c.close]);

        if (!symbolDisabled && !isServerMarketOpen(u, now)) {
        allRows.push({ id: u[0], side: null, d: u[3], mkt: mktOf(u), fail: "بازار بسته / گپ بازگشایی", pass: 0, total: 0, mode: modes[0], u: u, src: dataSrc, bt, a: packCandles(a), m15: packCandles(m15), h: packCandles(h), checks: [] });
        continue;
      }
      if (symbolDisabled) {
          allRows.push({ id: u[0], side: null, d: u[3], mkt: mktOf(u), fail: "نماد برای سیگنال جدید غیرفعال است", pass: 0, total: 0, mode: modes[0], u, src: dataSrc, bt, a: packCandles(a), m15: packCandles(m15), h: packCandles(h), checks: [] });
          continue;
        }

        const savedRange = STATE.rangePending[u[0]];
        if (savedRange && savedRange.phase === "ready") {
          const entryStartTime = Number(savedRange.entryStartTime);
          const expiresAt = Number(savedRange.expiresAt);
          const savedEntry = Number(savedRange.signalEntry);
          const savedTarget = Number(savedRange.tp);
          const savedTargetValid = Number.isFinite(savedTarget) &&
            Number.isFinite(savedEntry) &&
            (savedRange.side === "LONG" ? savedTarget > savedEntry :
              savedRange.side === "SHORT" ? savedTarget < savedEntry : false);
          if (!Number.isFinite(entryStartTime) || !Number.isFinite(expiresAt) ||
              !savedTargetValid || now >= expiresAt) {
            delete STATE.rangePending[u[0]];
          } else {
            const inEntryWindow = now >= entryStartTime && now < expiresAt;
            const alreadyOpen = isOpen(u[0]);
            const lockKey = `${u[0]}|${savedRange.side}|${savedRange.confirmationTime}`;
            const histKey = `${u[0]}|${savedRange.side}|${dayKey(now)}`;
            allRows.push({
              id: u[0], side: inEntryWindow && !alreadyOpen ? savedRange.side : null,
              entry: savedRange.signalEntry, sl: savedRange.sl, structuralSl: savedRange.structuralSl ?? savedRange.sl, tp: savedRange.tp, rsi: savedRange.rsi, atr: savedRange.atr,
              oneR: savedRange.oneR, d: savedRange.d || u[3], mkt: mktOf(u), pass: 1, total: 1,
              bt: savedRange.confirmationTime, mode: "range", u, src: dataSrc,
              a: packCandles(a), _fullBars: a.slice(-210), m15: packCandles(m15), h: packCandles(h),
              checks: savedRange.checks || [], fail: alreadyOpen ? "پوزیشن همین نماد از قبل باز است" : (!inEntryWindow ? "Range تأیید شد؛ پنجره ورود M5 هنوز شروع نشده یا منقضی شده است" : undefined),
              _rangeReady: true,
              _pendingNotify: inEntryWindow && !alreadyOpen,
              _checks: savedRange.checks || [], _lockKey: lockKey, _histKey: histKey
            });
            continue;
          }
        }

        const storedBreakout = savedRange && savedRange.phase === "breakout" ? savedRange.pending : null;
        const probe = evaluate(u[0], a, m15, h, { ...preset, mode: "pattern", adx: false, trend: false, emax: false, nc: false, m15: false, h1: false, rsi: false, sessionFilter: false, signalIntervalSec: 300 }, now);
        let useMode = storedBreakout && modes.includes("range") ? "range" : pickModeByAdx(probe.adx);
        if (!modes.includes(useMode)) useMode = modes[0];

        const opts = { ...preset, mode: useMode, m15: F15, h1: FH1, h1Strict: STRICT, rsi: useMode === "range" ? false : RSI_ON, rsiL: useMode === "range" ? RSI_L : (process.env.RSI_L ? RSI_L : (preset.rsiL ?? RSI_L)), rsiS: useMode === "range" ? RSI_S : (process.env.RSI_S ? RSI_S : (preset.rsiS ?? RSI_S)), adx: true, pa: false, sessionFilter: useMode === "range" ? (preset.session !== false) : !!preset.session, signalIntervalSec: 300, __useRangePending: useMode === "range", __rangePending: storedBreakout };
        const r = evaluate(u[0], a, m15, h, opts, now);

        if (useMode === "range" && r.pendingStatus === "confirmed" && r.side) {
          const confirmationTime = Number.isFinite(Number(r.confirmationTime)) ? Number(r.confirmationTime) : bt;
          STATE.rangePending[u[0]] = {
            phase: "ready", side: r.side, sl: r.sl, structuralSl: r.structuralSl ?? r.sl, tp: r.tp, oneR: r.oneR,
            atr: r.atr, rsi: r.rsi, d: u[3], src: dataSrc, signalEntry: r.entry,
            confirmationTime, entryStartTime: confirmationTime + 300, expiresAt: confirmationTime + 600,
            checks: (r.checks || []).map(c => ({ l: c.l, o: c.ok ? 1 : 0 }))
          };
          allRows.push({ id: u[0], side: null, d: u[3], mkt: mktOf(u), fail: "Range تأیید شد؛ ورود فقط در کندل M5 بعدی و با قیمت اجرایی انجام می‌شود", pass: 1, total: 1, mode: "range", u, src: dataSrc, bt: confirmationTime, a: packCandles(a), m15: packCandles(m15), h: packCandles(h), checks: r.checks || [] });
          continue;
        }
        if (useMode === "range") {
          if (r.pendingRange) STATE.rangePending[u[0]] = { phase: "breakout", pending: r.pendingRange };
          else if (["idle", "expired", "invalid_pending", "invalid_target"].includes(r.pendingStatus)) delete STATE.rangePending[u[0]];
        }

        const blocked = r.side && isOpen(u[0]);
        const emitSide = blocked ? null : r.side;

        if (r.side) {
          allRows.push({
            id: u[0], side: emitSide, entry: r.entry, sl: r.sl, rsi: r.rsi, atr: r.atr, tp: useMode === "range" ? r.tp : r.tp, tp1R: useMode === "range" ? null : r.tp1R, oneR: r.oneR, d: u[3], mkt: mktOf(u),
            pass: r.pass || 0, total: r.total || 7, bt: bt, mode: useMode, u: u, src: dataSrc,
            a: packCandles(a), _fullBars: a.slice(-210), m15: packCandles(m15), h: packCandles(h), checks: r.checks || [], 
            fail: blocked ? "سیگنال باز قبلی هنوز بسته نشده" : undefined
          });

          if (emitSide) {
            const lockKey = `${u[0]}|${r.side}|${bt}`; 
            const histKey = `${u[0]}|${r.side}|${dayKey(now)}`;
            const alreadySent = STATE.sent[lockKey] || STATE.sent[histKey];
            const alreadyOpen = isOpen(u[0]);
            if (!alreadySent && !alreadyOpen) {
              allRows[allRows.length - 1]._pendingNotify = true;
              allRows[allRows.length - 1]._checks = (r.checks || []).map(c => ({ l: c.l, o: c.ok ? 1 : 0 }));
              allRows[allRows.length - 1]._lockKey = lockKey;
              allRows[allRows.length - 1]._histKey = histKey;
            }
          }
        } else {
          allRows.push({
            id: u[0], side: null, d: u[3], mkt: mktOf(u), fail: r.fail || "خطای نامشخص",
            pass: r.pass || 0, total: r.total || 7, mode: useMode, u: u, src: dataSrc,
            a: packCandles(a), m15: packCandles(m15), h: packCandles(h), checks: r.checks || []
          });
        }
      } catch (e) {
        allRows.push({ id: u[0], side: null, d: u[3], mkt: mktOf(u), fail: "Error", pass: 0, total: 7, mode: modes[0], u: u, checks: [] });
      }
    }
  }));

  const barMap = {};
  allRows.forEach(r => {
    if (!r || !r.id) return;

    const source = String(
      r.src ||
      (DC.get(r.id) && (DC.get(r.id).aSrc ||
        (DC.get(r.id).a && DC.get(r.id).a._src))) ||
      ""
    ).toLowerCase();

    // Yahoo and unknown sources are not trusted for active stop management.
    if (source !== "oanda" && source !== "okx") {
      barMap[r.id] = [];
      delete r._fullBars;
      return;
    }

    if (!r.a) {
      barMap[r.id] = [];
      delete r._fullBars;
      return;
    }

    const sourceBars = r._fullBars || r.a;
    const normalized = normalizeClosedM5Bars(sourceBars, now);
    barMap[r.id] = normalized;
    barMap[r.id]._src = source;
    delete r._fullBars;
  });

  try {
    const oandaBars = await fetchOandaBarsForActive(STATE.active);
    Object.keys(oandaBars).forEach(id => {
      const current = barMap[id] || [];
      const incoming = normalizeClosedM5Bars(oandaBars[id], now);
      const currentSource = String(current._src || "").toLowerCase();

      if (!incoming.length) return;

      // Empty history: use only validated, closed OANDA candles.
      if (!current.length) {
        barMap[id] = incoming;
        barMap[id]._src = "oanda";
        return;
      }

      // Never mix OANDA with a different or unknown provider history.
      if (currentSource !== "oanda") return;

      const currentByTime = new Map(
        current.map(b => [Number(b.time), b])
      );

      // Conflicting OHLC at a shared timestamp makes fallback ambiguous.
      const hasConflict = incoming.some(b => {
        const prior = currentByTime.get(Number(b.time));
        return prior && (
          Number(prior.open) !== Number(b.open) ||
          Number(prior.high) !== Number(b.high) ||
          Number(prior.low) !== Number(b.low) ||
          Number(prior.close) !== Number(b.close)
        );
      });
      if (hasConflict) return;

      const currentLast = Number(current[current.length - 1].time);
      const incomingLast = Number(incoming[incoming.length - 1].time);
      if (!Number.isFinite(currentLast) || incomingLast <= currentLast) return;

      const additions = incoming.filter(b => Number(b.time) > currentLast);
      if (!additions.length) return;

      // Require the first new M5 candle to immediately follow the cursor.
      if (Number(additions[0].time) !== currentLast + 300) return;

      const merged = current.concat(additions)
        .sort((a, b) => Number(a.time) - Number(b.time));

      const seenTimes = new Set();
      for (const b of merged) {
        const t = Number(b.time);
        if (seenTimes.has(t)) return;
        seenTimes.add(t);
      }

      barMap[id] = merged;
      barMap[id]._src = "oanda";
    });
  } catch (e) {}
  
  touchActives(now, barMap, history);

  let entryFilterError = null;
  try {
    if (typeof filterCorrelated !== "function") {
      throw new Error("filterCorrelated is unavailable");
    }
    if (typeof filterCorrelated === "function") {
      const MAX_SAME_DIR = 3;
      const MAX_OPEN_TOTAL = 5;
      const MAX_DAILY_NET_R = -3;
      const openGroups = new Set();
      let openLong = 0, openShort = 0, openTotal = 0;
      for (const openId of Object.keys(STATE.active || {})) {
        if (!isOpen(openId)) continue;
        openTotal++;
        if (typeof getCorrelationGroups === "function") {
          getCorrelationGroups(openId).forEach(g => openGroups.add(g));
        }
        const st = STATE.active[openId];
        const side = String((st && (st.side || st.dir)) || "").toUpperCase();
        if (side === "LONG") openLong++;
        else if (side === "SHORT") openShort++;
      }
      
      // Circuit breaker: stop new entries if today's closed NetR is badly negative
      let dailyNetR = 0;
      const hist = (typeof history !== 'undefined' && history) ? history : (STATE.history || []);
      const arr = Array.isArray(hist) ? hist : (hist.history || []);
      const todayTehran = dailyCircuitDayKey(Date.now() / 1000);
      dailyIncompleteCount = 0;
      for (const t of arr) {
        if (!t || !t.closeTime) continue;
        const ct = Number(t.closeTime);
        if (!Number.isFinite(ct) || ct <= 0 || dailyCircuitDayKey(ct) !== todayTehran) continue;
        const net = t.netR;
        if (net !== null && net !== undefined && Number.isFinite(Number(net))) {
          dailyNetR += Number(net);
        } else {
          dailyIncompleteCount++;
        }
      }
      if (dailyIncompleteCount > 0) {
        console.warn("[Balanced Screener] هشدار داده ناقص Net R:", dailyIncompleteCount);
      }
      const circuitDaily = dailyNetR <= MAX_DAILY_NET_R;

      const candidates = allRows.filter(r => {
        if (!r || !r.side) return false;
        if (circuitDaily) { r.side = null; r.fail = "توقف روزانه NetR="+dailyNetR.toFixed(2); return false; }
        const side = String(r.side).toUpperCase();
        if (typeof getCorrelationGroups === "function") {
          const rGroups = getCorrelationGroups(r.id);
          if (rGroups.some(g => openGroups.has(g))) {
            r.side = null; r.fail = "همبستگی با پوزیشن باز فعلی"; return false;
          }
        }
        if (openTotal >= MAX_OPEN_TOTAL) {
          r.side = null; r.fail = "سقف کل پوزیشن باز ("+MAX_OPEN_TOTAL+")"; return false;
        }
        if (side === "LONG" && openLong >= MAX_SAME_DIR) {
          r.side = null; r.fail = "سقف "+MAX_SAME_DIR+" پوزیشن LONG باز"; return false;
        }
        if (side === "SHORT" && openShort >= MAX_SAME_DIR) {
          r.side = null; r.fail = "سقف "+MAX_SAME_DIR+" پوزیشن SHORT باز"; return false;
        }
        return true;
      });
      let ranked = filterCorrelated(candidates);
      const picked = [];
      let addLong = 0, addShort = 0, addTotal = 0;
      for (const r of ranked) {
        if (!r || !r.side) continue;
        const side = String(r.side).toUpperCase();
        if (openTotal + addTotal >= MAX_OPEN_TOTAL) {
          r.side = null; r.fail = "سقف کل پوزیشن باز ("+MAX_OPEN_TOTAL+") در این اسکن"; continue;
        }
        if (side === "LONG") {
          if (openLong + addLong >= MAX_SAME_DIR) { r.side = null; r.fail = "سقف "+MAX_SAME_DIR+" LONG در این اسکن"; continue; }
          addLong++;
        } else if (side === "SHORT") {
          if (openShort + addShort >= MAX_SAME_DIR) { r.side = null; r.fail = "سقف "+MAX_SAME_DIR+" SHORT در این اسکن"; continue; }
          addShort++;
        }
        addTotal++;
        picked.push(r);
      }
      const kept = new Set(picked.map(r => r.id + "|" + r.side));
      allRows.forEach(r => {
        if (r.side && !kept.has(r.id + "|" + r.side)) {
          r.side = null;
          if (!r.fail) r.fail = "فیلتر همبستگی / سقف پورتفوی";
        }
      });
    }
  } catch (e) {
    entryFilterError = e;
    console.error("[FAIL-CLOSED] Portfolio/Circuit Breaker error:", e);
  }

  const MAX_NEW_PER_SCAN = 3;
  const pending = allRows.filter(r => r && r.side && r._pendingNotify)
    .sort((a, b) => ((b.pass || 0) / Math.max(1, b.total || 1)) - ((a.pass || 0) / Math.max(1, a.total || 1)));
  pending.forEach((r, i) => { if (i >= MAX_NEW_PER_SCAN) { r.side = null; r._pendingNotify = false; r.fail = "سقف سیگنال"; } });

  for (const row of allRows) {
    if (entryFilterError) continue;
    if (!row || !row.side || !row._pendingNotify) continue;
    const lockKey = row._lockKey || (row.id + "|" + row.side);
    let histKey = row._histKey || (row.id + "|" + row.side + "|" + dayKey(now));
    if (STATE.sent[lockKey] || STATE.sent[histKey] || isOpen(row.id)) { row._pendingNotify = false; continue; }
    
    const liveOneR = Number(row.oneR);
    if (!Number.isFinite(liveOneR) || liveOneR <= 0) {
      row.side = null;
      row._pendingNotify = false;
      row.fail = "رد سیگنال: مقدار oneR معتبر از موتور دریافت نشد";
      continue;
    }

    const rowPreset = getPreset(row.id);
    const maxSpreadR = Number(rowPreset.maxSpreadR) > 0 ? Number(rowPreset.maxSpreadR) : 0.28;
    const isLongSig = row.side === "LONG";
    let execEntry, execSl, spreadR, tradeNow = now;
    if (row._rangeReady) {
      const executionNow = Date.now() / 1000;
      const entryStartTime = Number(row.bt) + 300;
      const expiresAt = Number(row.bt) + 600;
      if (executionNow < entryStartTime || executionNow >= expiresAt) {
        if (executionNow >= expiresAt) delete STATE.rangePending[row.id];
        row.side = null; row._pendingNotify = false;
        row.fail = "پنجره مجاز ورود Range در زمان اجرای سفارش باز نیست";
        continue;
      }
      const rawQuote = await fetchExecutableQuote(row.u);
      const quote = normalizeExecutableQuote(rawQuote, executionNow, 60);
      if (!quote || quote.time < entryStartTime || quote.time >= expiresAt) {
        row.side = null; row._pendingNotify = false;
        row.fail = "ورود Range انجام نشد: قیمت اجرایی معتبر، تازه و داخل پنجره پنج‌دقیقه‌ای نیست";
        continue;
      }
      tradeNow = executionNow;
      histKey = `${row.id}|${row.side}|${dayKey(tradeNow)}`;
      const frozenTarget = Number(row.tp);
      const targetFavorable = Number.isFinite(frozenTarget) &&
        (row.side === "LONG" ? frozenTarget > quote.ask :
          row.side === "SHORT" ? frozenTarget < quote.bid : false);
      if (!targetFavorable) {
        row.side = null;
        row._pendingNotify = false;
        row.fail = "ورود Range رد شد: هدف ثابت دیگر نسبت به قیمت اجرایی مطلوب نیست";
        delete STATE.rangePending[row.id];
        continue;
      }
      const structuralStop = Number(row.structuralSl ?? row.sl);
      if (!Number.isFinite(structuralStop) || structuralStop <= 0) {
        row.side = null; row._pendingNotify = false;
        row.fail = "ورود Range رد شد: SL ساختاری معتبر نیست";
        delete STATE.rangePending[row.id];
        continue;
      }
      const candidateExecSl = structuralStop;
      const checked = validateRangeExecutableEntry(row.side, candidateExecSl, null, liveOneR, quote, maxSpreadR);
      if (!checked.ok) {
        row.side = null; row._pendingNotify = false;
        row.fail = checked.reason === "spread_too_wide"
          ? "تلاش Range به‌دلیل اسپرد بالا به تعویق افتاد (" + Number(checked.spreadR).toFixed(3) + "R)"
          : "ورود Range رد شد: جهت SL یا قیمت اجرایی معتبر نیست";
        if (checked.reason !== "spread_too_wide") delete STATE.rangePending[row.id];
        continue;
      }
      row.structuralSl = structuralStop;
      execEntry = checked.entry;
      execSl = structuralStop;
      spreadR = +checked.spreadR.toFixed(3);
      row.tp1R = null;
    } else {
      const barList = barMap[row.id] || [];
      const sigBar = barList.find(b => b.time === row.bt) || barList[barList.length - 1] || {};
      execEntry = isLongSig ? (Number.isFinite(sigBar.askClose) ? sigBar.askClose : row.entry) : (Number.isFinite(sigBar.bidClose) ? sigBar.bidClose : row.entry);
      const riskDist = Math.abs(row.entry - row.sl);
      execSl = isLongSig ? execEntry - riskDist : execEntry + riskDist;
      spreadR = riskDist > 0 ? +(Math.abs(execEntry - row.entry) / riskDist).toFixed(3) : 0;
      if (spreadR > maxSpreadR) {
        row.side = null; row._pendingNotify = false;
        row.fail = "حذف به خاطر اسپرد بالا (" + spreadR + "R)";
        continue;
      }
    }

      row.entry = execEntry; row.sl = execSl; row._spreadR = spreadR;

      const checksData = row._checks || [];
      const tradeKey = [
        row.id,
        row.side,
        row.mode,
        String(row.bt != null ? row.bt : tradeNow),
        String(tradeNow)
      ].join("|");

      const historyMeta = {
        spreadR: row._spreadR || 0,
        structuralSl: row._rangeReady ? Number(row.structuralSl ?? row.sl) : null,
        rsi: row.rsi != null ? row.rsi : null,
        d: row.d != null ? row.d : null,
        src: row.src || "oanda",
        checks: checksData,
        totalConds: row.total != null ? row.total : null
      };

      const opened = openSig(row.id, row.side, execEntry, row.mode, tradeNow, {
        sl: execSl,
        structuralSl: row._rangeReady ? Number(row.structuralSl ?? row.sl) : null,
        tp: row.tp,
        d: row.d,
        bt: row.bt,
        atr: row.atr,
        oneR: liveOneR,
        tradeKey,
        histKey,
        historyMeta,
        policyOpts: row._rangeReady
          ? { oneR: liveOneR }
          : { oneR: liveOneR }
      });

      if (!opened || !STATE.active[row.id] || STATE.active[row.id].tradeKey !== tradeKey) {
        row.side = null;
        row._pendingNotify = false;
        row.fail = "ورود ثبت نشد: موقعیت فعال قبلی وجود دارد";
        continue;
      }
      STATE.sent[lockKey] = tradeNow;
      STATE.sent[histKey] = tradeNow;

      if (row._rangeReady) delete STATE.rangePending[row.id];

      if (!history.some(h => h && h.tradeKey === tradeKey)) {
        history.push({
          id: row.id,
          side: row.side,
          entry: row.entry,
          sl: row.sl,
          structuralSl: row._rangeReady ? Number(row.structuralSl ?? row.sl) : null,
          spreadR: row._spreadR || 0,
          rsi: row.rsi,
          time: now,
          bt: row.bt,
          tradeKey,
          k: tradeKey,
          histKey,
          d: row.d,
          mode: row.mode,
          src: row.src || "oanda",
          checks: checksData,
          totalConds: row.total
        });
      }

      const L = row.side === "LONG";
    const ageMin = Math.max(0, Math.round((now - ((row.bt || now) + 300)) / 60));
    if (ageMin > 15) { row._pendingNotify = false; continue; }
    
    const modeName = NAME[row.mode] || row.mode;
    let sent = false;
    try {
      sent = await tg(
        "🌐 [پس‌زمینه] " + (L ? "🟢 LONG " : "🔴 SHORT ") + row.id + "\\n" + modeName +
        "\\nEntry " + fd(row.entry, row.d) + " | SL " + fd(row.sl, row.d) +
        "\\nRSI " + fd(row.rsi, 1) + " | کندل " + ageMin + " دقیقه پیش\\nخروج: " + (row.mode === "range" ? "برخورد به Middle Bollinger یا SL" : "بدون TP ثابت | خروج با واگرایی RSI"),
        TH_SIG
      );
    } catch (e) {
      console.error("[Telegram] notification failed:", e && e.message ? e.message : e);
    }

    if (sent || !process.env.TELEGRAM_TOKEN) {
      try {
        const tpVal = '-';
        fs.writeFileSync("latest_signal.txt", row.id + "," + (L ? "BUY" : "SELL") + "," + fd(row.entry, row.d) + "," + fd(row.sl, row.d) + "," + fd(tpVal, row.d) + "," + now);
      } catch (e) {}
    } else {
      console.warn("[Telegram] notification not sent; active trade and deduplication locks retained:", row.id);
    }
    row._pendingNotify = false;
  }

  try { const n = await processAlerts(now); if (n) console.log(`Price alerts sent: ${n}`); } catch (e) {}
  for (const k of Object.keys(STATE.sent)) if (now - STATE.sent[k] > 2 * 86400) delete STATE.sent[k];

  const sevenDaysAgo = now - (7 * 24 * 3600);
  history = history.filter(h => h.time > sevenDaysAgo);
  const seenH = new Set();
  history = history.sort((a, b) => a.time - b.time).filter(h => {
    const k = h.tradeKey || h.k || `${h.id}|${h.side}|${dayKey(h.time)}`;
    if (seenH.has(k)) return false;
    seenH.add(k);
    return true;
  });

  try {
    atomicWriteJson(path.resolve("history.json"), {
      time: Date.now(),
      history
    }, d => {
      requireCondition(
        isRecord(d) && Array.isArray(d.history),
        "invalid history write payload"
      );
    });
  } catch (e) {
    throw persistenceError(
      "history.json persistence failed: " + (e && e.message ? e.message : String(e))
    );
  }

  if (PRODUCTION_PERSISTENCE_READY) {
    persistData(allRows, dailyIncompleteCount);
  } else {
    requireCondition(
      IS_JEST_TEST && TEST_STATE_READY,
      "uninitialized persistence write refused"
    );
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify({ time: Date.now(), rows: allRows, dailyIncompleteCount: (typeof dailyIncompleteCount !== "undefined" ? dailyIncompleteCount : 0), state: STATE })
    );
  }


  console.log(`Scan complete. Found ${allRows.filter(r => r.side).length} valid signals. Active open: ${Object.keys(STATE.active).length}`);
}

if (require.main === module) (async () => {
  if (process.argv.includes("--migrate-legacy-state")) {
    try {
      migrateLegacyState();
      process.exitCode = 0;
    } catch (e) {
      console.error("[Persistence migration failed]", e.message);
      process.exitCode = 1;
    }
    return;
  }

  try {
    loadProductionState();
  } catch (e) {
    console.error("[FATAL] Persistence validation failed; scanner halted:", e.message);
    process.exitCode = 1;
    return;
  }

  const t0 = Date.now();
  for (;;) {
    try {
      await once(Date.now() / 1000);
    } catch (e) {
      console.error("scan failed", e.message);
      if (e && e.persistenceFatal) {
        console.error("[FATAL] Persistence write failed; scanner halted.");
        process.exitCode = 1;
        return;
      }
    }
    if (!LOOP) break;
    const elapsed = Date.now() - t0;
    if (elapsed >= LOOP * 1000) break;
    const wait = Math.min(IV, Math.max(0, LOOP * 1000 - elapsed));
    if (wait <= 0) break;
    await sleep(wait);
  }
})();

if (require.main !== module) module.exports = {
  ...(IS_JEST_TEST ? {
    __testPersistence: { loadProductionState, persistData },
    __testHooks: {
      setDailyCircuitDayKey: fn => {
        dailyCircuitDayKey = typeof fn === "function" ? fn : (ts => dayKey(ts));
      },
      hasContinuousM5History,
      touchActivesForTest: (now, barMap, history) => {
        if (!IS_JEST_TEST) throw new Error("Jest only");
        return touchActives(now, barMap, history);
      }
    }
  } : {}),
  once,
  getState: () => STATE,
  setState: x => {
    requireCondition(
      IS_JEST_TEST,
      "setState is available only in Jest tests"
    );
    STATE = {
      sent: {},
      alerts: {},
      active: {},
      rangePending: {},
      ...(x || {})
    };
    TEST_STATE_READY = true;
  },
  normalizeExecutableQuote,
  validateRangeExecutableEntry
};
