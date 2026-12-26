const scan = require("../scan.js");

describe("Stage A M5 cursor continuity", () => {
  const check = scan.__testHooks.hasContinuousM5History;
  const cursor = 1800000000;

  const bars = (...times) => times.map(time => ({ time }));

  test("test hook is available only through Jest", () => {
    expect(typeof check).toBe("function");
  });

  test.each([
    ["missing state", null, bars(cursor)],
    ["missing bars", { lastProcessedBarTime: cursor }, null],
    ["empty bars", { lastProcessedBarTime: cursor }, []],
    ["missing cursor", {}, bars(cursor)],
    ["null cursor", { lastProcessedBarTime: null }, bars(cursor)],
    ["empty cursor", { lastProcessedBarTime: "" }, bars(cursor)],
    ["zero cursor", { lastProcessedBarTime: 0 }, bars(cursor)],
    ["invalid cursor", { lastProcessedBarTime: "invalid" }, bars(cursor)],
    ["negative cursor", { lastProcessedBarTime: -300 }, bars(cursor)],
    ["unaligned cursor", { lastProcessedBarTime: cursor + 1 }, bars(cursor)]
  ])("rejects %s", (_name, state, history) => {
    expect(check(state, history)).toBe(false);
  });

  test("accepts continuous history containing the cursor", () => {
    expect(check(
      { lastProcessedBarTime: cursor },
      bars(cursor - 600, cursor - 300, cursor, cursor + 300)
    )).toBe(true);
  });

  test("accepts history beginning exactly one M5 candle after cursor", () => {
    expect(check(
      { lastProcessedBarTime: cursor },
      bars(cursor + 300, cursor + 600)
    )).toBe(true);
  });

  test.each([
    ["gap", bars(cursor - 300, cursor + 300)],
    ["duplicate", bars(cursor - 300, cursor, cursor)],
    ["descending", bars(cursor + 300, cursor)],
    ["invalid timestamp", bars(cursor, NaN)],
    ["unaligned timestamp", bars(cursor, cursor + 301)],
    ["non-positive timestamp", bars(0, 300)],
    ["skipped cursor candle", bars(cursor + 600, cursor + 900)],
    ["cursor absent from older history", bars(cursor - 900, cursor - 600)]
  ])("rejects %s history", (_name, history) => {
    expect(check(
      { lastProcessedBarTime: cursor },
      history
    )).toBe(false);
  });

  test("requires cursor candle when all supplied bars are at or before cursor", () => {
    expect(check(
      { lastProcessedBarTime: cursor },
      bars(cursor - 600, cursor - 300)
    )).toBe(false);
  });
});
