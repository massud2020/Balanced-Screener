const Engine = require('../engine.js');

function makeDirectionalCandles(count, interval, endTime) {
  const candles = [];
  let previous = 1.1;

  for (let i = 0; i < count; i++) {
    const close = 1.1 + i * 0.0005 + Math.sin(i / 7) * 0.00003;
    const open = previous;

    candles.push({
      time: endTime - (count - i) * interval,
      open,
      high: Math.max(open, close) + 0.0002,
      low: Math.min(open, close) - 0.0002,
      close
    });

    previous = close;
  }

  return candles;
}

describe('H1 dynamic regime selector', () => {
  const endTime = 1800000000;

  const m5 = makeDirectionalCandles(260, 300, endTime);
  const h1 = makeDirectionalCandles(220, 3600, endTime);
  const now = endTime;

  const common = {
    regimeSelector: 'h1',
    signalIntervalSec: 300,
    sessionFilter: false,
    h1: false,
    m15: false,
    trend: false,
    emax: false,
    nc: false,
    rsi: false,
    pat: false,
    minScorePercent: 0
  };

  test('closed H1 ADX selects Trend or Range according to threshold', () => {
    const trend = Engine.evaluate(
      'TEST', m5, [], h1,
      { ...common, h1AdxThreshold: 0 },
      now
    );

    expect(Number.isFinite(trend.h1Adx)).toBe(true);
    expect(trend.mode).toBe('pattern');

    const range = Engine.evaluate(
      'TEST', m5, [], h1,
      { ...common, h1AdxThreshold: trend.h1Adx + 1 },
      now
    );

    // H1 ADX selects Range, then the legacy Range path fails closed.
    // The current Range implementation intentionally uses two-stage Pending.
    expect(range.mode).toBe('range');
    expect(range.pendingStatus).toBe('legacy_disabled');
    expect(range.fail).toMatch(/مسیر قدیمی Range غیرفعال است/);
  });

  test('Trend entry has no M5 ADX gate in dynamic or static mode', () => {
    const dynamic = Engine.evaluate(
      'TEST', m5, [], h1,
      { ...common, h1AdxThreshold: 0 },
      now
    );

    const staticResult = Engine.evaluate(
      'TEST', m5, [], h1,
      {
        ...common,
        regimeSelector: undefined,
        mode: 'pattern',
        adx: true
      },
      now
    );

    const adxLabel = item => item.l.includes('روند / ADX قوی');

    expect(dynamic.checks.some(adxLabel)).toBe(false);
    expect(staticResult.checks.some(adxLabel)).toBe(false);
  });

  test('dynamic Range is routed to the two-stage Pending path', () => {
    const trendProbe = Engine.evaluate(
      'TEST', m5, [], h1,
      { ...common, h1AdxThreshold: 0 },
      now
    );

    const range = Engine.evaluate(
      'TEST', m5, [], h1,
      { ...common, h1AdxThreshold: trendProbe.h1Adx + 1 },
      now
    );

    expect(range.mode).toBe('range');
    expect(range.pendingStatus).toBe('legacy_disabled');
    expect(range.fail).toMatch(/مسیر قدیمی Range غیرفعال است/);
  });
});
