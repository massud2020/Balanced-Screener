const {
  normalizeExecutableQuote,
  validateRangeExecutableEntry
} = require("../scan.js");

describe("Live Range executable quote validation", () => {
  const now = 1800000000;

  test("normalizes OANDA ISO timestamps", () => {
    const q = normalizeExecutableQuote({ bid: "1.1000", ask: "1.1002", time: new Date((now - 5) * 1000).toISOString() }, now);
    expect(q).not.toBeNull();
    expect(q.ageSec).toBeCloseTo(5);
  });

  test("normalizes OKX millisecond timestamps", () => {
    const q = normalizeExecutableQuote({ bid: "100", ask: "100.1", time: (now - 7) * 1000 }, now);
    expect(q).not.toBeNull();
    expect(q.time).toBe(now - 7);
    expect(q.ageSec).toBe(7);
  });

  test.each([
    ["stale", { bid: 100, ask: 100.1, time: now - 61 }],
    ["future", { bid: 100, ask: 100.1, time: now + 1 }],
    ["malformed time", { bid: 100, ask: 100.1, time: "not-a-time" }],
    ["invalid spread", { bid: 100.2, ask: 100.1, time: now }],
    ["non-positive price", { bid: 0, ask: 0.1, time: now }]
  ])("rejects %s quotes", (_label, quote) => {
    expect(normalizeExecutableQuote(quote, now)).toBeNull();
  });

  test("LONG uses Ask and SHORT uses Bid", () => {
    const long = validateRangeExecutableEntry("LONG", 99, 101, 1, { bid: 99.9, ask: 100.0 }, 0.28);
    const short = validateRangeExecutableEntry("SHORT", 101, 99, 1, { bid: 100.0, ask: 100.1 }, 0.28);
    expect(long).toMatchObject({ ok: true, entry: 100.0 });
    expect(short).toMatchObject({ ok: true, entry: 100.0 });
  });

  test.each([
    ["LONG stop on wrong side", "LONG", 101.1, { bid: 100.9, ask: 101.0 }],
    ["SHORT stop on wrong side", "SHORT", 99, { bid: 100.0, ask: 100.1 }]
  ])("rejects %s", (_label, side, sl, quote) => {
    expect(validateRangeExecutableEntry(side, sl, null, 1, quote, 0.28).reason)
      .toBe("invalid_stop_direction");
  });

  test("does not validate a fixed Bollinger target as an entry condition", () => {
    const long = validateRangeExecutableEntry("LONG", 99, 90, 1, { bid: 100.0, ask: 100.1 }, 0.28);
    const short = validateRangeExecutableEntry("SHORT", 101, 110, 1, { bid: 100.0, ask: 100.1 }, 0.28);
    expect(long.ok).toBe(true);
    expect(short.ok).toBe(true);
  });

  test("measures spreadR against fixed oneR, not structural stop distance", () => {
    const result = validateRangeExecutableEntry("LONG", 99.99, 101, 2, { bid: 100.0, ask: 100.2 }, 0.28);
    expect(result.ok).toBe(true);
    expect(result.spreadR).toBeCloseTo(0.1);
  });

  test("enforces the configured spreadR cap", () => {
    const result = validateRangeExecutableEntry("LONG", 99, 102, 1, { bid: 100, ask: 100.4 }, 0.28);
    expect(result).toMatchObject({ ok: false, reason: "spread_too_wide" });
    expect(result.spreadR).toBeCloseTo(0.4);
  });
});
