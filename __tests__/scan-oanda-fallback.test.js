const fs = require("fs");
const path = require("path");
const vm = require("vm");

function loadFallbackHarness() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "scan.js"), "utf8"
  );

  const normStart = source.indexOf("function normalizeClosedM5Bars(");
  const normEnd = source.indexOf(
    "\nfunction hasContinuousM5History", normStart
  );

  const onceStart = source.indexOf("async function once(");
  const fallbackStart = source.indexOf(
    "  try {\n    const oandaBars = await fetchOandaBarsForActive(STATE.active);",
    onceStart
  );
  const fallbackEnd = source.indexOf(
    "\n  touchActives(now", fallbackStart
  );

  if (
    normStart < 0 || normEnd < 0 ||
    fallbackStart < 0 || fallbackEnd < 0
  ) {
    throw new Error("Could not locate production fallback code");
  }

  const normalizer = source.slice(normStart, normEnd);
  const fallback = source.slice(fallbackStart, fallbackEnd);

  const context = {
    STATE: { active: { TEST: {} } },
    barMap: {},
    now: 1800000000,
    fetchOandaBarsForActive: jest.fn(),
    Map,
    Set,
    Number,
    String,
    Array,
    Math
  };

  vm.runInNewContext(
    normalizer +
      "\nasync function runFallback() {" +
      fallback +
      "\nreturn barMap;\n}" +
      "\nglobalThis.runFallback = runFallback;",
    context
  );

  return context;
}

const bar = (time, close = 101) => ({
  time,
  open: 100,
  high: 102,
  low: 99,
  close
});

describe("Stage A production OANDA active fallback", () => {
  const now = 1800000000;
  const t = now - 900;

  async function run(current, incoming) {
    const context = loadFallbackHarness();
    context.now = now;
    context.barMap.TEST = current;
    context.fetchOandaBarsForActive.mockResolvedValue({
      TEST: incoming
    });

    await context.runFallback();
    return context.barMap.TEST;
  }

  test("uses validated OANDA history when current history is empty", async () => {
    const result = await run([], [
      bar(t),
      bar(t + 300)
    ]);

    expect(result).toHaveLength(2);
    expect(result._src).toBe("oanda");
  });

  test("does not mix OANDA with OKX history", async () => {
    const current = [bar(t), bar(t + 300)];
    current._src = "okx";

    const result = await run(current, [
      bar(t),
      bar(t + 300),
      bar(t + 600)
    ]);

    expect(result).toHaveLength(2);
    expect(result._src).toBe("okx");
  });

  test("rejects conflicting OHLC at a shared timestamp", async () => {
    const current = [bar(t), bar(t + 300)];
    current._src = "oanda";

    const result = await run(current, [
      bar(t),
      bar(t + 300, 105),
      bar(t + 600)
    ]);

    expect(result).toHaveLength(2);
    expect(result[1].close).toBe(101);
  });

  test("appends only immediately contiguous M5 candles", async () => {
    const current = [bar(t), bar(t + 300)];
    current._src = "oanda";

    const result = await run(current, [
      bar(t),
      bar(t + 300),
      bar(t + 600)
    ]);

    expect(result).toHaveLength(3);
    expect(result[2].time).toBe(t + 600);
    expect(result._src).toBe("oanda");
  });

  test("rejects a gap before the first appended candle", async () => {
    const current = [bar(t), bar(t + 300)];
    current._src = "oanda";

    const result = await run(current, [
      bar(t),
      bar(t + 300),
      bar(t + 900)
    ]);

    expect(result).toHaveLength(2);
  });

  test("does not append older or non-advancing history", async () => {
    const current = [bar(t), bar(t + 300)];
    current._src = "oanda";

    const result = await run(current, [
      bar(t - 300),
      bar(t),
      bar(t + 300)
    ]);

    expect(result).toHaveLength(2);
  });

  test("uses only normalized closed candles for empty-history fallback", async () => {
    const result = await run([], [
      bar(t),
      bar(t + 300),
      bar(now)
    ]);

    expect(result).toHaveLength(2);
    expect(result.some(x => x.time === now)).toBe(false);
  });
});
