const fs = require("fs");
const os = require("os");
const path = require("path");

const NOW_MS = 1800000000000;
const NOW_SEC = NOW_MS / 1000;

let oldCwd, oldFetch, oldModes, oldToken;
let tempDir, scan, evaluateMock;

function loadScan() {
  jest.doMock("../engine.js", () => ({
    evaluate: evaluateMock,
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
    resolveTrade: jest.fn()
  }));

  return require("../scan.js");
}

async function runWithHistory(history) {
  fs.writeFileSync("history.json", JSON.stringify({ history }));

  scan.setState({
    sent: {},
    alerts: {},
    active: {},
    rangePending: {}
  });

  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  await scan.once(NOW_SEC);

  const saved = JSON.parse(fs.readFileSync("data.json", "utf8"));
  const row = saved.rows.find(x => x.id === "TEST");

  return { row, warn };
}

beforeEach(() => {
  oldCwd = process.cwd();
  oldFetch = global.fetch;
  oldModes = process.env.MODES;
  oldToken = process.env.TELEGRAM_TOKEN;

  delete process.env.TELEGRAM_TOKEN;
  process.env.MODES = "pattern";

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-netr-daily-"));
  process.chdir(tempDir);

  jest.useFakeTimers();
  jest.setSystemTime(new Date(NOW_MS));

  const candles = Array.from({ length: 300 }, (_, i) => [
    String((NOW_SEC - (299 - i) * 300) * 1000),
    "100", "101", "99", "100", "0", "0", "0", "1"
  ]);

  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ code: "0", data: candles })
  }));

  evaluateMock = jest.fn(() => ({
    side: "LONG",
    entry: 100,
    sl: 98,
    oneR: 2,
    atr: 2,
    adx: 25,
    rsi: 50,
    pass: 7,
    total: 7,
    checks: []
  }));

  scan = loadScan();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();
  jest.useRealTimers();

  global.fetch = oldFetch;
  if (oldModes === undefined) delete process.env.MODES;
  else process.env.MODES = oldModes;

  if (oldToken === undefined) delete process.env.TELEGRAM_TOKEN;
  else process.env.TELEGRAM_TOKEN = oldToken;

  if (oldCwd) process.chdir(oldCwd);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test("Net R exactly -3.00 blocks a new entry", async () => {
  const result = await runWithHistory([{
    id: "OLD1",
    side: "LONG",
    time: NOW_SEC - 600,
    closeTime: NOW_SEC - 300,
    netR: -3
  }]);

  expect(result.row).toBeDefined();
  expect(result.row.side).toBeNull();
  expect(result.row.fail).toContain("توقف روزانه NetR=-3.00");
});

test("Net R -2.99 does not trigger the daily circuit", async () => {
  const result = await runWithHistory([{
    id: "OLD1",
    side: "LONG",
    time: NOW_SEC - 600,
    closeTime: NOW_SEC - 300,
    netR: -2.99
  }]);

  expect(result.row).toBeDefined();
  expect(result.row.side).toBe("LONG");
});

test("missing Net R warns and is excluded from daily sum", async () => {
  const result = await runWithHistory([{
    id: "OLD1",
    side: "LONG",
    time: NOW_SEC - 600,
    closeTime: NOW_SEC - 300,
    netR: null
  }]);

  expect(result.warn).toHaveBeenCalledWith(
    "[Balanced Screener] هشدار داده ناقص Net R:",
    1
  );
  expect(result.row).toBeDefined();
  expect(result.row.side).toBe("LONG");
});
