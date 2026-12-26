const Backtest = require('../btengine.js');
const TradePolicy = require('../trade-policy.js');

function makeTrendFixture() {
  const candles = [];
  let price = 1.1;
  const start = 1794182400;
  for (let i = 0; i < 200; i++) {
    const open = price;
    let close;
    if (i >= 196 && i <= 198) close = open - 0.00025;
    else if (i === 199) close = open + 0.00045;
    else close = open + 0.00001;
    candles.push({
      time: start + i * 300,
      open,
      bidOpen: open,
      askOpen: open,
      high: Math.max(open, close) + 0.00006,
      low: Math.min(open, close) - 0.00006,
      close
    });
    price = close;
  }
  for (let i = 200; i < 440; i++) {
    const open = i === 200 ? price + 0.0002 : price;
    const close = open + 0.000001;
    candles.push({
      time: start + i * 300,
      open,
      bidOpen: open,
      askOpen: open,
      high: close + 0.000005,
      low: open - 0.000005,
      close
    });
    price = close;
  }
  return candles;
}

describe('Backtest phase 4 execution and time-exit accuracy', () => {
  test('max-hold exits on the first eligible candle, not the end of the supplied history', () => {
    const bars = Array.from({ length: 10 }, (_, i) => ({
      time: 1000 + i * 300, open: 100.2, high: 100.3, low: 100.1, close: 100.2
    }));
    const result = TradePolicy.resolveTrade({
      side: 'LONG', entry: 100, sl: 99, mode: 'pattern',
      bars, startTime: 1000, maxHoldSec: 600, now: 3700,
      opts: { initialAtr: 2, previousClose: 100 }
    });
    expect(result.status).toBe('closed');
    expect(result.why).toBe('TIME');
    expect(result.closeTime).toBe(1600);
  });

  test('backtest fills at the next M5 candle open', () => {
    const bars = makeTrendFixture();
    const trades = Backtest.runBacktestOnSymbol('EURUSD', bars, [], [], {
      mode: 'pattern', h1: false, m15: false, pa: false, nc: false, rsi: false, adx: false, maxDistATR: 0,
      spreadPips: 0, commissionPips: 0, slippagePips: 0
    });
    expect(trades.length).toBeGreaterThan(0);
    
    // سیگنال روی بسته‌شدن کندل ۲۰۰ کندلی (اندیس ۱۹۹) صادر و در Open کندل ۲۰۰ اجرا می‌شود.
    expect(trades[0].entry).toBeCloseTo(bars[200].open, 10);
    expect(trades[0].entry).not.toBeCloseTo(bars[199].open, 10);
  });
});

describe('Portfolio correlation overlap protection', () => {
  test('approved EURUSD and GBPUSD pair cannot overlap', () => {
    const selected = Backtest.applyPortfolioConstraints([
      { symbol: 'EURUSD', openTime: 100, closeTime: 500, scorePercent: 95 },
      { symbol: 'GBPUSD', openTime: 200, closeTime: 600, scorePercent: 90 }
    ], { maxOpenPositions: 3, maxPerCorrelationGroup: 1 });
    expect(selected.length).toBe(1);
    expect(selected[0].symbol).toBe('EURUSD');
  });
});


describe('BTC ETH portfolio constraints', () => {
  const run = (trades, options = {}) =>
    Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxOpenPositions: 5,
      maxPerCorrelationGroup: 1,
      maxPerDirection: 3,
      maxAssetClassesPerDirection: 2,
      maxDailyNetR: -3,
      timeZone: 'Asia/Tehran',
      ...options
    });

  test('same-time crypto trades are both allowed without a correlation pair', () => {
    const result = run([
      { symbol: 'BTCUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 80 },
      { symbol: 'ETHUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90 }
    ]);
    expect(result.selected.map(t => t.symbol)).toEqual(['ETHUSDT', 'BTCUSDT']);
    expect(result.blocked).toHaveLength(0);
  });

  test('Trend wins a same-time equal scorePercent tie', () => {
    const result = run([
      { symbol: 'BTCUSDT', mode: 'range', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90 },
      { symbol: 'BTCUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90 }
    ]);
    expect(result.selected[0].mode).toBe('pattern');
  });

  test('raw score tie keeps both unpaired crypto trades', () => {
    const result = run([
      { symbol: 'BTCUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90, score: 80 },
      { symbol: 'ETHUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90, score: 85 }
    ]);
    expect(result.selected[0].score).toBe(85);
    expect(result.selected).toHaveLength(2);
    expect(result.blocked).toHaveLength(0);
  });

  test('fully equal unpaired crypto trades preserve BTC tie order', () => {
    const result = run([
      { symbol: 'ETHUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90, score: 85 },
      { symbol: 'BTCUSDT', mode: 'pattern', side: 'LONG', openTime: 100, closeTime: 500, scorePercent: 90, score: 85 }
    ]);
    expect(result.selected[0].symbol).toBe('BTCUSDT');
    expect(result.selected).toHaveLength(2);
    expect(result.blocked).toHaveLength(0);
  });

  test('pair correlation lock releases only after closeTime, not at the exact boundary', () => {
    const result = run([
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 200, R: 1 },
      { symbol: 'GBPUSD', side: 'LONG', openTime: 200, closeTime: 300, R: 1 },
      { symbol: 'GBPUSD', side: 'LONG', openTime: 201, closeTime: 400, R: 1 }
    ]);
    expect(result.selected.map(t => t.openTime)).toEqual([100, 201]);
    expect(result.blocked[0].reason).toBe('correlation_group');
  });

  test('maximum five open trades and three per direction are enforced', () => {
    const symbols = ['EURUSD', 'AAPL', 'XAUUSD', 'US30', 'BTCUSDT', 'USDJPY'];
    const trades = symbols.map((symbol, i) => ({
      symbol, side: 'LONG', mode: 'pattern',
      openTime: 100, closeTime: 1000, scorePercent: 90 - i
    }));
    const result = run(trades);
    expect(result.selected.length).toBeLessThanOrEqual(5);
    expect(result.selected.filter(t => t.side === 'LONG').length).toBeLessThanOrEqual(3);
  });

  test('daily -3R breaker uses closed trades and Tehran calendar day', () => {
    const start = Date.parse('2026-01-01T00:00:00+03:30') / 1000;
    const result = run([
      { symbol: 'EURUSD', side: 'LONG', openTime: start, closeTime: start + 3600, R: -3 },
      { symbol: 'AAPL', side: 'LONG', openTime: start + 7200, closeTime: start + 9000, R: 1 },
      { symbol: 'MSFT', side: 'LONG', openTime: start + 86400, closeTime: start + 90000, R: 1 }
    ]);
    expect(result.selected.map(t => t.symbol)).toEqual(['EURUSD', 'MSFT']);
    expect(result.blocked[0].reason).toBe('daily_loss_limit');
  });

  test('legacy return shape remains an array', () => {
    const result = Backtest.applyPortfolioConstraints([
      { symbol: 'EURUSD', openTime: 100, closeTime: 500 }
    ]);
    expect(Array.isArray(result)).toBe(true);
  });
});


describe('Portfolio patch refinement regressions', () => {
  test('TEST warmup candles cannot open trades before evalStartSec', () => {
    const bars = makeTrendFixture();
    const baseline = Backtest.runBacktestOnSymbol('EURUSD', bars, [], [], {
      mode: 'pattern', h1: false, m15: false, pa: false, nc: false,
      rsi: false, adx: false, maxDistATR: 0,
      spreadPips: 0, commissionPips: 0, slippagePips: 0
    });

    const evalStartSec = bars[201].time;
    const guarded = Backtest.runBacktestOnSymbol('EURUSD', bars, [], [], {
      mode: 'pattern', h1: false, m15: false, pa: false, nc: false,
      rsi: false, adx: false, maxDistATR: 0,
      spreadPips: 0, commissionPips: 0, slippagePips: 0,
      entryStartTime: evalStartSec
    });

    expect(baseline.some(t => t.openTime < evalStartSec)).toBe(true);
    expect(guarded.every(t => t.openTime >= evalStartSec)).toBe(true);

    const boundary = Backtest.runBacktestOnSymbol('EURUSD', bars, [], [], {
      mode: 'pattern', h1: false, m15: false, pa: false, nc: false,
      rsi: false, adx: false, maxDistATR: 0,
      spreadPips: 0, commissionPips: 0, slippagePips: 0,
      entryStartTime: bars[200].time
    });
    expect(boundary.some(t => t.openTime === bars[200].time)).toBe(true);
  });

  test('maxPerCorrelationGroup blocks only the next member of an approved pair', () => {
    const result = Backtest.applyPortfolioConstraints([
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 500 },
      { symbol: 'GBPUSD', side: 'LONG', openTime: 100, closeTime: 500 },
      { symbol: 'AUDUSD', side: 'LONG', openTime: 100, closeTime: 500 }
    ], {
      returnDetails: true,
      maxOpenPositions: 5,
      maxPerCorrelationGroup: 1,
      maxPerDirection: 3,
      maxAssetClassesPerDirection: 2,
      maxDailyNetR: -3
    });

    expect(result.selected.map(t => t.symbol)).toEqual(['EURUSD', 'AUDUSD']);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0].reason).toBe('correlation_group');
  });

  test('five positions can be open and the sixth is blocked by the portfolio cap', () => {
    const trades = [
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'AUDNZD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'AAPL', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'XAUUSD', side: 'SHORT', openTime: 100, closeTime: 1000 },
      { symbol: 'US30', side: 'SHORT', openTime: 100, closeTime: 1000 },
      { symbol: 'BTCUSDT', side: 'SHORT', openTime: 100, closeTime: 1000 }
    ];
    const result = Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxOpenPositions: 5,
      maxPerCorrelationGroup: 1,
      maxPerDirection: 3,
      maxAssetClassesPerDirection: 3,
      maxDailyNetR: -3
    });

    expect(result.selected).toHaveLength(5);
    expect(result.blocked).toHaveLength(1);
    expect(trades.map(t => t.symbol)).toContain(result.blocked[0].trade.symbol);
    expect(result.blocked[0].reason).toBe('max_open_positions');
  });

  test('fourth trade in the same direction is blocked at the direction cap', () => {
    const result = Backtest.applyPortfolioConstraints([
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'AUDNZD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'AAPL', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'BTCUSDT', side: 'LONG', openTime: 100, closeTime: 1000 }
    ], {
      returnDetails: true,
      maxOpenPositions: 5,
      maxPerCorrelationGroup: 1,
      maxPerDirection: 3,
      maxAssetClassesPerDirection: 3,
      maxDailyNetR: -3
    });

    expect(result.selected).toHaveLength(3);
    expect(result.blocked[0].reason).toBe('max_per_direction');
  });

  test('third asset class in the same direction is allowed', () => {
    const result = Backtest.applyPortfolioConstraints([
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'AAPL', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'XAUUSD', side: 'LONG', openTime: 100, closeTime: 1000 }
    ], {
      returnDetails: true,
      maxOpenPositions: 5,
      maxPerCorrelationGroup: 1,
      maxPerDirection: 3,
      maxAssetClassesPerDirection: 2,
      maxDailyNetR: -3
    });

    expect(result.selected).toHaveLength(3);
    expect(result.blocked).toHaveLength(0);
  });
});


describe('Range structural stop and ATR-defined oneR', () => {
  test('accepts a structural Range stop independent of the 2R stop distance', () => {
    const risk = Backtest.getBacktestRisk({
      side: 'LONG', mode: 'range', entry: 100, sl: 96.5, oneR: 0.75
    }, { rAtrMult: 0.75 });
    expect(risk).toEqual({ riskDist: 3.5, oneR: 0.75 });
  });

  test('keeps the 2R distance validation for Trend', () => {
    const risk = Backtest.getBacktestRisk({
      side: 'LONG', mode: 'pattern', entry: 100, sl: 96.5, oneR: 0.75
    }, { rAtrMult: 0.75 });
    expect(risk).toBeNull();
  });
});


describe('Portfolio policy defaults', () => {
  test('defaults to five total open positions', () => {
    const trades = [
      'EURUSD', 'AUDNZD', 'AAPL',
      'XAUUSD', 'US30', 'BTCUSDT'
    ].map((symbol, i) => ({
      symbol,
      side: i < 3 ? 'LONG' : 'SHORT',
      openTime: 100,
      closeTime: 1000
    }));

    const result = Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxPerCorrelationGroup: 10,
      maxPerDirection: 10,
      maxAssetClassesPerDirection: 10
    });

    expect(result.selected).toHaveLength(5);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0].reason).toBe('max_open_positions');
  });

  test('defaults to three open positions per direction', () => {
    const trades = [
      'EURUSD', 'AUDNZD', 'AAPL', 'XAUUSD'
    ].map(symbol => ({
      symbol,
      side: 'LONG',
      openTime: 100,
      closeTime: 1000
    }));

    const result = Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxOpenPositions: 10,
      maxPerCorrelationGroup: 10,
      maxAssetClassesPerDirection: 10
    });

    expect(result.selected).toHaveLength(3);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0].reason).toBe('max_per_direction');
  });
});
