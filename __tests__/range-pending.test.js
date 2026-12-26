const Engine = require('../engine.js');

const candle = (time, close, low = close - 1, high = close + 1) => ({
  time, open: close, high, low, close
});
const indicators = (overrides = {}) => ({
  upper: 110, middle: 100, lower: 90, atr: 2, rsi: 50, adx: 15,
  ...overrides
});

describe('Range two-stage Pending state machine', () => {
  test('Engine.evaluate uses Pending directly and bypasses legacy Range quality filters', () => {
    const bars = [];
    let price = 100;
    const start = 100000;
    for (let i = 0; i < 199; i++) {
      const open = price;
      const close = 100 + (i % 2 ? 0.05 : -0.05);
      bars.push({
        time: start + i * 300, open, close,
        high: Math.max(open, close) + 0.1,
        low: Math.min(open, close) - 0.1
      });
      price = close;
    }
    const open = price;
    bars.push({
      time: start + 199 * 300, open, high: open + 0.1, low: 89.8, close: 90
    });
    const result = Engine.evaluate('TEST', bars, [], [], {
      mode: 'range', sessionFilter: false, h1: false, m15: false,
      __useRangePending: true, __rangePending: null,
      rangeWidth: true, rangeMinTouches: 1000,
      rangeReversal: true, rangeMinScorePercent: 100
    }, start + 200 * 300);
    expect(result.mode).toBe('range');
    // ADX is above the approved cap.
    expect(result.pendingStatus).toBe('idle');
    expect(result.pendingRange).toBeNull();
    expect(result.side).toBeNull();

    const legacy = Engine.evaluate('TEST', bars, [], [], {
      mode: 'range', sessionFilter: false, h1: false, m15: false,
      __useRangePending: false
    }, start + 200 * 300);
    expect(legacy.mode).toBe('range');
    expect(legacy.pendingStatus).toBe('legacy_disabled');
    expect(legacy.side).toBeNull();
  });
  test('LONG breakout is stored and only the immediately following candle can confirm', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
    expect(first.status).toBe('breakout');
    expect(first.pending).toMatchObject({ side: 'LONG', breakoutTime: 1000, breakoutLow: 88, breakoutAtr: 2 });

    const confirmed = Engine.advanceRangePending(first.pending, candle(1300, 92), indicators({ rsi: 2, adx: 15, middle: 101, atr: 3 }), { rAtrMult: 0.75, rangeMaxRiskATR: 2.5 });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.pending).toBeNull();
    expect(confirmed.signal).toMatchObject({ side: 'LONG', sl: 87.6, tp: 101, oneR: 2.25, breakoutTime: 1000, confirmationTime: 1300 });
  });

  test('SHORT breakout confirms below Upper Band when ADX is within the fixed cap', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 111, 109, 112), indicators());
    expect(first.pending.side).toBe('SHORT');
    const confirmed = Engine.advanceRangePending(first.pending, candle(1300, 108), indicators({ rsi: 50, adx: 15 }), { rangeMaxRiskATR: 2.5 });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.signal.sl).toBeCloseTo(112.4, 10);
    expect(confirmed.signal.tp).toBe(100);
  });

  test('only failure to reclaim the Lower Band expires LONG Pending', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
    const result = Engine.advanceRangePending(
      first.pending, candle(1300, 89), indicators({ rsi: 50, adx: 99 })
    );
    expect(result.status).toBe('expired');
    expect(result.pending).toBeNull();
    expect(result.signal).toBeNull();
  });

  test('RSI does not gate confirmation, while ADX above 18 expires Pending', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
    const result = Engine.advanceRangePending(
      first.pending, candle(1300, 92), indicators({ rsi: 100, adx: 100 })
    );
    expect(result.status).toBe('expired');
    expect(result.pending).toBeNull();
    expect(result.signal).toBeNull();
  });

  test('a late confirmation cannot use a candle after the immediate next candle', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
    const late = Engine.advanceRangePending(first.pending, candle(1600, 92), indicators({ rsi: 20, adx: 10 }));
    expect(late.status).toBe('idle');
    expect(late.pending).toBeNull();
  });


  test('legacy ADX maximum option has no effect on the approved Range rules', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
    const result = Engine.advanceRangePending(
      first.pending, candle(1300, 92), indicators({ rsi: 50, adx: 15 }),
      { rangeAdxMax: 1, rangeMaxRiskATR: 2.5 }
    );
    expect(result.status).toBe('confirmed');
  });

  test('repeated evaluation of the breakout candle is idempotent', () => {
    const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
    const repeated = Engine.advanceRangePending(first.pending, candle(1000, 89, 88, 91), indicators());
    expect(repeated.status).toBe('waiting');
    expect(repeated.pending).toEqual(first.pending);
  });
});

test('Range confirmation fails closed when Middle Bollinger target is missing', () => {
  const first = Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators());
  const result = Engine.advanceRangePending(
    first.pending,
    candle(1300, 92),
    indicators({ middle: undefined }),
    { rangeMaxRiskATR: 2.5 }
  );
  expect(result.status).toBe('invalid_target');
  expect(result.pending).toBeNull();
  expect(result.signal).toBeNull();
});

test('ADX rising during repeated breakout evaluation preserves Pending until next-candle confirmation', () => {
  const first = Engine.advanceRangePending(
    null, candle(1000, 89, 88, 91), indicators({ adx: 15 })
  );
  expect(first.status).toBe('breakout');

  const elevated = Engine.advanceRangePending(
    first.pending, candle(1000, 89, 88, 91), indicators({ adx: 25 })
  );
  expect(elevated.status).toBe('waiting');
  expect(elevated.pending).toEqual(first.pending);

  const confirmed = Engine.advanceRangePending(
    elevated.pending, candle(1300, 92), indicators({ adx: 17 }),
    { rangeMaxRiskATR: 2.5 }
  );
  expect(confirmed.status).toBe('confirmed');
  expect(confirmed.pending).toBeNull();
  expect(confirmed.signal.side).toBe('LONG');
});

test('ADX above 18 at breakout does not create Range Pending', () => {
  const result = Engine.advanceRangePending(
    null, candle(1000, 89, 88, 91), indicators({ adx: 19 })
  );
  expect(result.status).not.toBe('breakout');
  expect(result.pending).toBeNull();
  expect(result.signal).toBeNull();
});


describe('Range structural stop risk cap', () => {
  const attempt = (side, cap, includeCap = true, atr = 2) => {
    const first = side === 'LONG'
      ? Engine.advanceRangePending(null, candle(1000, 89, 88, 91), indicators())
      : Engine.advanceRangePending(null, candle(1000, 111, 109, 112), indicators());

    const opts = includeCap
      ? { rangeMaxRiskATR: cap, rAtrMult: 0.75 }
      : { rAtrMult: 0.75 };

    return Engine.advanceRangePending(
      first.pending,
      side === 'LONG' ? candle(1300, 92) : candle(1300, 108),
      indicators({ adx: 15, atr }),
      opts
    );
  };

  test.each(['LONG', 'SHORT'])('%s confirms when structural stop is below cap', side => {
    const result = attempt(side, 2.5);
    expect(result.status).toBe('confirmed');
    expect(result.signal.side).toBe(side);
  });

  test.each(['LONG', 'SHORT'])('%s is rejected when structural stop exceeds cap', side => {
    const result = attempt(side, 2);
    expect(result.status).toBe('stop_risk_exceeded');
    expect(result.signal).toBeNull();
    expect(result.pending).toBeNull();
  });

  test.each(['LONG', 'SHORT'])('%s accepts stop distance exactly at cap', side => {
    const result = attempt(side, 2.2);
    expect(result.status).toBe('confirmed');
  });

  test.each([0, -1, NaN, Infinity, undefined])(
    'invalid or missing cap fails closed: %s',
    cap => {
      const result = attempt('LONG', cap, cap !== undefined);
      expect(result.status).toBe('invalid_risk_cap');
      expect(result.signal).toBeNull();
    }
  );

  test('missing cap fails closed', () => {
    const result = attempt('LONG', undefined, false);
    expect(result.status).toBe('invalid_risk_cap');
    expect(result.signal).toBeNull();
  });

  test('oneR is unchanged by the risk cap value', () => {
    const lowerCap = attempt('LONG', 2.5);
    const higherCap = attempt('LONG', 3);
    expect(lowerCap.status).toBe('confirmed');
    expect(higherCap.status).toBe('confirmed');
    expect(lowerCap.signal.oneR).toBe(1.5);
    expect(higherCap.signal.oneR).toBe(1.5);
  });

  test('invalid confirmation ATR is rejected', () => {
    const result = attempt('LONG', 2.5, true, 0);
    expect(result.status).toBe('invalid');
    expect(result.signal).toBeNull();
  });
});
