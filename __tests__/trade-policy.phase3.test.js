const TradePolicy = require('../trade-policy.js');

describe('Trade policy without trailing and conservative intrabar resolution', () => {
  test('Pattern trade remains open without an exit trigger', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'pattern', startTime: 1,
      opts: { initialAtr: 1, previousClose: 100 },
      bars: [
        { time: 1, open: 100, high: 101.8, low: 100, close: 101.8 },
        { time: 2, open: 101.8, high: 102, low: 101.0, close: 101.2 }
      ]
    });
    expect(result.status).toBe('open');
  });

  test('SL wins when a candle could touch both the stop and range TP', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 99, mode: 'range', startTime: 1,
      opts: { rangeTpMult: 1.0 },
      bars: [{ time: 1, open: 100, high: 102, low: 98.5, close: 101 }]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('SL');
    expect(result.R).toBe(-1);
  });
});

describe('Trade policy gap fills', () => {
  test('a gap through the stop is filled at the worse candle open', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 99, mode: 'range', startTime: 1,
      opts: { rangeTpMult: 1 },
      bars: [{ time: 1, open: 98.5, high: 102, low: 98, close: 101 }]
    });
    expect(result.why).toBe('SL');
    expect(result.exit).toBe(98.5);
    expect(result.R).toBe(-1.5);
  });
});


test('records uncapped real R across SL gap and TIME exits', () => {
  const slGap = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 99, mode: 'pattern', startTime: 1,
      bars: [{ time: 1, open: 96, high: 97, low: 95, close: 96.5 }]
    });
    expect(slGap.why).toBe('SL');
    expect(slGap.R).toBe(-4);
    expect(slGap.exit).toBeLessThan(98);

  const timeGap = TradePolicy.resolveTrade({
    side: 'LONG', entry: 100, sl: 90, mode: 'pattern', startTime: 1, maxHoldSec: 10,
    bars: [{ time: 20, open: 95, high: 96, low: 75, close: 75 }]
  });
  expect(timeGap.why).toBe('SL');
  expect(timeGap.exit).toBe(90);
  expect(timeGap.closeTime).toBe(20);
  expect(timeGap.R).toBe(-1);
});

test('SHORT SL wick at the TIME boundary has priority over TIME exit', () => {
  const result = TradePolicy.resolveTrade({
    side: 'SHORT', entry: 100, sl: 110, mode: 'range',
    startTime: 1, maxHoldSec: 10,
    bars: [{ time: 11, open: 105, high: 112, low: 103, close: 104 }]
  });
  expect(result.status).toBe('closed');
  expect(result.why).toBe('SL');
  expect(result.exit).toBe(110);
  expect(result.R).toBe(-1);
});

test('default TIME limit is 18 hours', () => {
  const result = TradePolicy.resolveTrade({
    side: 'LONG', entry: 100, sl: 90, mode: 'range',
    startTime: 1,
    bars: [{ time: 21601, open: 101, high: 102, low: 100.5, close: 101 }]
  });
  expect(result.status).toBe('open');
});

test('SHORT TIME exit uses the first executable ask open after the limit', () => {
  const result = TradePolicy.resolveTrade({
    side: 'SHORT',
    entry: 100,
    sl: 110,
    mode: 'pattern',
    startTime: 1,
    maxHoldSec: 10,
    bars: [{
      time: 11,
      open: 105,
      high: 109,
      low: 103,
      close: 104,
      askOpen: 106
    }]
  });

  expect(result.status).toBe('closed');
  expect(result.why).toBe('TIME');
  expect(result.exit).toBe(106);
  expect(result.closeTime).toBe(11);
  expect(result.R).toBe(-0.6);
});


describe('Trade policy frozen oneR and intrabar break-even', () => {
  test('LONG does not activate BE when candle closes below +1R', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 100.2, high: 101, low: 100.1, close: 100.4 }]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(98);
  });

  test('SHORT does not activate BE when candle closes below +1R', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 99.8, high: 99.9, low: 99, close: 99.5 }]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(102);
  });

  test('LONG wick above +1R does not activate BE without close confirmation', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 100.2, high: 101.2, low: 100.1, close: 100.4 }]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(98);
    expect(result.peakFav).toBeCloseTo(1.2);
  });

  test('LONG closes at BE when the same candle reaches +1R and retests entry', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 100.2, high: 101.2, low: 100.1, close: 101.2 },
        { time: 2, open: 101.2, high: 101.3, low: 99.9, close: 100.2 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBeCloseTo(100, 10);
    expect(result.R).toBe(0);
  });

  test('SHORT closes at BE when the same candle reaches +1R and retests entry', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 99.8, high: 99.9, low: 98.8, close: 98.8 },
        { time: 2, open: 98.8, high: 100.1, low: 98.7, close: 99.8 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBeCloseTo(100, 10);
    expect(result.R).toBe(0);
  });

  test('LONG adverse opening gap before BE activation does not cause a premature same-bar exit; later retest exits at BE', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 99.8, high: 101.2, low: 99.7, close: 101.2 },
        { time: 2, open: 100.5, high: 100.8, low: 99.9, close: 100.2 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBeCloseTo(100, 10);
    expect(result.R).toBe(0);
    expect(result.closeTime).toBe(2);
  });

  test('SHORT adverse opening gap before BE activation does not cause a premature same-bar exit; later retest exits at BE', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 100.2, high: 100.3, low: 98.8, close: 98.8 },
        { time: 2, open: 99.5, high: 100.1, low: 99.2, close: 99.8 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBeCloseTo(100, 10);
    expect(result.R).toBe(0);
    expect(result.closeTime).toBe(2);
  });

  test('initial LONG SL has priority when the same candle also reaches BE threshold', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 100, high: 101.2, low: 97.9, close: 100.5 }]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('SL');
    expect(result.exit).toBe(98);
    expect(result.R).toBe(-2);
  });

  test('initial SHORT SL has priority when the same candle also reaches BE threshold', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 100, high: 102.1, low: 98.8, close: 99.5 }]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('SL');
    expect(result.exit).toBe(102);
    expect(result.R).toBe(-2);
  });

  test('LONG exits at BE on a later candle after immediate activation', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 100.2, high: 101.2, low: 100.1, close: 101.2 },
        { time: 2, open: 100.5, high: 100.8, low: 99.9, close: 100.2 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBeCloseTo(100, 10);
    expect(result.R).toBe(0);
  });

  test('SHORT exits at BE on a later candle after immediate activation', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 99.8, high: 99.9, low: 98.8, close: 98.8 },
        { time: 2, open: 99.5, high: 100.1, low: 99.2, close: 99.8 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBeCloseTo(100, 10);
    expect(result.R).toBe(0);
  });

  test('LONG gap through active BE stop exits at actual executable open', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 100.2, high: 101.2, low: 100.1, close: 101.2 },
        { time: 2, open: 99.8, high: 100.2, low: 99.7, close: 100 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBe(99.8);
    expect(result.R).toBeCloseTo(-0.2);
  });

  test('SHORT gap through active BE stop exits at actual executable open', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [
        { time: 1, open: 99.8, high: 99.9, low: 98.8, close: 98.8 },
        { time: 2, open: 100.2, high: 100.3, low: 100.1, close: 100.2 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('BE');
    expect(result.exit).toBe(100.2);
    expect(result.R).toBeCloseTo(-0.2);
  });

  test('LONG does not activate BE below threshold', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 100.2, high: 100.9, low: 100.1, close: 100.5 }]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(98);
  });

  test('SHORT does not activate BE below threshold', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'trend',
      startTime: 1, opts: { oneR: 1, beAtR: 1 },
      bars: [{ time: 1, open: 99.8, high: 99.9, low: 99.1, close: 99.5 }]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(102);
  });

  test('Range never moves its stop to BE at +1R, even with legacy BE options', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'range',
      startTime: 1,
      opts: { oneR: 1, beAtR: 1, rangeBeAtR: 1 },
      bars: [{ time: 1, open: 100.2, high: 101.2, low: 100.1, close: 100.4 }]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(98);
    expect(result.movedToBE).toBe(false);
  });

  test('Range ignores persisted BE state and restores its original structural SL', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'range',
      startTime: 1,
      opts: { oneR: 1, currentSl: 100, movedToBE: true },
      bars: []
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(98);
    expect(result.movedToBE).toBe(false);
  });
});
describe('TIME boundary gives priority to stop gaps', () => {
  test('LONG exits as SL when the first open after TIME is below the stop', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG',
      entry: 100,
      sl: 90,
      mode: 'pattern',
      startTime: 1,
      maxHoldSec: 10,
      bars: [{
        time: 11,
        open: 89,
        high: 92,
        low: 88,
        close: 90
      }]
    });

    expect(result.status).toBe('closed');
    expect(result.why).toBe('SL');
    expect(result.exit).toBe(89);
    expect(result.closeTime).toBe(11);
    expect(result.R).toBe(-1.1);
  });

  test('SHORT exits as SL when the first open after TIME is above the stop', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT',
      entry: 100,
      sl: 110,
      mode: 'pattern',
      startTime: 1,
      maxHoldSec: 10,
      bars: [{
        time: 11,
        open: 111,
        high: 112,
        low: 109,
        close: 110,
        askOpen: 111,
        askHigh: 112,
        askLow: 109,
        askClose: 110
      }]
    });

    expect(result.status).toBe('closed');
    expect(result.why).toBe('SL');
    expect(result.exit).toBe(111);
    expect(result.closeTime).toBe(11);
    expect(result.R).toBe(-1.1);
  });
});


describe('Open trade state reporting', () => {
  test('returns currentR and peakFav from the latest processed candle', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG',
      entry: 100,
      sl: 90,
      mode: 'pattern',
      startTime: 1,
      opts: { oneR: 10 },
      bars: [
        { time: 1, open: 100, high: 102, low: 99, close: 101 }
      ]
    });

    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(90);
    expect(result.peakFav).toBeCloseTo(0.2, 8);
    expect(result.currentR).toBeCloseTo(0.1, 8);
  });
});


describe('Range frozen Bollinger Middle target exit', () => {
  test('LONG exits at its frozen target, not a recalculated Middle', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'range', startTime: 1,
      opts: { oneR: 2, rangeTarget: 102 },
      bars: [
        { time: 1, open: 100, high: 100.5, low: 99.5, close: 100.2 },
        { time: 2, open: 100.2, high: 102.2, low: 100, close: 101.8 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('RANGE_BB_MID');
    expect(result.exit).toBe(102);
  });

  test('SHORT exits at its frozen target', () => {
    const result = TradePolicy.resolveTrade({
      side: 'SHORT', entry: 100, sl: 102, mode: 'range', startTime: 1,
      opts: { oneR: 2, rangeTarget: 98 },
      bars: [
        { time: 1, open: 100, high: 100.5, low: 99.5, close: 100 },
        { time: 2, open: 100, high: 100.1, low: 97.8, close: 98.2 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('RANGE_BB_MID');
    expect(result.exit).toBe(98);
  });

  test('LONG target gap fills at the executable candle open', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 98, mode: 'range', startTime: 1,
      opts: { oneR: 2, rangeTarget: 102 },
      bars: [
        { time: 1, open: 100, high: 100.5, low: 99.5, close: 100 },
        { time: 2, open: 103, high: 104, low: 102.5, close: 103.5 }
      ]
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('RANGE_BB_MID');
    expect(result.exit).toBe(103);
  });

  test('legacy Range without a target remains open when SL and TIME are not reached', () => {
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 97, mode: 'range', startTime: 1,
      opts: { oneR: 1 },
      bars: [
        { time: 1, open: 100, high: 100.5, low: 99.5, close: 100 },
        { time: 2, open: 100, high: 102, low: 99.5, close: 101 }
      ]
    });
    expect(result.status).toBe('open');
    expect(result.currentSl).toBe(97);
  });
});
