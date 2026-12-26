
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const INIT_ID = "restart-test-init-001";
const NOW_MS = 1800000000000;
const NOW_SEC = NOW_MS / 1000;

let originalCwd;
let tempDir;
let scan;

const initialState = () => ({
  sent: {},
  alerts: {},
  rangePending: {},
  active: {
    TEST: {
      side: "LONG",
      entry: 100,
      sl: 98,
      currentSl: 98,
      movedToBE: false,
      currentR: 0,
      peakFav: 0,
      mode: "pattern",
      time: NOW_SEC - 600,
      bt: NOW_SEC - 600,
      policyVersion: 3,
      policyOpts: { oneR: 1, beAtR: 1 }
    }
  }
});

function loadScan() {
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

beforeEach(() => {
  originalCwd = process.cwd();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-restart-"));
  process.chdir(tempDir);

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
    state: initialState()
  };

  fs.writeFileSync("state_initialized.json", JSON.stringify(marker));
  fs.writeFileSync("data.json", JSON.stringify(envelope));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();

  if (originalCwd) process.chdir(originalCwd);

  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("BE stop survives persistence, child-process restart, and module reload", () => {
  scan = loadScan();

  expect(scan.__testPersistence).toBeDefined();

  // Load the initial production-format state.
  scan.__testPersistence.loadProductionState();

  // Simulate the first cycle moving the stop to break-even.
  scan.setState({
    sent: {},
    alerts: {},
    rangePending: {},
    active: {
      TEST: {
        ...initialState().active.TEST,
        currentSl: 100,
        movedToBE: true,
        currentR: 1
      }
    }
  });

  // Use the real production persistence function.
  scan.__testPersistence.persistData([]);

  const saved = JSON.parse(fs.readFileSync("data.json", "utf8"));
  expect(saved.state.active.TEST.currentSl).toBe(100);
  expect(saved.state.active.TEST.movedToBE).toBe(true);
  expect(fs.existsSync("data.json.last-known-good.bak")).toBe(true);

  // Verify persistence from a genuinely separate Node.js process.
  const childScript = `
    const scan = require(process.env.SCAN_MODULE);
    if (!scan.__testPersistence) throw new Error("Jest persistence hook unavailable");
    scan.__testPersistence.loadProductionState();
    const a = scan.getState().active.TEST;
    console.log("__CHILD_STATE__" + JSON.stringify({
      currentSl: a.currentSl,
      movedToBE: a.movedToBE,
      oneR: a.policyOpts.oneR,
      sl: a.sl
    }));
  `;
  const child = spawnSync(process.execPath, ["-e", childScript], {
    cwd: tempDir,
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      NODE_ENV: "test",
      JEST_WORKER_ID: "restart-child",
      SCAN_MODULE: path.resolve(originalCwd, "scan.js")
    }
  });

  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  const childLine = (child.stdout || "").split("\n")
    .find(line => line.startsWith("__CHILD_STATE__"));
  expect(childLine).toBeDefined();

  const childState = JSON.parse(childLine.slice("__CHILD_STATE__".length));
  expect(childState.currentSl).toBe(100);
  expect(childState.movedToBE).toBe(true);
  expect(childState.oneR).toBe(1);
  expect(childState.sl).toBe(98);

  // Simulate restart: discard the module instance and load it again.
  jest.resetModules();
  scan = loadScan();

  scan.__testPersistence.loadProductionState();

  const restored = scan.getState().active.TEST;

  expect(restored).toBeDefined();
  expect(restored.currentSl).toBe(100);
  expect(restored.movedToBE).toBe(true);
  expect(restored.policyOpts.oneR).toBe(1);
  expect(restored.sl).toBe(98);
});
