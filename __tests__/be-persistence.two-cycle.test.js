const fs = require("fs");
const os = require("os");
const path = require("path");

const FIXED_NOW = 1800000000;
const T1 = FIXED_NOW - 300;
const T2 = FIXED_NOW;

const SYMBOLS = [
  ["READY1", "READY1-USDT", null, 2, 0],
  ["READY2", "READY2-USDT", null, 2, 0],
  ["READY3", "READY3-USDT", null, 2, 0],
  ["READY4", "READY4-USDT", null, 2, 0],
  ["ACTIVE", "ACTIVE-USDT", null, 2, 0]
];

let originalCwd;
let originalFetch;
let tempDir;
let scan;
let realTradePolicy;
let resolveSpy;
let activeM5FetchCount;
let secondActiveM5Rows;

function makeRows(endTime, step, count = 300) {
  return Array.from({ length: count }, (_, i) => {
    const time = endTime - step * (count - 1 - i);
    return [
      String(time * 1000),
      "100.2",
      "100.8",
      "100.1",
      "100.5",
      "0",
      "0",
      "0",
      "1"
    ];
  });
}

function makeActiveM5Rows(cycle) {
  let times;

  if (cycle === 1) {
    times = Array.from(
      { length: 300 },
      (_, i) => T1 - 300 * (299 - i)
    );
  } else {
    // Only the next candle is available after the persisted cursor T1.
    // T1 itself is deliberately absent from the second data window.
    times = [T2];
  }

  const rows = times.map(time => [
    String(time * 1000),
    "100.2",
    "100.8",
    "100.1",
    "100.5",
    "0",
    "0",
    "0",
    "1"
  ]);

  const targetTime = cycle === 1 ? T1 : T2;
  const targetIndex = rows.findIndex(
    row => Number(row[0]) === targetTime * 1000
  );

  if (targetIndex < 0) {
    throw new Error("Target candle missing from generated test data");
  }

  if (cycle === 1) {
    // T1: closes at +1.2R and does not retest entry.
    rows[targetIndex] = [
      String(T1 * 1000),
      "100.2",
      "101.4",
      "100.1",
      "101.2",
      "0",
      "0",
      "0",
      "1"
    ];
  } else {
    // T2: retests entry but never reaches the original SL at 98.
    rows[targetIndex] = [
      String(T2 * 1000),
      "100.5",
      "100.8",
      "99.9",
      "100.2",
      "0",
      "0",
      "0",
      "1"
    ];
  }

  return rows;
}

function loadRealPolicyAndScan() {
  jest.resetModules();

  const mockEngine = {
    evaluate: jest.fn(() => ({
      side: null,
      mode: "pattern",
      adx: 30,
      pass: 0,
      total: 7,
      checks: []
    })),
    dropForming: jest.fn(bars => bars),
    filterCorrelated: jest.fn(rows => rows),
    getCorrelationGroups: jest.fn(() => []),
    getAssetClass: jest.fn(() => "crypto"),
    isInTradingSession: jest.fn(() => true)
  };

  const mockAlerts = {
    resolve: jest.fn((sym, list) =>
      list.find(x => x[0] === sym)
    ),
    check: jest.fn(() => [])
  };

  jest.doMock("../engine.js", () => mockEngine);
  jest.doMock("../alerts.js", () => mockAlerts);
  jest.doMock("../presets.js", () => ({
    getPreset: jest.fn(() => ({}))
  }));
  jest.doMock("../symbols.js", () => ({
    U: SYMBOLS
  }));

  // Deliberately do NOT mock trade-policy.js.
  realTradePolicy = require("../trade-policy.js");
  resolveSpy = jest.spyOn(realTradePolicy, "resolveTrade");

  scan = require("../scan.js");

  return { engine: mockEngine, alerts: mockAlerts };
}

function installFetchMock() {
  activeM5FetchCount = 0;
  secondActiveM5Rows = null;

  global.fetch = jest.fn(async url => {
    const value = String(url);
    const instMatch = value.match(/[?&]instId=([^&]+)/);
    const barMatch = value.match(/[?&]bar=([^&]+)/);

    const instrument = instMatch
      ? decodeURIComponent(instMatch[1])
      : "";
    const interval = barMatch
      ? decodeURIComponent(barMatch[1])
      : "";

    let rows;

    if (instrument === "ACTIVE-USDT" && interval === "5m") {
      activeM5FetchCount += 1;

      rows = makeActiveM5Rows(
        activeM5FetchCount === 1 ? 1 : 2
      );

      if (activeM5FetchCount === 2) {
        secondActiveM5Rows = rows;
      }
    } else {
      const step =
        interval === "15m" ? 900 :
        interval === "1H" ? 3600 :
        300;

      const end = Math.floor(FIXED_NOW / step) * step;
      rows = makeRows(end, step);
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({
        code: "0",
        data: rows
      })
    };
  });
}

function seedActiveTrade() {
  scan.setState({
    sent: {},
    alerts: {},
    rangePending: {},
    active: {
      ACTIVE: {
        side: "LONG",
        entry: 100,
        sl: 98,
        currentSl: 98,
        currentR: 0,
        peakFav: 0,
        mode: "pattern",
        time: FIXED_NOW - 600,
        bt: FIXED_NOW - 600,
        lastProcessedBarTime: T1 - 300,
        policyVersion: 3,
        policyOpts: {
          oneR: 1,
          beAtR: 1
        }
      }
    }
  });
}

beforeEach(() => {
  originalCwd = process.cwd();
  originalFetch = global.fetch;

  tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bs-be-persistence-")
  );
  process.chdir(tempDir);

  fs.writeFileSync(
    "history.json",
    JSON.stringify({ history: [] })
  );
  fs.writeFileSync(
    "alerts.json",
    JSON.stringify({
      tz: "Asia/Tehran",
      alerts: []
    })
  );
  fs.writeFileSync(
    "demo_ledger.json",
    JSON.stringify({ trades: [] })
  );

  jest.spyOn(Date, "now").mockReturnValue(
    FIXED_NOW * 1000
  );
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});

  installFetchMock();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();

  global.fetch = originalFetch;

  if (originalCwd) {
    process.chdir(originalCwd);
  }

  if (tempDir) {
    fs.rmSync(tempDir, {
      recursive: true,
      force: true
    });
  }
});

describe("BE state persistence across scanner cycles", () => {
  test("A: a BE stop survives when its activating candle leaves the next data window", async () => {
    loadRealPolicyAndScan();
    seedActiveTrade();

    // Cycle 1: T1 activates BE but does not touch entry.
    await scan.once(FIXED_NOW);

    const afterFirstCycle = scan.getState();

    expect(afterFirstCycle.active.ACTIVE).toBeDefined();
    expect(afterFirstCycle.active.ACTIVE.currentSl).toBe(100);

    expect(resolveSpy).toHaveBeenCalled();

    // Cycle 2: force a new M5 cache slot and omit T1.
    await scan.once(FIXED_NOW + 300);

    expect(activeM5FetchCount).toBeGreaterThanOrEqual(2);
    expect(secondActiveM5Rows).not.toBeNull();

    expect(
      secondActiveM5Rows.some(
        row => Number(row[0]) === T1 * 1000
      )
    ).toBe(false);

    // Process the new, closed T2 candle through the real active-management
    // path. The scanner's entry-data minimum is intentionally not bypassed.
    const t2Bars = [{
      time: T2,
      open: 100.5,
      high: 100.8,
      low: 99.9,
      close: 100.2
    }];
    const cycle2History = [];
    scan.__testHooks.touchActivesForTest(
      FIXED_NOW + 300,
      { ACTIVE: t2Bars },
      cycle2History
    );

    // A persisted BE stop must close at entry on T2.
    const afterSecondCycle = scan.getState();
    expect(afterSecondCycle.active.ACTIVE).toBeUndefined();
    expect(cycle2History).toHaveLength(1);
    expect(cycle2History[0].why).toBe("BE");
    expect(cycle2History[0].exit).toBe(100);
    expect(cycle2History[0].R).toBe(0);
    expect(cycle2History[0].closeTime).toBe(T2);

    expect(afterSecondCycle.active.ACTIVE).toBeUndefined();

    // Scanner writes must remain inside the isolated temporary directory.
    expect(process.cwd()).toBe(tempDir);
    expect(fs.existsSync(path.join(tempDir, "data.json"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "history.json"))).toBe(true);
  });

  test("Trend: original oneR is used when SL closes the trade", async () => {
    loadRealPolicyAndScan();
    seedActiveTrade();

    const baseFetch = global.fetch;
    global.fetch = jest.fn(async url => {
      const response = await baseFetch(url);
      const value = String(url);

      if (
        value.includes("ACTIVE-USDT") &&
        /[?&]bar=5m(?:&|$)/.test(value)
      ) {
        return {
          ...response,
          json: async () => {
            const payload = await response.json();
            const candle = payload.data.find(
              row => Number(row[0]) === T1 * 1000
            );

            if (!candle) {
              throw new Error("SL test candle not found");
            }

            candle[2] = "100.8";
            candle[3] = "97.9";
            candle[4] = "98.0";
            return payload;
          }
        };
      }

      return response;
    });

    await scan.once(FIXED_NOW);

    const state = scan.getState();
    expect(state.active.ACTIVE).toBeUndefined();

    const historyFile = JSON.parse(
      fs.readFileSync("history.json", "utf8")
    );
    const closedTrade = historyFile.history.find(
      item => item.id === "ACTIVE" && item.side === "LONG"
    );

    expect(closedTrade).toBeDefined();
    expect(closedTrade.why).toBe("SL");
    expect(closedTrade.exit).toBe(98);
    expect(closedTrade.finalSl).toBe(98);
    expect(closedTrade.closeTime).toBe(T1);
    expect(closedTrade.R).toBe(-2);
    expect(closedTrade.grossR).toBe(-2);
    expect(closedTrade.netR).toBeCloseTo(-2.2, 8);
  });

});
