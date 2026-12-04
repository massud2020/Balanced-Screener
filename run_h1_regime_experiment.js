"use strict";

const fs = require("fs");
const path = require("path");
const Engine = require("./engine.js");
const Backtest = require("./btengine.js");
const { loadCsvDetailed } = require("./data-utils.js");

const SYMBOL = process.env.SYMBOL_PREFIX || process.env.SYMBOL || "EURUSD";
const READY = "./data/colab_2024_2026/ready";
const OUT = "/storage/emulated/0/Download/Balanced-Screener/H1-Regime-Experiment";
const DAYS = Number(process.env.DAYS || 0);
const WARMUP_M5 = 300;
const WARMUP_M15 = 60;
const WARMUP_H1 = 220;
const PERCENTILES = [30, 40, 50, 60, 70];

const ATR = [
  { name: "A", rMult: 0.5, slMult: 1.0 },
  { name: "B", rMult: 0.75, slMult: 1.5 },
  { name: "C", rMult: 1.0, slMult: 2.0 }
];

function crypto(s) {
  return /USDT|BTC|ETH|SOL|CRYPTO/i.test(s);
}

function findFile(name) {
  const p = path.join(READY, name);
  return fs.existsSync(p) ? p : null;
}

function readCandles(file) {
  if (!file) return [];
  const r = loadCsvDetailed(file);
  return (r.candles || [])
    .filter(c => c && Number.isFinite(Number(c.time)))
    .map(c => ({
      ...c,
      time: Number(c.time),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close)
    }));
}

function loadTF(tf) {
  if (crypto(SYMBOL)) {
    const f = findFile(`${SYMBOL}_SPOT_${tf}.csv`) ||
              findFile(`${SYMBOL}_${tf}.csv`);
    if (!f) throw new Error(`Missing SPOT ${tf}`);
    return readCandles(f);
  }

  const bid = readCandles(findFile(`${SYMBOL}_BID_${tf}.csv`));
  const ask = readCandles(findFile(`${SYMBOL}_ASK_${tf}.csv`));
  if (!bid.length || !ask.length) throw new Error(`Missing BID/ASK ${tf}`);

  const askMap = new Map(ask.map(c => [c.time, c]));
  const out = [];

  for (const b of bid) {
    const a = askMap.get(b.time);
    if (!a) continue;

    const pairs = [
      [b.open, a.open], [b.high, a.high],
      [b.low, a.low], [b.close, a.close]
    ];

    if (pairs.some(([x, y]) =>
      !Number.isFinite(x) || !Number.isFinite(y) || x > y
    )) continue;

    out.push({
      time: b.time,
      open: b.open, high: b.high, low: b.low, close: b.close,
      bidOpen: b.open, bidHigh: b.high, bidLow: b.low, bidClose: b.close,
      askOpen: a.open, askHigh: a.high, askLow: a.low, askClose: a.close
    });
  }

  console.log(`[BID/ASK] ${tf}: ${out.length} paired candles`);
  return out;
}

function applyDays(data) {
  if (!DAYS || DAYS <= 0 || !data.length) return data;
  const start = data[data.length - 1].time - DAYS * 86400;
  return data.filter(c => c.time >= start);
}

function atr14(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;

  let sum = 0;
  for (let i = 1; i <= period; i++) {
    const c = candles[i], p = candles[i - 1];
    sum += Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    );
  }

  let value = sum / period;
  out[period] = value;

  for (let i = period + 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    );
    value = (value * (period - 1) + tr) / period;
    out[i] = value;
  }
  return out;
}

function lowerBound(data, time) {
  let lo = 0, hi = data.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (data[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sliceTime(data, start, end) {
  return data.filter(c => c.time >= start && c.time <= end);
}

function makeViews(m5, m15, h1) {
  const split = Math.max(1, Math.min(m5.length - 1, Math.floor(m5.length * 0.7)));
  const trainEnd = m5[split - 1].time;
  const testStart = m5[split].time;
  const end = m5[m5.length - 1].time;

  const m5Start = m5[Math.max(0, split - WARMUP_M5)].time;
  const m15StartIndex = Math.max(0, lowerBound(m15, testStart) - WARMUP_M15);
  const h1StartIndex = Math.max(0, lowerBound(h1, testStart) - WARMUP_H1);

  return {
    train: {
      m5: sliceTime(m5, m5[0].time, trainEnd),
      m15: sliceTime(m15, m5[0].time, trainEnd),
      h1: sliceTime(h1, h1[0].time, trainEnd),
      start: m5[0].time,
      end: trainEnd,
      minTrades: 100
    },
    test: {
      m5: sliceTime(m5, m5Start, end),
      m15: m15.slice(m15StartIndex).filter(c => c.time <= end),
      h1: h1.slice(h1StartIndex).filter(c => c.time <= end),
      start: testStart,
      end,
      minTrades: 30
    }
  };
}

function filterWindow(trades, start, end) {
  return (trades || []).filter(t => {
    const time = Number(t.openTime ?? t.entryTime ?? t.time ?? 0);
    return time >= start && time <= end;
  });
}

function costs() {
  if (!crypto(SYMBOL)) return [0];
  return process.env.COST_R
    ? [Number(process.env.COST_R)]
    : [0.2, 0.35, 0.5];
}

function percentile(values, p) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const pos = (a.length - 1) * p / 100;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

function trainH1Thresholds(h1, trainEnd) {
  const values = Engine.adx(h1, 14);
  const usable = [];

  for (let i = 0; i < h1.length; i++) {
    const closedAt = h1[i].time + 3600;
    if (closedAt <= trainEnd + 300 && Number.isFinite(values[i])) {
      usable.push(values[i]);
    }
  }

  if (usable.length < 100) {
    throw new Error(`Insufficient closed H1 ADX samples in Train: ${usable.length}`);
  }

  return {
    sampleCount: usable.length,
    thresholds: PERCENTILES.map(p => ({
      percentile: p,
      threshold: percentile(usable, p)
    }))
  };
}

function buildOpts(view, mode, scenario, costR) {
  const opts = {
    h1: true, m15: true, adx: true,
    pa: true, nc: true, trend: true, emax: true,
    atrPeriod: 14,
    atrScenario: scenario.name,
    rAtrMult: scenario.rMult,
    slAtr: scenario.slMult,
    costR,
    spreadPips: 0,
    commissionPips: 0,
    slippagePips: 0,
    atr14M5: atr14(view.m5),
    atr14M15: atr14(view.m15),
    atr14H1: atr14(view.h1)
  };

  if (mode.kind === "fixed") opts.mode = mode.value;
  if (mode.kind === "m5") opts.regimeSelector = "m5";
  if (mode.kind === "h1") {
    opts.regimeSelector = "h1";
    opts.h1AdxThreshold = mode.threshold;
  }

  return opts;
}

function runSlice(view, mode, scenario, costR) {
  const all = Backtest.runBacktestOnSymbol(
    SYMBOL, view.m5, view.m15, view.h1,
    buildOpts(view, mode, scenario, costR)
  );

  const trades = filterWindow(all, view.start, view.end);
  return {
    trades,
    stats: Backtest.calculateStats(trades)
  };
}

function avgR(s) {
  return s.total ? s.netR / s.total : 0;
}

function dominates(a, b) {
  const av = [a.stats.netR, a.stats.pf, avgR(a.stats), -a.stats.maxDD];
  const bv = [b.stats.netR, b.stats.pf, avgR(b.stats), -b.stats.maxDD];

  const noWorse = av.every((v, i) => v >= bv[i]);
  const strictlyBetter = av.some((v, i) => v > bv[i]);
  return noWorse && strictlyBetter;
}

function pareto(rows) {
  const eligible = rows.filter(r => r.stats.total >= 100);
  return eligible.filter(a => !eligible.some(b => b !== a && dominates(b, a)));
}

function cleanStats(s) {
  return {
    trades: s.total,
    wins: s.wins,
    losses: s.losses,
    flats: s.flats,
    winRate: s.winRate,
    netR: s.netR,
    pf: Number.isFinite(s.pf) ? s.pf : "Infinity",
    maxDD: s.maxDD,
    avgR: +avgR(s).toFixed(4)
  };
}

function csvCell(v) {
  const s = String(v ?? "");
  return `"${s.replace(/"/g, '""')}"`;
}

function main() {
  const m5 = applyDays(loadTF("M5"));
  const m15 = applyDays(loadTF("M15"));
  const h1 = applyDays(loadTF("H1"));

  if (m5.length < 500 || m15.length < 60 || h1.length < 220) {
    throw new Error("Insufficient M5/M15/H1 history for this experiment");
  }

  const views = makeViews(m5, m15, h1);
  const h1Data = trainH1Thresholds(views.train.h1, views.train.end);
  const rows = [];

  console.log(`SYMBOL=${SYMBOL}`);
  console.log(`M5=${m5.length} M15=${m15.length} H1=${h1.length}`);
  console.log(`Train H1 ADX samples=${h1Data.sampleCount}`);
  console.log("H1 thresholds:", h1Data.thresholds);

  for (const costR of costs()) {
    for (const scenario of ATR) {
      console.log(`\n=== ATR-${scenario.name} COST=${costR}R ===`);

      const controls = [
        { label: "FIXED_TREND", kind: "fixed", value: "pattern" },
        { label: "FIXED_RANGE", kind: "fixed", value: "range" },
        { label: "M5_SELECTOR", kind: "m5" }
      ];

      for (const mode of controls) {
        const tr = runSlice(views.train, mode, scenario, costR);
        const te = runSlice(views.test, mode, scenario, costR);

        rows.push({
          model: mode.label, percentile: "", threshold: "",
          scenario: scenario.name, costR, split: "TRAIN",
          stats: cleanStats(tr.stats),
          sampleStatus: tr.stats.total >= 100 ? "PASS" : "LOW_TRAIN_SAMPLE"
        });
        rows.push({
          model: mode.label, percentile: "", threshold: "",
          scenario: scenario.name, costR, split: "OOS",
          stats: cleanStats(te.stats),
          sampleStatus: te.stats.total >= 30 ? "PASS" : "LOW_OOS_SAMPLE"
        });
      }

      const candidates = [];

      for (const t of h1Data.thresholds) {
        const mode = {
          label: `H1_P${t.percentile}`,
          kind: "h1",
          threshold: t.threshold
        };

        const tr = runSlice(views.train, mode, scenario, costR);
        const candidate = {
          model: mode.label,
          percentile: t.percentile,
          threshold: +t.threshold.toFixed(6),
          scenario: scenario.name,
          costR,
          stats: tr.stats
        };

        candidates.push(candidate);
        rows.push({
          ...candidate,
          split: "TRAIN",
          stats: cleanStats(tr.stats),
          sampleStatus: tr.stats.total >= 100 ? "PASS" : "LOW_TRAIN_SAMPLE"
        });
      }

      const selected = pareto(candidates);
      console.log(`H1 Pareto candidates=${selected.length}/${candidates.length}`);

      for (const candidate of selected) {
        const mode = {
          label: candidate.model,
          kind: "h1",
          threshold: candidate.threshold
        };

        const te = runSlice(views.test, mode, scenario, costR);
        rows.push({
          model: candidate.model,
          percentile: candidate.percentile,
          threshold: candidate.threshold,
          scenario: scenario.name,
          costR,
          split: "OOS",
          stats: cleanStats(te.stats),
          sampleStatus: te.stats.total >= 30 ? "PASS" : "LOW_OOS_SAMPLE",
          paretoSelected: true
        });
      }
    }
  }

  fs.mkdirSync(OUT, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  const base = path.join(OUT, `${SYMBOL}_H1_Regime_${stamp}`);

  fs.writeFileSync(`${base}.json`, JSON.stringify({
    metadata: {
      symbol: SYMBOL,
      trainRatio: 0.70,
      h1AdxPeriod: 14,
      h1AdxSamples: h1Data.sampleCount,
      percentiles: PERCENTILES,
      m5WarmupCandles: WARMUP_M5,
      m15WarmupCandles: WARMUP_M15,
      h1WarmupCandles: WARMUP_H1,
      thresholds: h1Data.thresholds,
      note: "H1 thresholds derived from Train only. OOS run only for H1 Pareto candidates."
    },
    results: rows
  }, null, 2) + "\n");

  const columns = [
    "model", "percentile", "threshold", "scenario",
    "costR", "split", "trades", "winRate",
    "netR", "pf", "maxDD", "avgR", "sampleStatus"
  ];

  const csv = [
    columns.join(","),
    ...rows.map(r => {
      const s = r.stats || {};
      return columns.map(k => csvCell(
        ["trades", "winRate", "netR", "pf", "maxDD", "avgR"].includes(k)
          ? s[k] : r[k]
      )).join(",");
    })
  ].join("\n");

  fs.writeFileSync(`${base}.csv`, csv + "\n");

  const md = [
    `# H1 Regime Experiment — ${SYMBOL}`,
    "",
    `- Train/OOS: 70/30 chronological`,
    `- H1 ADX samples used for thresholds: ${h1Data.sampleCount}`,
    `- H1 warmup for OOS: ${WARMUP_H1} candles`,
    `- M15 warmup for OOS: ${WARMUP_M15} candles`,
    `- M5 warmup for OOS: ${WARMUP_M5} candles`,
    "- Thresholds calculated from Train only",
    "- OOS results included for fixed/M5 controls and H1 Pareto candidates",
    "",
    "| Model | ATR | Cost R | Split | Trades | Net R | PF | Max DD | Avg R | Status |",
    "|---|---:|---:|---|---:|---:|---:|---:|---:|---|",
    ...rows.map(r => {
      const s = r.stats;
      return `| ${r.model} | ${r.scenario} | ${r.costR} | ${r.split} | ${s.trades} | ${s.netR} | ${s.pf} | ${s.maxDD} | ${s.avgR} | ${r.sampleStatus} |`;
    })
  ].join("\n");

  fs.writeFileSync(`${base}.md`, md + "\n");

  console.log("\nEXPERIMENT COMPLETE");
  console.log(`JSON: ${base}.json`);
  console.log(`CSV:  ${base}.csv`);
  console.log(`MD:   ${base}.md`);
}

try {
  main();
} catch (err) {
  console.error("EXPERIMENT FAILED:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
}
