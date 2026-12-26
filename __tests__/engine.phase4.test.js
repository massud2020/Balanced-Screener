const Engine = require('../engine.js');

function makeCandles(count = 260) {
  const candles = [];
  let price = 1.1;
  const start = 1790000000;
  for (let i = 0; i < count; i++) {
    const delta = Math.sin(i / 7) * 0.0004 + (i % 31 < 16 ? 0.00003 : -0.00002);
    const open = price;
    price += delta;
    const close = price;
    candles.push({
      time: start + i * 300,
      open,
      high: Math.max(open, close) + 0.00012,
      low: Math.min(open, close) - 0.00012,
      close
    });
  }
  return candles;
}

describe('Engine phase 4 regression', () => {
  test.each([true, false])('Range evaluation does not throw when RSI filter is %s', (rsi) => {
    const candles = makeCandles();
    const result = Engine.evaluate(
      'EURUSD', candles, [], [],
      { mode: 'range', h1: false, m15: false, rsi },
      candles[candles.length - 1].time + 300
    );
    expect(result).toBeDefined();
    expect(Array.isArray(result.checks)).toBe(true);
  });
});

describe('Build 95 configuration wiring', () => {
  test('Price Action is not an entry gate even if a legacy caller sets pa:true', () => {
    const candles = makeCandles();
    const result = Engine.evaluate('TEST', candles, [], [], {
      mode: 'pattern', h1: false, m15: false, adx: false,
      trend: false, emax: false, nc: false, pa: true, minScorePercent: 0
    }, candles[candles.length - 1].time + 300);
    expect(result.checks.some(item => item.l.includes('پرایس‌اکشن'))).toBe(false);
  });

  test('signalIntervalSec controls forming-candle exclusion for H1 tests', () => {
    const candles = makeCandles(200);
    const result = Engine.evaluate('TEST', candles, [], [], {
      mode: 'pattern', signalIntervalSec: 3600, sessionFilter: false,
      h1: false, m15: false, adx: false
    }, candles[candles.length - 1].time + 300);
    expect(result.fail).toBe('کمبود کندل تایم‌فریم سیگنال');
  });

  test('legacy Range evaluation is blocked', () => {
    const candles = makeCandles(260);
    const result = Engine.evaluate('TEST', candles, [], [], {
      mode: 'range', signalIntervalSec: 300, sessionFilter: false,
      h1: false, m15: false, adx: false, rsi: false
    }, candles[candles.length - 1].time + 300);
    expect(result.pendingStatus).toBe('legacy_disabled');
    expect(result.side).toBeNull();
  });
});

describe('Explicit correlation pairs', () => {
  const sharesGroup = (a, b) =>
    Engine.getCorrelationGroups(a).some(g => Engine.getCorrelationGroups(b).includes(g));

  test.each([
    ['EURUSD', 'GBPUSD'],
    ['AUDUSD', 'NZDUSD'],
    ['EURJPY', 'GBPJPY']
  ])('%s and %s share a correlation group', (a, b) => {
    expect(sharesGroup(a, b)).toBe(true);
  });

  test.each([
    ['EURUSD', 'EURJPY'],
    ['EURUSD', 'AUDUSD'],
    ['GBPUSD', 'GBPJPY'],
    ['BTCUSDT', 'ETHUSDT'],
    ['NAS100', 'SPX500'],
    ['AAPL', 'MSFT']
  ])('%s and %s do not share a correlation group', (a, b) => {
    expect(sharesGroup(a, b)).toBe(false);
  });

  test('unpaired symbols pass the correlation filter together', () => {
    const rows = [
      { id: 'BTCUSDT', scorePercent: 90 },
      { id: 'ETHUSDT', scorePercent: 80 },
      { id: 'NAS100', scorePercent: 70 },
      { id: 'SPX500', scorePercent: 60 }
    ];
    expect(Engine.filterCorrelated(rows)).toHaveLength(4);
  });
});

describe('Explicit A/B/C risk scenarios', () => {
  const scenarios = [
    { name: 'A', rAtrMult: 0.5, slAtr: 1.0 },
    { name: 'B', rAtrMult: 0.75, slAtr: 1.5 },
    { name: 'C', rAtrMult: 1.0, slAtr: 2.0 }
  ];

  test.each(['pattern'])('%s uses exact 2R stops for all scenarios', (mode) => {
    const candles = makeCandles(260);
    const atrValues = Engine.atr(candles, 14);
    const lastAtr = atrValues[atrValues.length - 1];

    for (const scenario of scenarios) {
      const result = Engine.evaluate('TEST', candles, [], [], {
        mode,
        signalIntervalSec: 300,
        sessionFilter: false,
        h1: false,
        m15: false,
        adx: false,
        rsi: false,
        trend: false,
        emax: false,
        nc: false,
        pat: false,
        minScorePercent: 0,
        rAtrMult: scenario.rAtrMult,
        slAtr: scenario.slAtr,
        rangeSlAtr: scenario.slAtr,
        rangeMaxRiskATR: 0.25
      }, candles[candles.length - 1].time + 300);

      const expectedOneR = lastAtr * scenario.rAtrMult;
      const actualRisk = Math.abs(result.entry - result.sl);

      expect(result.mode).toBe(mode);
      expect(result.oneR).toBeCloseTo(expectedOneR, 10);
      expect(actualRisk).toBeCloseTo(2 * expectedOneR, 10);
      expect(result.effectiveSlAtr).toBeCloseTo(2 * scenario.rAtrMult, 10);
    }
  });
});


describe('Explicit A/B/C risk scenarios preserve LONG/SHORT stop direction', () => {
  const scenarios = [
    { name: 'A', rAtrMult: 0.5, slAtr: 1.0 },
    { name: 'B', rAtrMult: 0.75, slAtr: 1.5 },
    { name: 'C', rAtrMult: 1.0, slAtr: 2.0 }
  ];

  function makeDirectionalCandles(direction, count = 260) {
    const candles = [];
    const sign = direction === 'LONG' ? 1 : -1;
    const base = direction === 'LONG' ? 1.0 : 2.0;
    let previous = base;
    const start = 1790000000;

    for (let i = 0; i < count; i++) {
      const close = base + sign * i * 0.0005
        + Math.sin(i / 7) * 0.00005;
      const open = previous;

      candles.push({
        time: start + i * 300,
        open,
        high: Math.max(open, close) + 0.0002,
        low: Math.min(open, close) - 0.0002,
        close
      });

      previous = close;
    }

    return candles;
  }

  test.each(['LONG', 'SHORT'])(
    '%s stop direction is correct for scenarios A/B/C',
    (direction) => {
      const candles = makeDirectionalCandles(direction);
      const atrValues = Engine.atr(candles, 14);
      const lastAtr = atrValues[atrValues.length - 1];

      for (const scenario of scenarios) {
        const result = Engine.evaluate('TEST', candles, [], [], {
          mode: 'pattern',
          signalIntervalSec: 300,
          sessionFilter: false,
          h1: false,
          m15: false,
          adx: false,
          rsi: false,
          trend: false,
          emax: false,
          nc: false,
          pat: false,
          minScorePercent: 0,
          rAtrMult: scenario.rAtrMult,
          slAtr: scenario.slAtr
        }, candles[candles.length - 1].time + 300);

        const expectedOneR = lastAtr * scenario.rAtrMult;

        expect(result.checkedSide).toBe(direction);
        expect(result.oneR).toBeCloseTo(expectedOneR, 10);
        expect(Math.abs(result.entry - result.sl))
          .toBeCloseTo(2 * expectedOneR, 10);

        if (direction === 'LONG') {
          expect(result.sl).toBeLessThan(result.entry);
        } else {
          expect(result.sl).toBeGreaterThan(result.entry);
        }
      }
    }
  );
});
