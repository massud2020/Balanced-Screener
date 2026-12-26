const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const NOW_MS = 1800000000000;
const NOW_SEC = NOW_MS / 1000;

function activeRangeTrade() {
  return {
    side: "LONG",
    entry: 100,
    mode: "range",
    time: NOW_SEC - 1800,
    sl: 98,
    structuralSl: 98,
    tp: null,
    d: 2,
    bt: NOW_SEC - 1800,
    signalBt: NOW_SEC - 1800,
    tradeKey: "range-active-restart-001",
    histKey: null,
    historyMeta: {},
    policyVersion: 3,
    atr: 2,
    signalClose: 100,
    policyOpts: {
      oneR: 2,
      rangeBbPeriod: 20,
      beAtR: 1
    },
    currentSl: 100,
    movedToBE: true,
    currentR: 1,
    tp1Hit: false
  };
}

function makeBars(touchStop) {
  const bars = [];

  for (let i = 0; i < 20; i++) {
    bars.push({
      time: NOW_SEC - 1200 + i * 60,
      open: 102,
      high: 102.2,
      low: 101.8,
      close: 102
    });
  }

  bars.push({
    time: NOW_SEC,
    open: 101.5,
    high: 102.5,
    low: touchStop ? 97.5 : 101.2,
    close: 102.2
  });

  return bars;
}

function runAfterRestart(active, bars) {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bs-range-active-restart-")
  );

  try {
    const marker = {
      markerVersion: 1,
      stateSchemaVersion: 1,
      initializedAt: "2026-12-11T00:00:00.000Z",
      initializationId: "range-active-restart-test"
    };

    const envelope = {
      stateSchemaVersion: 1,
      initializationId: "range-active-restart-test",
      time: NOW_MS,
      rows: [],
      state: {
        sent: {},
        alerts: {},
        active: { TEST: active },
        rangePending: {}
      }
    };

    fs.writeFileSync(
      path.join(tempDir, "state_initialized.json"),
      JSON.stringify(marker)
    );
    fs.writeFileSync(
      path.join(tempDir, "data.json"),
      JSON.stringify(envelope)
    );

    const childScript = `
      const scan = require(process.env.SCAN_MODULE);
      scan.__testPersistence.loadProductionState();

      const active = scan.getState().active.TEST;
      if (!active) throw new Error("Active Range trade was not restored");

      const policy = require(process.env.POLICY_MODULE);
      const bars = JSON.parse(process.env.BARS_JSON);

      const result = policy.resolveTrade({
        side: active.side,
        entry: active.entry,
        sl: active.sl,
        mode: active.mode,
        bars,
        startTime: active.bt || active.time,
        maxHoldSec: 18 * 3600,
        opts: {
          ...(active.policyOpts || {}),
          currentSl:
            active.currentSl != null &&
            Number.isFinite(Number(active.currentSl))
              ? Number(active.currentSl)
              : active.sl,
          movedToBE:
            active.movedToBE === true ||
            Number(active.currentSl) === Number(active.entry),
          rangeTarget: active.mode === "range" ? active.tp : undefined
        },
        now: ${NOW_SEC}
      });

      console.log("__ACTIVE_RANGE_RESULT__" +
        JSON.stringify({ active, result }));
    `;

    const child = spawnSync(process.execPath, ["-e", childScript], {
      cwd: tempDir,
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        NODE_ENV: "test",
        JEST_WORKER_ID: "range-active-restart-child",
        SCAN_MODULE: path.resolve(__dirname, "../scan.js"),
        POLICY_MODULE: path.resolve(__dirname, "../trade-policy.js"),
        BARS_JSON: JSON.stringify(bars)
      }
    });

    if (child.error) throw child.error;
    if (child.status !== 0) {
      throw new Error(
        "Restart child failed:\n" +
        (child.stdout || "") + "\n" + (child.stderr || "")
      );
    }

    const line = (child.stdout || "").split("\n").find(
      x => x.startsWith("__ACTIVE_RANGE_RESULT__")
    );

    if (!line) {
      throw new Error("Restart child returned no active Range result");
    }

    return JSON.parse(
      line.slice("__ACTIVE_RANGE_RESULT__".length)
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test("legacy active Range without a frozen target remains open after restart", () => {
  const restored = runAfterRestart(
    activeRangeTrade(),
    makeBars(false)
  );

  expect(restored.active.mode).toBe("range");
  expect(restored.active.entry).toBe(100);
  expect(restored.active.sl).toBe(98);
  expect(restored.active.structuralSl).toBe(98);
  expect(restored.active.tp).toBeNull();

  expect(restored.result.status).toBe("open");
  expect(restored.result.currentSl).toBe(98);

  // Legacy persisted BE state must not replace the Range structural SL.
  expect(restored.active.movedToBE).toBe(true);
});

test("Range structural SL has priority over BB Middle after restart", () => {
  const restored = runAfterRestart(
    activeRangeTrade(),
    makeBars(true)
  );

  expect(restored.active.structuralSl).toBe(98);
  expect(restored.result.status).toBe("closed");
  expect(restored.result.why).toBe("SL");
  expect(restored.result.exit).toBe(98);
  expect(restored.result.finalSl).toBe(98);
});
