const fs = require("fs");
const path = require("path");
const vm = require("vm");

function loadNormalizer() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "scan.js"), "utf8"
  );

  const start = source.indexOf("function normalizeClosedM5Bars(");
  const end = source.indexOf("\nfunction hasContinuousM5History", start);

  if (start < 0 || end < 0) {
    throw new Error("Could not locate production normalizer");
  }

  const context = {};
  vm.runInNewContext(
    source.slice(start, end) +
      "\nglobalThis.normalize = normalizeClosedM5Bars;",
    context
  );
  return context.normalize;
}

describe("Stage A production M5 normalization", () => {
  const normalize = loadNormalizer();
  const now = 1800000000;

  const bar = (time, values = {}) => ({
    time,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    ...values
  });

  test("sorts valid closed candles and normalizes numeric fields", () => {
    const result = normalize([
      bar(now - 300, { open: "100" }),
      bar(now - 900),
      bar(now - 600)
    ], now);

    expect(result).toHaveLength(3);
    expect(result.map(x => x.time)).toEqual([
      now - 900, now - 600, now - 300
    ]);
    expect(typeof result[0].open).toBe("number");
  });

  test("accepts tuple candles", () => {
    const result = normalize([
      [now - 300, "100", "102", "99", "101"]
    ], now);

    expect(result).toHaveLength(1);
    expect(result[0].close).toBe(101);
  });

  test("excludes a forming candle", () => {
    const result = normalize([
      bar(now - 300),
      bar(now)
    ], now);

    expect(result).toHaveLength(1);
    expect(result[0].time).toBe(now - 300);
  });

  test.each([
    ["off-grid timestamp", bar(now - 301)],
    ["future timestamp", bar(now + 300)],
    ["zero timestamp", bar(0)],
    ["non-numeric timestamp", bar("invalid")]
  ])("rejects %s", (_name, invalid) => {
    expect(normalize([bar(now - 600), invalid], now)).toEqual([]);
  });

  test.each([
    ["non-positive open", { open: 0 }],
    ["non-positive close", { close: -1 }],
    ["high below open", { high: 99 }],
    ["low above close", { low: 102 }],
    ["non-numeric OHLC", { close: "invalid" }]
  ])("rejects invalid OHLC: %s", (_name, values) => {
    expect(normalize([
      bar(now - 600),
      bar(now - 300, values)
    ], now)).toEqual([]);
  });

  test("rejects duplicate timestamps", () => {
    expect(normalize([
      bar(now - 600),
      bar(now - 600)
    ], now)).toEqual([]);
  });

  test("rejects non-array input and invalid now", () => {
    expect(normalize(null, now)).toEqual([]);
    expect(normalize([], "invalid")).toEqual([]);
  });
});
