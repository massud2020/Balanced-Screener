const fs = require("fs");
const path = require("path");
const Backtest = require("./btengine.js");
const { loadCsvDetailed } = require("./data-utils.js");

const activePrefix =
  process.env.SYMBOL_PREFIX || process.env.SYMBOL || "EURUSD";
const readyDir = "./data/colab_2024_2026/ready";
const daysFilter = Number(process.env.DAYS || 0);
const warmupCandles = Math.max(
  200,
  Math.min(500, Number(process.env.WARMUP_CANDLES || 300))
);

const ATR_SCENARIOS = [
  { name: "A", rMult: 0.5, slMult: 1.0 },
  { name: "B", rMult: 0.75, slMult: 1.5 },
  { name: "C", rMult: 1.0, slMult: 2.0 },
];

function isCryptoSymbol(symbol) {
  return /USDT|BTC|ETH|SOL|CRYPTO/i.test(String(symbol || ""));
}

function getCostScenarios(symbol) {
  if (isCryptoSymbol(symbol)) {
    return process.env.COST_R
      ? [Number(process.env.COST_R)]
      : [0.2, 0.35, 0.5];
  }
  // Forex and Gold: spread is embedded in executable BID/ASK prices.
  return [0];
}

function findCandleFile(name) {
  const p1 = path.join(readyDir, name);
  if (fs.existsSync(p1)) return p1;
  const p2 = path.join(".", name);
  if (fs.existsSync(p2)) return p2;
  return null;
}

function normalizeLoadedCandles(filePath) {
  if (!filePath) return [];
  const res = loadCsvDetailed(filePath);
  const arr = res && Array.isArray(res.candles) ? res.candles : [];
  return arr
    .filter((c) => c && Number.isFinite(Number(c.time)))
    .map((c) => ({
      ...c,
      time: Number(c.time),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
    }));
}

function resolveCandleFile(prefix, tf) {
  const candidates = isCryptoSymbol(prefix)
    ? [
        `${prefix}_SPOT_${tf}.csv`,
        `${prefix}_${tf}.csv`,
      ]
    : [];

  for (const name of candidates) {
    const found = findCandleFile(name);
    if (found) return found;
  }
  return null;
}

function loadCandlesWithFallback(prefix, tf) {
  if (isCryptoSymbol(prefix)) {
    const filePath = resolveCandleFile(prefix, tf);
    if (!filePath) {
      console.error(`[DATA ERROR] Missing SPOT file: ${prefix} ${tf}`);
      return [];
    }
    const candles = normalizeLoadedCandles(filePath);
    console.log(`[DATA] ${prefix} ${tf} SPOT: ${candles.length} candles`);
    return candles;
  }

  const bidPath = findCandleFile(`${prefix}_BID_${tf}.csv`);
  const askPath = findCandleFile(`${prefix}_ASK_${tf}.csv`);

  if (!bidPath || !askPath) {
    console.error(
      `[DATA ERROR] BID/ASK pair required for ${prefix} ${tf}. ` +
      `BID=${bidPath ? "FOUND" : "MISSING"}, ASK=${askPath ? "FOUND" : "MISSING"}`
    );
    return [];
  }

  const bidCandles = normalizeLoadedCandles(bidPath);
  const askCandles = normalizeLoadedCandles(askPath);

  const askByTime = new Map(askCandles.map((c) => [c.time, c]));
  const bidTimes = new Set(bidCandles.map((c) => c.time));

  let bidOnly = 0;
  let askOnly = 0;
  let invalidQuotePairs = 0;
  const combined = [];

  for (const bid of bidCandles) {
    const ask = askByTime.get(bid.time);
    if (!ask) {
      bidOnly++;
      continue;
    }

    const quotePairs = [
      [bid.open, ask.open],
      [bid.high, ask.high],
      [bid.low, ask.low],
      [bid.close, ask.close],
    ];

    if (quotePairs.some(([b, a]) =>
      !Number.isFinite(b) || !Number.isFinite(a) || b > a
    )) {
      invalidQuotePairs++;
      continue;
    }

    combined.push({
      time: bid.time,

      // BID is the base candle stream for signal and ATR calculations.
      open: bid.open,
      high: bid.high,
      low: bid.low,
      close: bid.close,

      bidOpen: bid.open,
      bidHigh: bid.high,
      bidLow: bid.low,
      bidClose: bid.close,

      askOpen: ask.open,
      askHigh: ask.high,
      askLow: ask.low,
      askClose: ask.close,
    });
  }

  for (const ask of askCandles) {
    if (!bidTimes.has(ask.time)) askOnly++;
  }

  console.log(
    `[BID/ASK] ${prefix} ${tf}: BID=${bidCandles.length}, ` +
    `ASK=${askCandles.length}, PAIRED=${combined.length}, ` +
    `BID_ONLY=${bidOnly}, ASK_ONLY=${askOnly}, ` +
    `INVALID_QUOTES=${invalidQuotePairs}`
  );

  if (!combined.length) {
    console.error(`[DATA ERROR] No valid timestamp-matched BID/ASK candles: ${prefix} ${tf}`);
  }

  return combined;
}

function applyDaysFilter(candles) {
  if (!Array.isArray(candles) || !candles.length || !daysFilter || daysFilter <= 0) {
    return candles;
  }
  const endSec = candles[candles.length - 1].time;
  const startSec = endSec - daysFilter * 86400;
  return candles.filter((c) => c.time >= startSec);
}

function computeAtr14Series(candles, period = 14) {
  const atr = new Array(candles.length).fill(null);
  if (!Array.isArray(candles) || candles.length <= period) return atr;

  const tr = new Array(candles.length).fill(0);
  for (let i = 0; i < candles.length; i++) {
    const high = Number(candles[i].high);
    const low = Number(candles[i].low);
    if (i === 0) {
      tr[i] = high - low;
    } else {
      const prevClose = Number(candles[i - 1].close);
      tr[i] = Math.max(
        high - low,
        Math.abs(high - prevClose),
        Math.abs(low - prevClose)
      );
    }
  }

  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let currentAtr = sum / period;
  atr[period] = currentAtr;

  for (let i = period + 1; i < candles.length; i++) {
    currentAtr = (currentAtr * (period - 1) + tr[i]) / period;
    atr[i] = currentAtr;
  }
  return atr;
}

function sliceByTimeWindow(candles, startSec, endSec) {
  return candles.filter((c) => c.time >= startSec && c.time <= endSec);
}

function buildSplitViews(m5, m15, h1) {
  const n = m5.length;
  const splitIdx = Math.max(1, Math.min(n - 1, Math.floor(n * 0.7)));
  const trainEndSec = m5[splitIdx - 1].time;
  const testStartSec = m5[splitIdx].time;
  const endSec = m5[n - 1].time;

  const testWarmupStartIdx = Math.max(0, splitIdx - warmupCandles);
  const testWarmupStartSec = m5[testWarmupStartIdx].time;

  return {
    train: {
      m5: sliceByTimeWindow(m5, m5[0].time, trainEndSec),
      m15: sliceByTimeWindow(m15, m5[0].time, trainEndSec),
      h1: sliceByTimeWindow(h1, m5[0].time, trainEndSec),
      evalStartSec: m5[0].time,
      evalEndSec: trainEndSec,
      minTrades: 100,
    },
    test: {
      m5: sliceByTimeWindow(m5, testWarmupStartSec, endSec),
      m15: sliceByTimeWindow(m15, testWarmupStartSec, endSec),
      h1: sliceByTimeWindow(h1, testWarmupStartSec, endSec),
      evalStartSec: testStartSec,
      evalEndSec: endSec,
      minTrades: 30,
    },
  };
}

function filterTradesInWindow(trades, startSec, endSec) {
  if (!Array.isArray(trades)) return [];
  return trades.filter((t) => {
    const ts = Number(t.openTime ?? t.entryTime ?? t.time ?? 0);
    return ts >= startSec && ts <= endSec;
  });
}


function exportBaselineTrades(symbol, mode, scenario, costR, split, trades, view) {
  if (process.env.EXPORT_TRADES !== "1") return;

  const crypto = require("crypto");
  const outputDir = "/storage/emulated/0/Download/Balanced-Screener/Stage9_EURUSD_BE_Trade_Audit_20261203_114328/baseline-trades";

  fs.mkdirSync(outputDir, { recursive: true });

  const costTag = String(costR).replace(/[^0-9a-zA-Z.-]/g, "_");
  const fileName = `${symbol}_${mode}_cost-${costTag}_ATR-${scenario.name}_${split}.json`;
  const filePath = path.join(outputDir, fileName);

  const payload = {
    metadata: {
      symbol,
      mode,
      scenario: scenario.name,
      rMult: scenario.rMult,
      slMult: scenario.slMult,
      costR,
      split,
      evalStartSec: view.evalStartSec,
      evalEndSec: view.evalEndSec,
      tradeCount: trades.length
    },
    trades
  };

  const content = JSON.stringify(payload, null, 2) + "\n";
  const hash = crypto.createHash("sha256").update(content, "utf8").digest("hex");

  fs.writeFileSync(filePath, content, "utf8");

  console.log(`[BASELINE] ${split}: ${filePath}`);
  console.log(`[BASELINE] Trades=${trades.length} SHA256=${hash}`);
}

function runSingleConfig(symbol, views, mode, scenario, costR) {
  const buildOpts = (slice) => ({
    h1: true,
    m15: true,
    adx: true,
    pa: true,
    nc: true,
    trend: true,
    emax: true,
    mode,
    atrPeriod: 14,
    atrScenario: scenario.name,
    rAtrMult: scenario.rMult,
    slAtr: scenario.slMult,
    costR,
    spreadPips: 0,
    commissionPips: 0,
    slippagePips: 0,
    atr14M5: computeAtr14Series(slice.m5, 14),
    atr14M15: computeAtr14Series(slice.m15, 14),
    atr14H1: computeAtr14Series(slice.h1, 14),
  });

  const trainAll = Backtest.runBacktestOnSymbol(
    symbol,
    views.train.m5,
    views.train.m15,
    views.train.h1,
    buildOpts(views.train)
  );
  const trainTrades = filterTradesInWindow(
    trainAll,
    views.train.evalStartSec,
    views.train.evalEndSec
  );
  const trainStats = Backtest.calculateStats(trainTrades);

  const testAll = Backtest.runBacktestOnSymbol(
    symbol,
    views.test.m5,
    views.test.m15,
    views.test.h1,
    buildOpts(views.test)
  );
  const testTrades = filterTradesInWindow(
    testAll,
    views.test.evalStartSec,
    views.test.evalEndSec
  );
  const testStats = Backtest.calculateStats(testTrades);

  exportBaselineTrades(symbol, mode, scenario, costR, "TRAIN", trainTrades, views.train);
  exportBaselineTrades(symbol, mode, scenario, costR, "TEST", testTrades, views.test);


  const validTrain = (trainStats.total || 0) >= views.train.minTrades;
  const validTest = (testStats.total || 0) >= views.test.minTrades;

  return {
    trainStats,
    testStats,
    validTrain,
    validTest,
    qualified: validTrain && validTest,
  };
}

const m5 = applyDaysFilter(loadCandlesWithFallback(activePrefix, "M5"));
const m15 = applyDaysFilter(loadCandlesWithFallback(activePrefix, "M15"));
const h1 = applyDaysFilter(loadCandlesWithFallback(activePrefix, "H1"));

if (!m5.length || !m15.length || !h1.length) {
  console.error(`Missing candles for ${activePrefix} in ${readyDir}`);
  process.exit(1);
}

const views = buildSplitViews(m5, m15, h1);
const costScenarios = getCostScenarios(activePrefix);
const modes = ["pattern", "range"];

for (const mode of modes) {
  for (const costR of costScenarios) {
    console.log(
      `\n=== Backtest (${activePrefix}) | Mode: ${mode} | Cost: ${costR.toFixed(2)}R ===`
    );
    for (const sc of ATR_SCENARIOS) {
      const res = runSingleConfig(activePrefix, views, mode, sc, costR);
      const status = res.qualified
        ? "PASS (100+/30+)"
        : `LOW_TRADES (Tr:${res.trainStats.total || 0}/100, Te:${res.testStats.total || 0}/30)`;

      console.log(
        `ATR-${sc.name} [1R=${sc.rMult}x, SL=${sc.slMult}x] | ` +
          `Train: ${res.trainStats.total || 0}t, NetR=${res.trainStats.netR ?? 0}, PF=${res.trainStats.pf ?? 0} | ` +
          `Test: ${res.testStats.total || 0}t, NetR=${res.testStats.netR ?? 0}, PF=${res.testStats.pf ?? 0} | ` +
          `${status}`
      );
    }
  }
}
