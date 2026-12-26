
const fs = require("fs");
const os = require("os");
const path = require("path");

const NOW_MS = 1800000000000;
const NOW_SEC = NOW_MS / 1000;
const TRADE_KEY = "HISTORY-FAIL-TEST-001";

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

beforeEach(() => {
  originalCwd = process.cwd();
  originalFetch = global.fetch;
  originalModes = process.env.MODES;

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-history-fatal-"));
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

  resolveTradeMock = jest.fn(() => ({
    status: "closed",
    result: "CLOSED",
    exit: 101,
    why: "HISTORY_WRITE_FAILURE_TEST",
    R: 1,
    closeTime: NOW_SEC,
    finalSl: 98,
    tp1Hit: false
  }));

  scan = loadScan();

  fs.writeFileSync("history.json", JSON.stringify({ history: [] }));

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
        lastProcessedBarTime: NOW_SEC - 600,
        tradeKey: TRADE_KEY,
        policyOpts: { oneR: 1 }
      }
    }
  });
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

test("History write failure is fatal, preserves prior History, and prevents another scanner cycle", async () => {
  const originalRename = fs.renameSync.bind(fs);

  const renameSpy = jest.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (path.resolve(String(to)) === path.resolve("history.json")) {
      throw new Error("SIMULATED_HISTORY_RENAME_FAILURE");
    }
    return originalRename(from, to);
  });

  let caught;
  try {
    await scan.once(NOW_SEC);
  } catch (e) {
    caught = e;
  }

  expect(resolveTradeMock).toHaveBeenCalledTimes(1);
  expect(renameSpy).toHaveBeenCalled();
  expect(caught).toBeDefined();
  expect(caught.persistenceFatal).toBe(true);
  expect(caught.message).toContain("history.json persistence failed");
  expect(caught.message).toContain("SIMULATED_HISTORY_RENAME_FAILURE");

  const savedHistory = JSON.parse(fs.readFileSync("history.json", "utf8"));
  expect(savedHistory.history).toEqual([]);

  const savedLedger = JSON.parse(fs.readFileSync("demo_ledger.json", "utf8"));
  expect(savedLedger.trades).toHaveLength(1);
  expect(savedLedger.trades[0].tradeKey).toBe(TRADE_KEY);

  // Verify the production CLI loop returns on persistenceFatal rather than continuing.
  const scanSource = fs.readFileSync(require.resolve("../scan.js"), "utf8");
  expect(scanSource).toMatch(
    /if\s*\(\s*e\s*&&\s*e\.persistenceFatal\s*\)\s*\{[\s\S]*?return\s*;/
  );
});
