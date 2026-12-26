const fs = require("fs");
const os = require("os");
const path = require("path");

const FIXED_NOW = 1800000000;
const SYMBOLS = [
  ["READY1", "READY1-USDT", null, 2, 0],
  ["READY2", "READY2-USDT", null, 2, 0],
  ["READY3", "READY3-USDT", null, 2, 0],
  ["READY4", "READY4-USDT", null, 2, 0],
  ["ACTIVE", "ACTIVE-USDT", null, 2, 0]
];

let originalCwd;
let tempDir;
let mockTradePolicy;
let mockAlerts;
let mockFetch;

function makeBars() {
  return Array.from({ length: 300 }, (_, i) => [
    String((FIXED_NOW - 300 * (300 - i)) * 1000),
    "100",
    "101",
    "99",
    "100",
    "1",
    "1",
    "1",
    "1"
  ]);
}

function makeReadyState() {
  const state = {};
  for (const [id] of SYMBOLS.slice(0, 4)) {
    state[id] = {
      phase: "ready",
      side: "LONG",
      sl: 98,
      tp: 104,
      oneR: 2,
      atr: 2,
      rsi: 25,
      d: 2,
      src: "test",
      signalEntry: 100,
      confirmationTime: FIXED_NOW - 400,
      entryStartTime: FIXED_NOW - 100,
      expiresAt: FIXED_NOW + 200,
      checks: []
    };
  }
  return state;
}

function loadScan(options = {}) {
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
    getCorrelationGroups: jest.fn(() => []),
    getAssetClass: jest.fn(() => "crypto")
  };

  if (options.filter !== "missing") {
    mockEngine.filterCorrelated =
      options.filter || jest.fn(rows => rows);
  }

  mockTradePolicy = {
    resolveTrade: jest.fn(() => ({
      status: "open",
      currentSl: 99,
      currentR: 0.5,
      peakFav: 0.5
    }))
  };

  mockAlerts = {
    resolve: jest.fn((sym, list) => list.find(x => x[0] === sym)),
    check: jest.fn(() => [])
  };

  jest.doMock("../engine.js", () => mockEngine);
  jest.doMock("../trade-policy.js", () => mockTradePolicy);
  jest.doMock("../alerts.js", () => mockAlerts);
  jest.doMock("../presets.js", () => ({
    getPreset: jest.fn(() => ({}))
  }));
  jest.doMock("../symbols.js", () => ({ U: SYMBOLS }));

  return {
    scan: require("../scan.js"),
    engine: mockEngine,
    tradePolicy: mockTradePolicy,
    alerts: mockAlerts
  };
}

async function runOneScan(scan) {
  await scan.once(FIXED_NOW);
}

beforeEach(() => {
  originalCwd = process.cwd();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-fail-closed-"));
  process.chdir(tempDir);

  fs.writeFileSync("history.json", JSON.stringify({ history: [] }));
  fs.writeFileSync("alerts.json", JSON.stringify({
    tz: "Asia/Tehran",
    alerts: [{ on: true, sym: "READY1", id: "TEST_ALERT" }]
  }));
  fs.writeFileSync("demo_ledger.json", JSON.stringify({ trades: [] }));

  jest.spyOn(Date, "now").mockReturnValue(FIXED_NOW * 1000);

  mockFetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ code: "0", data: makeBars() })
  }));
  global.fetch = mockFetch;

  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedState(scan) {
  scan.setState({
    sent: {},
    alerts: {},
    active: {
      ACTIVE: {
        side: "LONG",
        entry: 100,
        sl: 98,
        mode: "pattern",
        time: FIXED_NOW - 100,
        bt: FIXED_NOW - 300,
        lastProcessedBarTime: FIXED_NOW - 600,
        policyVersion: 3
      }
    },
    rangePending: makeReadyState()
  });
}

function expectFailClosedEffects(scan, alerts, tradePolicy) {
  const state = scan.getState();

  // No new trade may be created.
  expect(Object.keys(state.active)).toEqual(["ACTIVE"]);
  expect(state.sent).toEqual({});

  // Existing position management must still run.
  expect(tradePolicy.resolveTrade).toHaveBeenCalled();
  expect(state.active.ACTIVE.currentSl).toBe(99);
  expect(state.active.ACTIVE.currentR).toBe(0.5);

  // Alert processing must continue.
  expect(alerts.check).toHaveBeenCalled();

  // No executable entry quote requests are allowed after a filter failure.
  expect(
    mockFetch.mock.calls.some(([url]) =>
      /\/(?:ticker|pricing)(?:\?|$)/i.test(String(url))
    )
  ).toBe(false);

  // All four Ready records must remain intact.
  expect(state.rangePending).toEqual(makeReadyState());

  // Both persistence files must be written with the retained state.
  const data = JSON.parse(fs.readFileSync("data.json", "utf8"));
  const history = JSON.parse(fs.readFileSync("history.json", "utf8"));

  expect(data.state.rangePending).toEqual(makeReadyState());
  expect(data.state.active.ACTIVE).toBeDefined();
  expect(Array.isArray(data.rows)).toBe(true);
  expect(Array.isArray(history.history)).toBe(true);
}

async function verifyNextScanCanRunNormally() {
  const filter = jest.fn(rows => rows);
  const { scan } = loadScan({ filter });

  // State is reloaded from data.json written by the previous scan.
  await runOneScan(scan);

  expect(filter).toHaveBeenCalled();
  expect(filter.mock.calls[0][0].length).toBeGreaterThan(0);
  expect(scan.getState().rangePending).toEqual(makeReadyState());
  expect(Object.keys(scan.getState().active)).toEqual(["ACTIVE"]);
}

describe("Fail-closed behavioral tests", () => {
  test("A: missing filterCorrelated blocks entries but preserves other scan work", async () => {
    const { scan, alerts, tradePolicy } = loadScan({
      filter: "missing"
    });

    seedState(scan);
    await runOneScan(scan);

    expect(console.error).toHaveBeenCalledWith(
      "[FAIL-CLOSED] Portfolio/Circuit Breaker error:",
      expect.any(Error)
    );

    expectFailClosedEffects(scan, alerts, tradePolicy);
    await verifyNextScanCanRunNormally();
  });

  test("B: Daily Circuit Breaker calculation error blocks entries", async () => {
    const { scan, alerts, tradePolicy } = loadScan();

    seedState(scan);

    const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
    scan.__testHooks.setDailyCircuitDayKey(() => {
      throw new Error("Injected Daily Circuit Breaker failure");
    });

    await runOneScan(scan);
    scan.__testHooks.setDailyCircuitDayKey(null);

    expect(console.error).toHaveBeenCalledWith(
      "[FAIL-CLOSED] Portfolio/Circuit Breaker error:",
      expect.any(Error)
    );

    expectFailClosedEffects(scan, alerts, tradePolicy);
    await verifyNextScanCanRunNormally();
  });

  test("C: Portfolio/Correlation filter error blocks entries", async () => {
    const filter = jest.fn(() => {
      throw new Error("Injected Correlation filter failure");
    });

    const { scan, alerts, tradePolicy } = loadScan({ filter });

    seedState(scan);
    await runOneScan(scan);

    expect(filter).toHaveBeenCalled();

    expect(console.error).toHaveBeenCalledWith(
      "[FAIL-CLOSED] Portfolio/Circuit Breaker error:",
      expect.any(Error)
    );

    expectFailClosedEffects(scan, alerts, tradePolicy);
    await verifyNextScanCanRunNormally();
  });

  test("Portfolio position policy allows up to five total and three per direction", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "scan.js"), "utf8");
    expect(source).toMatch(/const MAX_SAME_DIR = 3;/);
    expect(source).toMatch(/const MAX_OPEN_TOTAL = 5;/);
    expect(source).toMatch(/openTotal \+ addTotal >= MAX_OPEN_TOTAL/);
    expect(source).toMatch(/const MAX_NEW_PER_SCAN = 3;/);
  });
});
