const Backtest = require('../www/btengine.js');

describe('WWW portfolio policy defaults', () => {
  test('defaults to five total open positions', () => {
    const symbols = [
      'EURUSD', 'AUDNZD', 'GBPUSD',
      'USDCHF', 'USDCAD', 'NZDUSD'
    ];

    const trades = symbols.map((symbol, i) => ({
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
      'EURUSD', 'AUDNZD', 'GBPUSD', 'USDCHF'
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
