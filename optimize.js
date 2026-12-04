const fs = require("fs");
const path = require("path");
const Backtest = require("./btengine.js");
const { loadCsvDetailed, inspectCandles, classifyGaps } = require("./data-utils.js");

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

const EXIT_CONFIGS = [
  { label: "EMA21", exitMode: "EMA21" },
  { label: "EMA50", exitMode: "EMA50" },
  { label: "RSI_DIV", exitMode: "RSI_DIV" },
  { label: "CHAND_2x", exitMode: "CHANDELIER", chandelierMult: 2 },
  { label: "CHAND_2.5x", exitMode: "CHANDELIER", chandelierMult: 2.5 },
  { label: "CHAND_3x", exitMode: "CHANDELIER", chandelierMult: 3 },
  { label: "CHAND_3.5x", exitMode: "CHANDELIER", chandelierMult: 3.5 },
  { label: "CHAND_4x", exitMode: "CHANDELIER", chandelierMult: 4 },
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


const DATA_DIAGNOSTICS = [];

function normalizeLoadedCandles(filePath, source, tf) {
  if (!filePath) return [];

  const res = loadCsvDetailed(filePath);
  const arr = res && Array.isArray(res.candles) ? res.candles : [];

  const candles = arr
    .filter((c) => c && Number.isFinite(Number(c.time)))
    .map((c) => ({
      ...c,
      time: Number(c.time),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
    }));

  const intervalSec = {
    M5: 300,
    M15: 900,
    H1: 3600,
  }[tf];

  const quality = intervalSec
    ? inspectCandles(candles, intervalSec)
    : null;

  const gapAnalysis = intervalSec
    ? classifyGaps(
        candles,
        intervalSec,
        isCryptoSymbol(activePrefix) ? "CRYPTO" : "FOREX_GOLD"
      )
    : null;

  DATA_DIAGNOSTICS.push({
    source,
    timeframe: tf,
    file: path.basename(filePath),
    rawRows: Number(res.rawRows || 0),
    validCandles: candles.length,
    invalidRows: Number(res.invalidRows || 0),
    duplicateRows: Number(res.duplicateRows || 0),
    outOfOrderRows: Number(res.outOfOrderRows || 0),
    reversedInput: Boolean(res.reversedInput),
    inputOrdering: res.inputOrdering || "UNKNOWN",
    gaps: quality ? quality.gaps : null,
    largestGapSec: quality ? quality.largestGapSec : null,
    gapMarketClosed: gapAnalysis ? gapAnalysis.marketClosed : null,
    gapSessionHolidayReview: gapAnalysis ? gapAnalysis.sessionHolidayReview : null,
    gapUnexpected: gapAnalysis ? gapAnalysis.unexpected : null,
    gapDetails: gapAnalysis ? gapAnalysis.details : [],
  });

  return candles;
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
    const candles = normalizeLoadedCandles(filePath, "SPOT", tf);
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

  const bidCandles = normalizeLoadedCandles(bidPath, "BID", tf);
  const askCandles = normalizeLoadedCandles(askPath, "ASK", tf);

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

  DATA_DIAGNOSTICS.push({
    source: "BID_ASK_PAIR",
    timeframe: tf,
    file: `${prefix}_BID_${tf}.csv + ${prefix}_ASK_${tf}.csv`,
    bidCandles: bidCandles.length,
    askCandles: askCandles.length,
    pairedCandles: combined.length,
    bidOnly,
    askOnly,
    invalidQuotePairs,
  });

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

function buildCandidateOpts(mode, exitConfig, scenario, costR, slice) {
  return {
    h1: true,
    m15: true,
    adx: true,
    pa: true,
    nc: true,
    trend: true,
    emax: true,
    mode,
    exitMode: exitConfig.exitMode,
    ...(exitConfig.chandelierMult != null
      ? { chandelierMult: exitConfig.chandelierMult, chandelierAtrPeriod: 22 }
      : {}),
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
  };
}


function getStatsForOptimizer(stats) {
  const total = Number(stats?.total || 0);
  const netR = Number(stats?.netR ?? 0);

  return {
    count: total,
    wins: Number(stats?.wins || 0),
    losses: Number(stats?.losses || 0),
    flats: Number(stats?.flats || 0),
    winRate: Number(stats?.winRate ?? 0),
    netR,
    pf: Number(stats?.pf ?? 0),
    maxDD: Number(stats?.maxDD ?? 0),
    avgR: total > 0 ? netR / total : 0,
  };
}

function evaluateCandidate(symbol, views, mode, exitConfig, scenario, costR) {
  // Candidate selection is based exclusively on TRAIN.
  const trainAll = Backtest.runBacktestOnSymbol(
    symbol,
    views.train.m5,
    views.train.m15,
    views.train.h1,
    buildCandidateOpts(mode, exitConfig, scenario, costR, views.train)
  );

  const trainTrades = filterTradesInWindow(
    trainAll,
    views.train.evalStartSec,
    views.train.evalEndSec
  );

  const stats = getStatsForOptimizer(
    Backtest.calculateStats(trainTrades)
  );

  return {
    mode,
    exitMethod: exitConfig.label,
    exitMode: exitConfig.exitMode,
    chandelierMult: exitConfig.chandelierMult ?? null,
    scenario: scenario.name,
    costR,

    trainCount: stats.count,
    trainWins: stats.wins,
    trainLosses: stats.losses,
    trainFlats: stats.flats,
    trainWinRate: stats.winRate,
    trainNetR: stats.netR,
    trainPF: stats.pf,
    trainMaxDD: stats.maxDD,
    trainAvgR: stats.avgR,

    eligible: stats.count >= views.train.minTrades,
    pareto: false,

    oosEvaluated: false,
    oosCount: null,
    oosWins: null,
    oosLosses: null,
    oosFlats: null,
    oosWinRate: null,
    oosNetR: null,
    oosPF: null,
    oosMaxDD: null,
    oosAvgR: null,
    oosSampleStatus: "NOT_EVALUATED",
  };
}

function evaluateOos(symbol, views, candidate) {
  const exitConfig = {
    label: candidate.exitMethod,
    exitMode: candidate.exitMode,
    ...(candidate.chandelierMult != null
      ? { chandelierMult: candidate.chandelierMult }
      : {}),
  };

  const scenario = ATR_SCENARIOS.find(
    (item) => item.name === candidate.scenario
  );

  if (!scenario) {
    throw new Error(
      `Unknown ATR scenario: ${candidate.scenario}`
    );
  }

  const testAll = Backtest.runBacktestOnSymbol(
    symbol,
    views.test.m5,
    views.test.m15,
    views.test.h1,
    buildCandidateOpts(
      candidate.mode,
      exitConfig,
      scenario,
      candidate.costR,
      views.test
    )
  );

  const testTrades = filterTradesInWindow(
    testAll,
    views.test.evalStartSec,
    views.test.evalEndSec
  );

  return getStatsForOptimizer(
    Backtest.calculateStats(testTrades)
  );
}

// Pareto objectives:
// maximize Net R, PF, Avg R/trade; minimize Max Drawdown.
function paretoDominates(a, b) {
  const av = [
    a.trainNetR,
    a.trainPF,
    a.trainAvgR,
    -a.trainMaxDD,
  ];

  const bv = [
    b.trainNetR,
    b.trainPF,
    b.trainAvgR,
    -b.trainMaxDD,
  ];

  let strictlyBetter = false;

  for (let i = 0; i < av.length; i++) {
    if (Number.isNaN(av[i]) || Number.isNaN(bv[i])) {
      return false;
    }

    if (av[i] < bv[i]) return false;
    if (av[i] > bv[i]) strictlyBetter = true;
  }

  return strictlyBetter;
}

function getParetoFrontier(candidates) {
  const eligible = candidates.filter((item) => item.eligible);

  return eligible.filter((candidate, index) => {
    return !eligible.some((other, otherIndex) => {
      return otherIndex !== index &&
        paretoDominates(other, candidate);
    });
  });
}


function csvEscape(value) {
  if (value === null || value === undefined) return "";
  const str = String(value);
  return /[",\r\n]/.test(str)
    ? `"${str.replace(/"/g, '""')}"`
    : str;
}

function writeOptimizerReports(mode, costR, candidates, frontier, views) {
  const reportDir = "/storage/emulated/0/Download/Balanced-Screener";
  fs.mkdirSync(reportDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeSymbol = String(activePrefix).replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeMode = String(mode.key).replace(/[^a-zA-Z0-9_-]/g, "_");
  const costTag = Number(costR).toFixed(2).replace(".", "_");

  const baseName =
    `${safeSymbol}_${safeMode}_cost-${costTag}_${stamp}`;

  const csvPath = path.join(reportDir, `${baseName}.csv`);
  const mdPath = path.join(reportDir, `${baseName}.md`);

  const columns = [
    "mode",
    "exitMethod",
    "exitMode",
    "chandelierMult",
    "scenario",
    "costR",
    "eligible",
    "pareto",

    "trainCount",
    "trainWins",
    "trainLosses",
    "trainFlats",
    "trainWinRate",
    "trainNetR",
    "trainPF",
    "trainMaxDD",
    "trainAvgR",

    "oosEvaluated",
    "oosCount",
    "oosWins",
    "oosLosses",
    "oosFlats",
    "oosWinRate",
    "oosNetR",
    "oosPF",
    "oosMaxDD",
    "oosAvgR",
    "oosSampleStatus",
  ];

  const csvLines = [
    columns.join(","),
    ...candidates.map((candidate) =>
      columns.map((key) => csvEscape(candidate[key])).join(",")
    ),
  ];

  fs.writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8");

  const gapCsvPath = path.join(reportDir, `${baseName}_gap_diagnostics.csv`);
  const gapCsvColumns = [
    "source", "timeframe", "file", "assetClass",
    "previousUtc", "nextUtc", "gapSec", "gapHours", "category"
  ];
  const gapCsvLines = [gapCsvColumns.join(",")];

  for (const item of DATA_DIAGNOSTICS) {
    for (const gap of (item.gapDetails || [])) {
      const row = {
        source: item.source,
        timeframe: item.timeframe,
        file: item.file,
        assetClass: isCryptoSymbol(activePrefix) ? "CRYPTO" : "FOREX_GOLD",
        ...gap,
      };
      gapCsvLines.push(
        gapCsvColumns.map((key) => csvEscape(row[key])).join(",")
      );
    }
  }

  fs.writeFileSync(gapCsvPath, gapCsvLines.join("\n") + "\n", "utf8");

  const diagnosticLines = DATA_DIAGNOSTICS.map((item) =>
    `| ${item.source} | ${item.timeframe} | ${item.file} | ` +
    `${item.rawRows ?? ""} | ${item.validCandles ?? ""} | ` +
    `${item.invalidRows ?? ""} | ${item.duplicateRows ?? ""} | ` +
    `${item.outOfOrderRows ?? ""} | ${item.gaps ?? ""} | ` +
    `${item.largestGapSec ?? ""} | ${item.gapMarketClosed ?? ""} | ` +
    `${item.gapSessionHolidayReview ?? ""} | ${item.gapUnexpected ?? ""} | ` +
    `${item.pairedCandles ?? ""} | ${item.bidOnly ?? ""} | ` +
    `${item.askOnly ?? ""} | ${item.invalidQuotePairs ?? ""} |`
  );

  const candidateLines = candidates.map((c) =>
    `| ${c.exitMethod} | ${c.scenario} | ${c.trainCount} | ` +
    `${c.trainNetR} | ${c.trainPF} | ${c.trainMaxDD} | ` +
    `${c.trainAvgR} | ${c.eligible ? "YES" : "NO"} | ` +
    `${c.pareto ? "YES" : "NO"} | ${c.oosCount ?? ""} | ` +
    `${c.oosNetR ?? ""} | ${c.oosPF ?? ""} | ` +
    `${c.oosMaxDD ?? ""} | ${c.oosSampleStatus} |`
  );

  const md = [
    `# Balanced Screener Optimizer Report`,
    ``,
    `- Symbol: ${activePrefix}`,
    `- Strategy: ${mode.label}`,
    `- Cost: ${costR}R`,
    `- Generated: ${new Date().toISOString()}`,
    `- Selection method: TRAIN-only Pareto frontier`,
    `- OOS role: validation/reporting only`,
    ``,
    `## Chronological split`,
    ``,
    `| Segment | M5 candles | Evaluation start | Evaluation end | Minimum trades |`,
    `|---|---:|---|---|---:|`,
    `| Train | ${views.train.m5.length} | ${new Date(views.train.evalStartSec * 1000).toISOString()} | ${new Date(views.train.evalEndSec * 1000).toISOString()} | ${views.train.minTrades} |`,
    `| OOS | ${views.test.m5.length} (includes warm-up) | ${new Date(views.test.evalStartSec * 1000).toISOString()} | ${new Date(views.test.evalEndSec * 1000).toISOString()} | ${views.test.minTrades} |`,
    ``,
    `## Pareto summary`,
    ``,
    `- Total candidates: ${candidates.length}`,
    `- Train-eligible candidates: ${candidates.filter(c => c.eligible).length}`,
    `- Pareto candidates: ${frontier.length}`,
    `- OOS evaluated candidates: ${candidates.filter(c => c.oosEvaluated).length}`,
    ``,
    `## Candidate results`,
    ``,
    `| Exit | ATR | Train trades | Train Net R | Train PF | Train Max DD | Train Avg R | Eligible | Pareto | OOS trades | OOS Net R | OOS PF | OOS Max DD | OOS status |`,
    `|---|---|---:|---:|---:|---:|---:|---|---|---:|---:|---:|---:|---|`,
    ...candidateLines,
    ``,
    `## Data quality diagnostics`,
    ``,
    `Counts below are taken from the current CSV loader and BID/ASK pairing stage. They are diagnostics; no missing candles are fabricated or forward-filled.`,
    ``,
    `| Source | TF | File | Raw rows | Valid candles | Invalid | Duplicates | Out of order | Gaps | Largest gap (sec) | Weekly closed | Holiday review | Unexpected | Paired | BID only | ASK only | Invalid quote pairs |`,
    `|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    ...diagnosticLines,
    ``,
    `## Interpretation notes`,
    ``,
    `- Candidates are eligible for Pareto analysis only when Train has at least ${views.train.minTrades} trades.`,
    `- OOS is evaluated only for the Train Pareto frontier.`,
    `- OOS metrics do not alter candidate eligibility, Pareto membership, or selection.`,
    `- OOS sample status requires at least ${views.test.minTrades} trades.`,
    `- SPOT loader rejection counts are reported from loadCsvDetailed; BID/ASK pairing exclusions are reported separately.`,
    `- Gap categories are diagnostic labels only; they do not reject candles or alter candidate eligibility.`,
    `- MARKET_CLOSED identifies a recurring Friday-to-Sunday/Monday Forex/Gold closure pattern.`,
    `- SESSION_OR_HOLIDAY_REVIEW is a possible holiday-hours gap, not a confirmed exchange calendar classification.`,
    `- UNEXPECTED_GAP requires review; no candles are fabricated, removed, or forward-filled by this classification.`,
    ``,
    `Candidate CSV: ${path.basename(csvPath)}`,
    `Gap diagnostics CSV: ${path.basename(gapCsvPath)}`,
    ``,
  ].join("\n");

  fs.writeFileSync(mdPath, md, "utf8");

  console.log(`[REPORT] CSV: ${csvPath}`);
  console.log(`[REPORT] Markdown: ${mdPath}`);
  console.log(`[REPORT] Gap diagnostics CSV: ${gapCsvPath}`);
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
const modes = [
  { key: "pattern", label: "Trend (Pattern)" },
  { key: "range", label: "Range" },
];


for (const m of modes) {
  for (const costR of costScenarios) {
    console.log(
      `\n=== Optimize ${m.label} (${activePrefix}) | Cost: ${costR.toFixed(2)}R ===`
    );

    console.log(
      "Exit       | ATR | Trades | Net R | PF | Max DD | Avg R | Train status"
    );
    console.log(
      "--------------------------------------------------------------------------"
    );

    const candidates = [];

    for (const exitConfig of EXIT_CONFIGS) {
      for (const scenario of ATR_SCENARIOS) {
        const item = evaluateCandidate(
          activePrefix,
          views,
          m.key,
          exitConfig,
          scenario,
          costR
        );

        candidates.push(item);

        console.log(
          `${item.exitMethod.padEnd(10)} | ${scenario.name} | ` +
          `${String(item.trainCount).padStart(6)} | ` +
          `${item.trainNetR.toFixed(2).padStart(6)} | ` +
          `${String(item.trainPF).padStart(5)} | ` +
          `${item.trainMaxDD.toFixed(2).padStart(6)} | ` +
          `${item.trainAvgR.toFixed(4).padStart(7)} | ` +
          `${item.eligible ? "ELIGIBLE" : "INSUFFICIENT_TRAIN_SAMPLE"}`
        );
      }
    }

    // Pareto frontier is calculated only from TRAIN metrics.
    const frontier = getParetoFrontier(candidates);

    for (const candidate of frontier) {
      candidate.pareto = true;
    }

    console.log(
      `\n-> TRAIN Pareto frontier: ${frontier.length} candidate(s)`
    );

    for (const candidate of frontier) {
      console.log(
        `   ${candidate.exitMethod} | ATR=${candidate.scenario} | ` +
        `Trades=${candidate.trainCount} | NetR=${candidate.trainNetR.toFixed(2)} | ` +
        `PF=${candidate.trainPF} | MaxDD=${candidate.trainMaxDD.toFixed(2)}R | ` +
        `AvgR=${candidate.trainAvgR.toFixed(4)}`
      );
    }

    // OOS is validation/reporting only. It never changes the frontier.
    if (frontier.length > 0) {
      console.log(
        "\n-> OOS validation only; no OOS-based ranking or selection:"
      );

      for (const candidate of frontier) {
        const oos = evaluateOos(activePrefix, views, candidate);

        candidate.oosEvaluated = true;
        candidate.oosCount = oos.count;
        candidate.oosWins = oos.wins;
        candidate.oosLosses = oos.losses;
        candidate.oosFlats = oos.flats;
        candidate.oosWinRate = oos.winRate;
        candidate.oosNetR = oos.netR;
        candidate.oosPF = oos.pf;
        candidate.oosMaxDD = oos.maxDD;
        candidate.oosAvgR = oos.avgR;

        candidate.oosSampleStatus =
          oos.count >= views.test.minTrades
            ? "OOS_SAMPLE_OK"
            : "INSUFFICIENT_OOS_SAMPLE";

        console.log(
          `   ${candidate.exitMethod} | ATR=${candidate.scenario} | ` +
          `Trades=${oos.count} | Win=${oos.winRate}% | ` +
          `NetR=${oos.netR.toFixed(2)} | PF=${oos.pf} | ` +
          `MaxDD=${oos.maxDD.toFixed(2)}R | ` +
          `AvgR=${oos.avgR.toFixed(4)} | ${candidate.oosSampleStatus}`
        );
      }
    } else {
      console.log(
        "-> No TRAIN candidate met the minimum requirement of 100 trades. OOS not run."
      );
    }

    writeOptimizerReports(m, costR, candidates, frontier, views);
  }
}
