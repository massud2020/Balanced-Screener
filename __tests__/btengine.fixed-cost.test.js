const Backtest = require("../btengine.js");

function runTrade(extraOpts = {}) {
  const bars = [
    {
      time: 1000,
      open: 100,
      high: 100.1,
      low: 99.9,
      close: 100
    },
    {
      time: 1600,
      open: 101,
      high: 101.1,
      low: 100.9,
      close: 101
    }
  ];

  return Backtest.simulateTrade(
    "LONG",
    100,
    99,
    null,
    null,
    bars,
    0.20,
    "pattern",
    1000,
    {
      oneR: 1,
      maxHoldSec: 600,
      ...extraOpts
    }
  );
}

describe("Backtest fixed 0.20R cost policy", () => {
  test("deducts exactly 0.20R from gross R", () => {
    const trade = runTrade();

    expect(trade).not.toBeNull();
    expect(trade.status).toBe("closed");
    expect(trade.why).toBe("TIME");
    expect(trade.grossR).toBeCloseTo(1, 4);
    expect(trade.totalCostR).toBeCloseTo(0.20, 4);
    expect(trade.netR).toBeCloseTo(0.80, 4);
    expect(trade.R).toBeCloseTo(0.80, 4);
  });

  test("spread and BE slippage inputs do not add or subtract extra costs", () => {
    const trade = runTrade({
      entrySpreadPrice: 0.04,
      beSlippageCostR: 0.15
    });

    expect(trade).not.toBeNull();
    expect(trade.grossR).toBeCloseTo(1, 4);
    expect(trade.spreadCostR).toBe(0);
    expect(trade.embeddedSlippageR).toBe(0);
    expect(trade.totalCostR).toBeCloseTo(0.20, 4);
    expect(trade.netR).toBeCloseTo(0.80, 4);
    expect(trade.R).toBeCloseTo(trade.netR, 4);
  });

  test("Net R is identical with and without spread metadata", () => {
    const plain = runTrade();
    const withSpreadMetadata = runTrade({
      entrySpreadPrice: 0.08
    });

    expect(plain).not.toBeNull();
    expect(withSpreadMetadata).not.toBeNull();
    expect(withSpreadMetadata.netR).toBeCloseTo(plain.netR, 4);
  });
});
