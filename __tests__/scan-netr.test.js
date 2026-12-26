const fs = require("fs");
const os = require("os");
const path = require("path");

const NOW_MS = 1800000000000;
const NOW_SEC = NOW_MS / 1000;
const TRADE_KEY = "TEST-LONG-NETR-001";

let originalCwd;
let originalFetch;
let originalModes;
let tempDir;
let scan;
let resolveTradeMock;

function loadScan() {
  jest.doMock("../engine.js", () => ({
    evaluate: jest.fn(() => ({
      side: null, adx: 25, pass: 0, total: 7, checks: []
    })),
    dropForming: jest.fn(x => x),
    filterCorrelated: jest.fn(x => x),
    getCorrelationGroups: jest.fn(() => []),
    getAssetClass: jest.fn(() => "crypto"),
    isInTradingSession: jest.fn(() => true)
  }));

  jest.doMock("../alerts.js", () => ({
    resolve: jest.fn(),
    check: jest.fn(() => [])
  }));

  jest.doMock("../presets.js", () => ({
    getPreset: jest.fn(() => ({}))
  }));

  jest.doMock("../symbols.js", () => ({
    U: [["TEST", "TEST-USDT", null, 2, 0]]
  }));

  jest.doMock("../trade-policy.js", () => ({
    resolveTrade: resolveTradeMock
  }));

  return require("../scan.js");
}

async function runClosedTrade(grossR, priorNetR) {
  const history = priorNetR === undefined ? [] : [{
    id: "TEST",
    side: "LONG",
    time: NOW_SEC - 600,
    closeTime: NOW_SEC,
    tradeKey: TRADE_KEY,
    k: TRADE_KEY,
    netR: priorNetR
  }];

  fs.writeFileSync(
    "history.json",
    JSON.stringify({ history })
  );

  scan.setState({
    sent: {},
    alerts: {},
    rangePending: {},
    active: {
      TEST: {
        side: "LONG",
        entry: 100,
        sl: 98,
        currentSl: 98,
        mode: "pattern",
        time: NOW_SEC - 600,
        bt: NOW_SEC - 600,
        lastProcessedBarTime: NOW_SEC - 300,
        tradeKey: TRADE_KEY,
        policyOpts: { oneR: 1 }
      }
    }
  });

  resolveTradeMock.mockReturnValue({
    status: "closed",
    result: "CLOSED",
    exit: 101,
    why: "NETR_TEST",
    R: grossR,
    closeTime: NOW_SEC,
    finalSl: 98,
    tp1Hit: false
  });

  await scan.once(NOW_SEC);

  const savedHistory = JSON.parse(
    fs.readFileSync("history.json", "utf8")
  );

  const savedLedger = JSON.parse(
    fs.readFileSync("demo_ledger.json", "utf8")
  );

  return {
    record: savedHistory.history.find(x => x.tradeKey === TRADE_KEY),
    ledger: savedLedger.trades.find(x => x.tradeKey === TRADE_KEY)
  };
}

beforeEach(() => {
  originalCwd = process.cwd();
  originalFetch = global.fetch;
  originalModes = process.env.MODES;

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-netr-"));
  process.chdir(tempDir);

  jest.useFakeTimers();
  jest.setSystemTime(new Date(NOW_MS));

  process.env.MODES = "pattern";

  const candles = Array.from({ length: 300 }, (_, i) => [
    String((NOW_SEC - (299 - i) * 300) * 1000),
    "100", "101", "99", "100", "0", "0", "0", "1"
  ]);

  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ code: "0", data: candles })
  }));

  resolveTradeMock = jest.fn();

  scan = loadScan();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();
  jest.useRealTimers();

  global.fetch = originalFetch;

  if (originalModes === undefined) delete process.env.MODES;
  else process.env.MODES = originalModes;

  if (originalCwd) process.chdir(originalCwd);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test("closed trade stores Net R as Gross R minus 0.2 exactly once", async () => {
  const result = await runClosedTrade(1.25);

  expect(result.record).toBeDefined();
  expect(result.record.R).toBe(1.25);
  expect(result.record.grossR).toBe(1.25);
  expect(result.record.netR).toBe(1.05);
  expect(result.record.result).toBe("win");

  expect(result.ledger).toBeDefined();
  expect(result.ledger.netR).toBe(1.05);
});

test("invalid Gross R preserves a previously valid Net R", async () => {
  const result = await runClosedTrade("invalid", 0.37);

  expect(result.record).toBeDefined();
  expect(result.record.grossR).toBeNull();
  expect(result.record.netR).toBe(0.37);

  expect(result.ledger).toBeDefined();
  expect(result.ledger.netR).toBe(0.37);
});

test("positive Gross R that becomes negative Net R is recorded as a loss", async () => {
  const result = await runClosedTrade(0.1);

  expect(result.record.grossR).toBe(0.1);
  expect(result.record.netR).toBe(-0.1);
  expect(result.record.result).toBe("loss");
});

test("zero Net R is recorded as flat", async () => {
  const result = await runClosedTrade(0.2);

  expect(result.record.netR).toBe(0);
  expect(result.record.result).toBe("flat");
});
