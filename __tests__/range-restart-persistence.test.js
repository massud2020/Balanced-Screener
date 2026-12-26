const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const INIT_ID = "range-restart-test-001";
const NOW_MS = 1800000000000;
const NOW_SEC = NOW_MS / 1000;

let originalCwd;
let tempDir;
let scan;

const breakout = {
  phase: "breakout",
  pending: {
    side: "LONG",
    breakoutTime: NOW_SEC - 600,
    breakoutLow: 98,
    breakoutHigh: 101,
    breakoutAtr: 2
  }
};

const ready = {
  phase: "ready",
  side: "LONG",
  sl: 98,
  structuralSl: 98,
  tp: 102,
  oneR: 2,
  atr: 2,
  rsi: 25,
  d: 2,
  src: "test",
  signalEntry: 100,
  confirmationTime: NOW_SEC - 400,
  entryStartTime: NOW_SEC - 100,
  expiresAt: NOW_SEC + 200,
  checks: []
};

function initialState(rangePending = {}) {
  return {
    sent: {},
    alerts: {},
    active: {},
    rangePending
  };
}

function writeProductionFiles(state) {
  const marker = {
    markerVersion: 1,
    stateSchemaVersion: 1,
    initializedAt: "2026-12-11T00:00:00.000Z",
    initializationId: INIT_ID
  };

  const envelope = {
    stateSchemaVersion: 1,
    initializationId: INIT_ID,
    time: NOW_MS,
    rows: [],
    state
  };

  fs.writeFileSync("state_initialized.json", JSON.stringify(marker));
  fs.writeFileSync("data.json", JSON.stringify(envelope));
}

function loadScanForPersistence() {
  jest.doMock("../engine.js", () => ({
    evaluate: jest.fn(),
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
  return require("../scan.js");
}

function verifySeparateProcess(expected) {
  const childScript = `
    const scan = require(process.env.SCAN_MODULE);
    scan.__testPersistence.loadProductionState();
    console.log("__RANGE_STATE__" +
      JSON.stringify(scan.getState().rangePending));
  `;

  const child = spawnSync(process.execPath, ["-e", childScript], {
    cwd: tempDir,
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      NODE_ENV: "test",
      JEST_WORKER_ID: "range-restart-child",
      SCAN_MODULE: path.resolve(originalCwd, "scan.js")
    }
  });

  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  const line = (child.stdout || "").split("\n")
    .find(x => x.startsWith("__RANGE_STATE__"));
  expect(line).toBeDefined();
  expect(JSON.parse(line.slice("__RANGE_STATE__".length))).toEqual(expected);
}

beforeEach(() => {
  originalCwd = process.cwd();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-range-restart-"));
  process.chdir(tempDir);
  writeProductionFiles(initialState());
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();
  if (originalCwd) process.chdir(originalCwd);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test.each([
  ["breakout", breakout],
  ["ready", ready]
])("%s Pending survives persistence and a separate process restart", (name, record) => {
  scan = loadScanForPersistence();
  scan.__testPersistence.loadProductionState();

  scan.setState(initialState({ TEST: record }));
  scan.__testPersistence.persistData([]);

  const saved = JSON.parse(fs.readFileSync("data.json", "utf8"));
  expect(saved.state.rangePending.TEST).toEqual(record);
  expect(fs.existsSync("data.json.last-known-good.bak")).toBe(true);

  verifySeparateProcess({ TEST: record });

  jest.resetModules();
  scan = loadScanForPersistence();
  scan.__testPersistence.loadProductionState();

  expect(scan.getState().rangePending.TEST).toEqual(record);
});

test("expired Ready is removed by the real scanner cycle after restart", async () => {
  writeProductionFiles(initialState({
    TEST: { ...ready, confirmationTime: NOW_SEC - 700, entryStartTime: NOW_SEC - 400, expiresAt: NOW_SEC - 100 }
  }));

  jest.spyOn(Date, "now").mockReturnValue(NOW_MS);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});

  const bars = Array.from({ length: 300 }, (_, i) => [
    String((NOW_SEC - 300 * (300 - i)) * 1000),
    "100", "101", "99", "100", "0", "0", "0", "1"
  ]);

  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ code: "0", data: bars })
  }));

  jest.doMock("../engine.js", () => ({
    evaluate: jest.fn(() => ({
      side: null,
      mode: "pattern",
      adx: 30,
      pass: 0,
      total: 7,
      checks: []
    })),
    dropForming: jest.fn(x => x),
    filterCorrelated: jest.fn(x => x),
    getCorrelationGroups: jest.fn(() => []),
    getAssetClass: jest.fn(() => "crypto")
  }));
  jest.doMock("../trade-policy.js", () => ({
    resolveTrade: jest.fn()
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

  scan = require("../scan.js");
  scan.__testPersistence.loadProductionState();

  expect(scan.getState().rangePending.TEST).toBeDefined();

  await scan.once(NOW_SEC);

  expect(scan.getState().rangePending.TEST).toBeUndefined();
  expect(scan.getState().active).toEqual({});
  expect(scan.getState().sent).toEqual({});

  const saved = JSON.parse(fs.readFileSync("data.json", "utf8"));
  expect(saved.state.rangePending.TEST).toBeUndefined();
  expect(saved.state.active).toEqual({});
  expect(saved.state.sent).toEqual({});
});

// PV-01: invalid entryStartTime must fail closed.
test("PV-01 rejects Ready with an invalid entryStartTime", () => {
  const invalidReady = {
    ...ready,
    entryStartTime: ready.confirmationTime + 301
  };

  writeProductionFiles(initialState({ TEST: invalidReady }));
  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/entryStartTime/);
});

// PV-02: invalid expiresAt must fail closed.
test("PV-02 rejects Ready with an invalid expiresAt", () => {
  const invalidReady = {
    ...ready,
    expiresAt: ready.confirmationTime + 601
  };

  writeProductionFiles(initialState({ TEST: invalidReady }));
  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/expiresAt/);
});

// PV-03: unknown Pending phase must fail closed.
test("PV-03 rejects an unsupported rangePending phase", () => {
  writeProductionFiles(initialState({
    TEST: { phase: "unknown" }
  }));
  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/unsupported rangePending phase/);
});

// PV-04: unsupported marker version must fail closed.
test("PV-04 rejects an unsupported markerVersion", () => {
  writeProductionFiles(initialState());

  const marker = JSON.parse(
    fs.readFileSync("state_initialized.json", "utf8")
  );
  marker.markerVersion = 2;
  fs.writeFileSync("state_initialized.json", JSON.stringify(marker));

  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/markerVersion/);
});

// PV-05: Marker/Data initialization mismatch must fail closed.
test("PV-05 rejects mismatched Marker and Data initialization IDs", () => {
  writeProductionFiles(initialState());

  const data = JSON.parse(fs.readFileSync("data.json", "utf8"));
  data.initializationId = "different-initialization";
  fs.writeFileSync("data.json", JSON.stringify(data));

  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/initializationId mismatch/);
});

// PV-06: unsupported Data schema version must fail closed.
test("PV-06 rejects an unsupported Data state schema version", () => {
  writeProductionFiles(initialState());

  const data = JSON.parse(fs.readFileSync("data.json", "utf8"));
  data.stateSchemaVersion = 999;
  fs.writeFileSync("data.json", JSON.stringify(data));

  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/stateSchemaVersion/);
});

// PV-07: malformed check outcome must fail closed.
test("PV-07 rejects Ready with an invalid check outcome", () => {
  const invalidReady = {
    ...ready,
    checks: [{ l: "ADX", o: 2 }]
  };

  writeProductionFiles(initialState({ TEST: invalidReady }));
  scan = loadScanForPersistence();

  expect(() => scan.__testPersistence.loadProductionState())
    .toThrow(/check outcome/);
});

// PV-08: failed atomic replacement must preserve the old Data file.
test("PV-08 marks persistence failure and preserves existing Data and backup", () => {
  scan = loadScanForPersistence();
  scan.__testPersistence.loadProductionState();

  const originalData = fs.readFileSync("data.json", "utf8");
  const originalRename = fs.renameSync;

  const renameSpy = jest.spyOn(fs, "renameSync")
    .mockImplementation((source, destination) => {
      if (path.resolve(destination) === path.resolve("data.json")) {
        throw new Error("simulated atomic replacement failure");
      }
      return originalRename.call(fs, source, destination);
    });

  try {
    let caught;

    try {
      scan.__testPersistence.persistData([]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    expect(caught.persistenceFatal).toBe(true);
    expect(caught.message).toMatch(/simulated atomic replacement failure/);

    expect(fs.readFileSync("data.json", "utf8")).toBe(originalData);
    expect(fs.existsSync("data.json.last-known-good.bak")).toBe(true);
  } finally {
    renameSpy.mockRestore();
  }
});
