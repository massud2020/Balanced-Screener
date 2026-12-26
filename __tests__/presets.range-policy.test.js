const Presets = require('../presets.js');

describe('Range preset policy', () => {
  const entries = Object.entries(Presets.PRESETS);

  test('no configured Range ADX maximum exceeds 18', () => {
    for (const [name, preset] of entries) {
      if (preset.rangeAdxMax !== undefined) {
        expect({
          preset: name,
          rangeAdxMax: preset.rangeAdxMax
        }).toEqual(expect.objectContaining({
          rangeAdxMax: expect.any(Number)
        }));

        expect(preset.rangeAdxMax).toBeLessThanOrEqual(18);
      }
    }
  });

  test('RANGE_STRICT keeps its ADX maximum at 17', () => {
    expect(Presets.PRESETS.RANGE_STRICT.rangeAdxMax).toBe(17);
  });

  test('no preset contains Range-specific RSI fields', () => {
    for (const [name, preset] of entries) {
      expect(preset).not.toHaveProperty('rangeRsiL');
      expect(preset).not.toHaveProperty('rangeRsiS');
    }
  });

  test('getPreset returns the symbol-specific Range limit', () => {
    expect(Presets.getPreset('EURUSD').rangeAdxMax).toBe(18);
  });
});
