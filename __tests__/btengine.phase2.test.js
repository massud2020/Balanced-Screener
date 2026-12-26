const Backtest = require("../btengine.js");

describe("backtest phase 2 exit alignment (New Logic)", () => {
  test("Trend does not exit with trailing stop", () => {
    const bars = [
      { time: 1000, high: 102.1, low: 100.2, close: 101.4 },
      { time: 1300, high: 104.1, low: 101.1, close: 103.8 },
      { time: 1600, high: 103.5, low: 100.5, close: 100.8 }
    ];
    const r = Backtest.simulateTrade("LONG", 100, 99, 102, 104, bars, 0, "pattern", 1000, {});
    expect(r).toBeNull();
  });

  test("Range does not use a fixed 2R take-profit", () => {
    const bars = [{ time: 1000, open: 100, high: 102.1, low: 100.2, close: 101.4 }];
    const r = Backtest.simulateTrade("LONG", 100, 99, 102, 102, bars, 0, "range", 1000, { oneR: 1 });
    // One candle cannot provide the 20 closed bars required for Bollinger Middle.
    // Crossing the former 2R target must not close the Range trade.
    expect(r).toBeNull();
  });

  test("Flat trades are not classified as losses", () => {
    const stats = Backtest.calculateStats([
      { R: 1, closeTime: 1 }, { R: -1, closeTime: 2 }, { R: 0, closeTime: 3 }
    ]);
    expect(stats.flats).toBe(1);
    expect(stats.losses).toBe(1);
  });
});

describe("Explicit backtest risk validation", () => {
  test("accepts a valid explicit 2R stop", () => {
    expect(Backtest.getBacktestRisk(
      { side: "LONG", entry: 100, sl: 99, oneR: 0.5 },
      { rAtrMult: 0.5 }
    )).toEqual({ riskDist: 1, oneR: 0.5 });
  });

  test("rejects an explicit scenario with missing or invalid oneR", () => {
    expect(Backtest.getBacktestRisk(
      { side: "LONG", entry: 100, sl: 99, oneR: 0 },
      { rAtrMult: 0.5 }
    )).toBeNull();

    expect(Backtest.getBacktestRisk(
      { side: "LONG", entry: 100, sl: 99, oneR: NaN },
      { rAtrMult: 0.5 }
    )).toBeNull();
  });

  test("rejects an explicit scenario when stop distance is not 2R", () => {
    expect(Backtest.getBacktestRisk(
      { side: "LONG", entry: 100, sl: 98.5, oneR: 0.5 },
      { rAtrMult: 0.5 }
    )).toBeNull();
  });

  test("preserves legacy fallback without an explicit R scenario", () => {
    expect(Backtest.getBacktestRisk(
      { side: "LONG", entry: 100, sl: 99 },
      {}
    )).toEqual({ riskDist: 1, oneR: 1 });
  });
});


describe("Backtest side and stop direction validation", () => {
  test.each([
    ["LONG", 99],
    ["SHORT", 101]
  ])("%s accepts a correctly directed stop", (side, sl) => {
    expect(Backtest.getBacktestRisk(
      { side, entry: 100, sl, oneR: 0.5 },
      { rAtrMult: 0.5 }
    )).toEqual({ riskDist: 1, oneR: 0.5 });
  });

  test.each([
    ["LONG", 101],
    ["SHORT", 99]
  ])("%s rejects a stop on the wrong side of entry", (side, sl) => {
    expect(Backtest.getBacktestRisk(
      { side, entry: 100, sl, oneR: 0.5 },
      { rAtrMult: 0.5 }
    )).toBeNull();
  });

  test.each([null, undefined, "", "BUY", "SELL", "NEUTRAL"])(
    "rejects invalid side: %s",
    (side) => {
      expect(Backtest.getBacktestRisk(
        { side, entry: 100, sl: 99, oneR: 0.5 },
        { rAtrMult: 0.5 }
      )).toBeNull();
    }
  );

  test.each([
    ["LONG", 99],
    ["SHORT", 101]
  ])("%s validates legacy risk inputs too", (side, sl) => {
    expect(Backtest.getBacktestRisk(
      { side, entry: 100, sl },
      {}
    )).toEqual({ riskDist: 1, oneR: 1 });
  });
});
