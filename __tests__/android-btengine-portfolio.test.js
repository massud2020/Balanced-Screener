const Backtest = require('../android/app/src/main/assets/public/btengine.js');

describe('Android portfolio policy', () => {
  test('allows five total open positions and blocks the sixth', () => {
    const trades = [
      'EURUSD', 'AUDNZD', 'AAPL', 'XAUUSD', 'US30', 'BTCUSDT'
    ].map((symbol, i) => ({
      symbol,
      side: i < 3 ? 'LONG' : 'SHORT',
      openTime: 100,
      closeTime: 1000
    }));

    const result = Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxPerDirection: 10,
      maxAssetClassesPerDirection: 10
    });

    expect(result.selected).toHaveLength(5);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0].reason).toBe('max_open_positions');
  });

  test('blocks the fourth position in the same direction', () => {
    const trades = [
      'FOO', 'BAR', 'BAZ', 'QUX'
    ].map(symbol => ({
      symbol,
      side: 'LONG',
      openTime: 100,
      closeTime: 1000
    }));

    const result = Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxOpenPositions: 10,
      maxAssetClassesPerDirection: 10
    });

    expect(result.selected).toHaveLength(3);
    expect(result.blocked[0].reason).toBe('max_per_direction');
  });

  test('allows a third asset class in the same direction', () => {
    const trades = [
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'AAPL', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'XAUUSD', side: 'LONG', openTime: 100, closeTime: 1000 }
    ];

    const result = Backtest.applyPortfolioConstraints(trades, {
      returnDetails: true,
      maxOpenPositions: 10,
      maxPerDirection: 10
    });

    expect(result.selected).toHaveLength(3);
    expect(result.blocked).toHaveLength(0);
  });

  test('blocks only the second member of an approved correlation pair', () => {
    const result = Backtest.applyPortfolioConstraints([
      { symbol: 'EURUSD', side: 'LONG', openTime: 100, closeTime: 1000 },
      { symbol: 'GBPUSD', side: 'LONG', openTime: 100, closeTime: 1000 }
    ], { returnDetails: true });

    expect(result.selected).toHaveLength(1);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0].reason).toBe('correlation_group');
  });
});
