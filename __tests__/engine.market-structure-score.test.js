const Engine = require('../engine.js');

function candle(time, open, close, wick = 0.04) {
  return {
    time,
    open,
    close,
    high: Math.max(open, close) + wick,
    low: Math.min(open, close) - wick
  };
}

function makeTrendCandles() {
  const candles = [];

  for (let i = 0; i < 300; i++) {
    const base = 100 + i * 0.08;
    let open = base;
    let close = base + 0.03;

    if (i >= 296) {
      const pattern = [
        [base + 0.1, base - 0.1],
        [base + 0.1, base - 0.05],
        [base + 0.1, base - 0.1],
        [base - 0.1, base + 0.35]
      ];
      [open, close] = pattern[i - 296];
    }

    candles.push(candle(1700000000 + i * 300, open, close));
  }

  return candles;
}

function evaluate(candles) {
  return Engine.evaluate('EURUSD', candles, [], [], {
    mode: 'pattern',
    sessionFilter: false,
    adx: false,
    trend: false,
    emax: false,
    nc: false,
    h1: false,
    m15: false,
    pa: false,
    rsi: false,
    maxDistATR: 0,
    minRatio: 0.5,
    minScorePercent: 0
  }, candles.at(-1).time + 301);
}

describe('Market Structure is score-only for Trend', () => {
  test('nearby swing high reduces score but does not independently block a valid LONG', () => {
    const baselineCandles = makeTrendCandles();
    const baseline = evaluate(baselineCandles);

    expect(baseline.side).toBe('LONG');
    expect(baseline.fail).toBeNull();

    const structuralCandles = makeTrendCandles();
    const lastClose = structuralCandles.at(-1).close;

    // Create a confirmed local swing high inside the initial risk distance.
    const swingIndex = 294;
    structuralCandles[swingIndex] = {
      ...structuralCandles[swingIndex],
      high: lastClose + 0.05
    };

    const result = evaluate(structuralCandles);
    const structureCheck = result.checks.find(
      check => check.l === 'ساختار بازار (امتیازی)'
    );

    expect(structureCheck).toBeDefined();
    expect(structureCheck.ok).toBe(false);
    expect(structureCheck.v).toBe('کاهش امتیاز');
    expect(structureCheck.w).toBe(1.5);

    // Structure alone must not become a hard gate or fail reason.
    expect(result.hardGates).toEqual(baseline.hardGates);
    expect(result.side).toBe('LONG');
    expect(result.fail).toBeNull();
    expect(result.scorePercent).toBeLessThan(baseline.scorePercent);
  });

  test('no nearby opposing swing leaves the structure score intact', () => {
    const result = evaluate(makeTrendCandles());
    const structureCheck = result.checks.find(
      check => check.l === 'ساختار بازار (امتیازی)'
    );

    expect(structureCheck).toBeDefined();
    expect(structureCheck.ok).toBe(true);
    expect(structureCheck.v).toBe('تایید');
    expect(structureCheck.w).toBe(1.5);
    expect(result.side).toBe('LONG');
  });
});
