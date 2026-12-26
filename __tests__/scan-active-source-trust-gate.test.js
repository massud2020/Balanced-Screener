const fs = require("fs");
const path = require("path");
const vm = require("vm");
const scan = require("../scan.js");
const TradePolicy = require("../trade-policy.js");

const production = fs.readFileSync(
  path.join(__dirname, "..", "scan.js"),
  "utf8"
);

function loadProductionSourceGate() {
  const marker =
    "// Yahoo and unknown sources are not trusted for active stop management.";
  const markerAt = production.indexOf(marker);
  const start = production.lastIndexOf("const source = String(", markerAt);
  const end = production.indexOf("\n    if (!r.a)", markerAt);

  if (markerAt < 0 || start < 0 || end < 0 || end <= start) {
    throw new Error("Production source trust gate not found");
  }

  const gateSource = production.slice(start, end);

  return {
    source: gateSource,
    run(r, DC, barMap) {
      const fn = vm.runInNewContext(
        `(function(r, DC, barMap) {
          ${gateSource}
          return "trusted";
        })`
      );
      return fn(r, DC, barMap);
    }
  };
}

describe("Stage A active source trust gate", () => {
  const now = 1800000000;
  const cursor = now - 900;
  const gate = loadProductionSourceGate();
  const resolveSpy = jest.spyOn(TradePolicy, "resolveTrade");

  const activeTrade = () => ({
    side: "LONG",
    entry: 100,
    sl: 98,
    currentSl: 99,
    movedToBE: false,
    trailingActive: false,
    currentR: 0.5,
    peakPrice: 101,
    peakFav: 1,
    lastProcessedBarTime: cursor,
    mode: "pattern",
    time: cursor - 600,
    bt: cursor - 600
  });

  beforeEach(() => {
    scan.setState({
      active: {},
      sent: {},
      alerts: {},
      rangePending: {}
    });
    resolveSpy.mockReset();
  });

  afterEach(() => {
    scan.setState({
      active: {},
      sent: {},
      alerts: {},
      rangePending: {}
    });
    resolveSpy.mockReset();
  });

  afterAll(() => {
    resolveSpy.mockRestore();
  });

  test.each([
    ["yahoo", "yahoo"],
    ["unknown", ""]
  ])("%s is rejected by the production source gate", (_name, source) => {
    const row = {
      id: "TEST",
      src: source,
      a: [
        { time: cursor, open: 100, high: 101, low: 99, close: 100 }
      ],
      _fullBars: [{ time: cursor }]
    };

    const barMap = {};
    const result = gate.run(row, new Map(), barMap);

    expect(result).toBeUndefined();
    expect(barMap.TEST).toEqual([]);
    expect(row._fullBars).toBeUndefined();
  });

  test.each([
    ["yahoo", "yahoo"],
    ["unknown", ""]
  ])("%s rejected bars preserve active trade and cursor", (_name, source) => {
    const row = {
      id: "TEST",
      src: source,
      a: [
        { time: cursor, open: 100, high: 101, low: 99, close: 100 }
      ],
      _fullBars: [{ time: cursor }]
    };

    const barMap = {};
    gate.run(row, new Map(), barMap);

    const trade = activeTrade();
    const before = JSON.parse(JSON.stringify(trade));

    scan.setState({
      active: { TEST: trade },
      sent: { marker: true }
    });

    scan.__testHooks.touchActivesForTest(now, barMap, []);

    const state = scan.getState();

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(state.active.TEST).toEqual(before);
    expect(state.active.TEST.lastProcessedBarTime).toBe(cursor);
    expect(state.sent).toEqual({ marker: true });
  });
});
