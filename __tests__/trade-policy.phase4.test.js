const TradePolicy = require('../trade-policy.js');

function makeBars(length, overrides = {}) {
  return Array.from({ length }, (_, i) => ({
    time: i,
    open: 100,
    high: 110,
    low: 90,
    close: 100,
    ...overrides[i]
  }));
}

describe('RSI divergence strict 2+2 pivot confirmation', () => {
  test('LONG divergence is valid only when both pivots have two closed candles after them', () => {
    const bars = makeBars(11, {
      2: { high: 120 },
      3: { high: 125 },
      4: { high: 121 },
      5: { high: 119 },
      6: { high: 122 },
      7: { high: 124 },
      8: { high: 127 },
      9: { high: 123 },
      10: { high: 122 }
    });
    const rsi = Array(11).fill(50);
    rsi[3] = 72;
    rsi[8] = 60;

    expect(TradePolicy.checkDivergence(bars, rsi, true, 15)).toBe(true);
  });

  test('SHORT divergence is valid only when both troughs have two closed candles after them', () => {
    const bars = makeBars(11, {
      2: { low: 8 },
      3: { low: 5 },
      4: { low: 7 },
      5: { low: 9 },
      6: { low: 8 },
      7: { low: 6 },
      8: { low: 3 },
      9: { low: 7 },
      10: { low: 8 }
    });
    const rsi = Array(11).fill(50);
    rsi[3] = 28;
    rsi[8] = 40;

    expect(TradePolicy.checkDivergence(bars, rsi, false, 15)).toBe(true);
  });

  test('LONG divergence ignores pivots formed before entry', () => {
    const bars = makeBars(11, {
      2: { high: 120 },
      3: { high: 125 },
      4: { high: 121 },
      5: { high: 119 },
      6: { high: 122 },
      7: { high: 124 },
      8: { high: 127 },
      9: { high: 123 },
      10: { high: 122 }
    });
    const rsi = Array(11).fill(50);
    rsi[3] = 72;
    rsi[8] = 60;

    expect(TradePolicy.checkDivergence(bars, rsi, true, 15, 4)).toBe(false);
    expect(TradePolicy.checkDivergence(bars, rsi, true, 15, 2)).toBe(true);
  });

  test('SHORT divergence ignores troughs formed before entry', () => {
    const bars = makeBars(11, {
      2: { low: 8 },
      3: { low: 5 },
      4: { low: 7 },
      5: { low: 9 },
      6: { low: 8 },
      7: { low: 6 },
      8: { low: 3 },
      9: { low: 7 },
      10: { low: 8 }
    });
    const rsi = Array(11).fill(50);
    rsi[3] = 28;
    rsi[8] = 40;

    expect(TradePolicy.checkDivergence(bars, rsi, false, 15, 4)).toBe(false);
    expect(TradePolicy.checkDivergence(bars, rsi, false, 15, 2)).toBe(true);
  });

  test('does not confirm a pivot when only one right-side candle has closed', () => {
    const bars = makeBars(10, {
      2: { high: 120 },
      3: { high: 125 },
      4: { high: 121 },
      5: { high: 119 },
      6: { high: 122 },
      7: { high: 124 },
      8: { high: 127 },
      9: { high: 123 }
    });
    const rsi = Array(10).fill(50);
    rsi[3] = 72;
    rsi[8] = 60;

    expect(TradePolicy.checkDivergence(bars, rsi, true, 15)).toBe(false);
  });

  test.each(['trend', 'pattern'])(
    '%s mode exits on RSI_DIV at the first executable open after confirmation',
    (mode) => {
    const bars = Array.from({ length: 24 }, (_, i) => {
      let close;
      if (i <= 16) close = 100 + i;
      else close = 116 - (i - 16);

      return {
        time: i,
        open: close,
        high: 120,
        low: 80,
        close
      };
    });

    Object.assign(bars[14], { high: 120 });
    Object.assign(bars[15], { high: 122 });
    Object.assign(bars[16], { high: 125 });
    Object.assign(bars[17], { high: 123 });
    Object.assign(bars[18], { high: 121 });
    Object.assign(bars[19], { high: 124 });
    Object.assign(bars[20], { high: 127 });
    Object.assign(bars[21], { high: 125 });
    Object.assign(bars[22], { high: 123 });
    bars[23].open = 111;

    const result = TradePolicy.resolveTrade({
      side: 'LONG',
      entry: 100,
      sl: 40,
      mode,
      startTime: 0,
      opts: { exitMode: 'RSI_DIV', oneR: 60, divLookback: 15 },
      bars
    });

    expect(result.status).toBe('closed');
    expect(result.why).toBe('RSI_DIV');
    expect(result.closeTime).toBe(23);
    expect(result.exit).toBe(111);
  });

  test('RSI_DIV does not use a pivot formed before trade entry', () => {
    const bars = Array.from({ length: 24 }, (_, i) => {
      const close = i <= 16 ? 100 + i : 116 - (i - 16);
      return { time: i, open: close, high: 120, low: 80, close };
    });

    Object.assign(bars[14], { high: 120 });
    Object.assign(bars[15], { high: 122 });
    Object.assign(bars[16], { high: 125 });
    Object.assign(bars[17], { high: 123 });
    Object.assign(bars[18], { high: 121 });
    Object.assign(bars[19], { high: 124 });
    Object.assign(bars[20], { high: 127 });
    Object.assign(bars[21], { high: 125 });
    Object.assign(bars[22], { high: 123 });

    const result = TradePolicy.resolveTrade({
      side: 'LONG',
      entry: 100,
      sl: 40,
      mode: 'trend',
      startTime: 17,
      opts: { exitMode: 'RSI_DIV', oneR: 60, divLookback: 15 },
      bars
    });

    expect(result.status).toBe('open');
  });
});


describe("TradePolicy input validation", () => {
  const validBar = {
    time: 1, open: 100, high: 102, low: 98, close: 101
  };

  test("rejects an unsupported trade side", () => {
    const result = TradePolicy.resolveTrade({
      side: "BUY", entry: 100, sl: 99, mode: "range",
      bars: [validBar]
    });

    expect(result.status).toBe("invalid");
    expect(result.reason).toBe("invalid_side");
  });

  test("rejects a LONG stop that is not below entry", () => {
    const result = TradePolicy.resolveTrade({
      side: "LONG", entry: 100, sl: 101, mode: "range",
      bars: [validBar]
    });

    expect(result.status).toBe("invalid");
    expect(result.reason).toBe("invalid_stop_direction");
  });

  test("rejects a SHORT stop that is not above entry", () => {
    const result = TradePolicy.resolveTrade({
      side: "SHORT", entry: 100, sl: 99, mode: "range",
      bars: [validBar]
    });

    expect(result.status).toBe("invalid");
    expect(result.reason).toBe("invalid_stop_direction");
  });

  test("rejects history when every candle has inconsistent OHLC", () => {
    const result = TradePolicy.resolveTrade({
      side: "LONG", entry: 100, sl: 99, mode: "range",
      bars: [{ time: 1, open: 100, high: 99, low: 101, close: 100 }]
    });

    expect(result.status).toBe("invalid");
    expect(result.reason).toBe("invalid_bars");
  });

  test("rejects crossed bid and ask prices", () => {
    const result = TradePolicy.resolveTrade({
      side: "LONG", entry: 100, sl: 99, mode: "range",
      bars: [{
        time: 1, open: 100, high: 102, low: 98, close: 101,
        bidOpen: 101, askOpen: 100
      }]
    });

    expect(result.status).toBe("invalid");
    expect(result.reason).toBe("invalid_bars");
  });
});
