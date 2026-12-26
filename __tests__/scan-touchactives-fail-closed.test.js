const scan = require("../scan.js");
const TradePolicy = require("../trade-policy.js");

describe("Stage A touchActives fail-closed integration", () => {
  const now = 1800000000;
  const cursor = now - 900;
  const resolveSpy = jest.spyOn(TradePolicy, "resolveTrade");

  const activeTrade = () => ({
    side: "LONG",
    entry: 100,
    sl: 98,
    currentSl: 99,
    movedToBE: false,
    trailingActive: false,
    currentR: 0.5,
    peakPrice: 101,
    peakFav: 1,
    lastProcessedBarTime: cursor,
    mode: "pattern",
    time: cursor - 600,
    bt: cursor - 600
  });

  const bars = (...times) => times.map(time => ({
    time,
    open: 100,
    high: 101,
    low: 99,
    close: 100
  }));

  beforeEach(() => {
    scan.setState({ active: {}, sent: {}, alerts: {}, rangePending: {} });
    resolveSpy.mockReset();
  });

  afterEach(() => {
    scan.setState({ active: {}, sent: {}, alerts: {}, rangePending: {} });
    resolveSpy.mockReset();
  });

  afterAll(() => {
    resolveSpy.mockRestore();
  });

  test.each([
    ["missing cursor", trade => { delete trade.lastProcessedBarTime; },
      bars(cursor, cursor + 300)],
    ["invalid cursor", trade => { trade.lastProcessedBarTime = "bad"; },
      bars(cursor, cursor + 300)],
    ["gap", null, bars(cursor - 300, cursor + 300)],
    ["duplicate", null, bars(cursor - 300, cursor, cursor)],
    ["descending", null, bars(cursor + 300, cursor)],
    ["cursor absent", null, bars(cursor + 600, cursor + 900)]
  ])("preserves active trade on %s history", (_name, mutate, history) => {
    const trade = activeTrade();
    if (mutate) mutate(trade);

    const before = JSON.parse(JSON.stringify(trade));

    scan.setState({
      active: { TEST: trade },
      sent: { marker: true }
    });

    scan.__testHooks.touchActivesForTest(
      now,
      { TEST: history },
      []
    );

    const state = scan.getState();

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(state.active.TEST).toEqual(before);
    expect(state.active.TEST.currentSl).toBe(before.currentSl);
    expect(state.active.TEST.lastProcessedBarTime)
      .toBe(before.lastProcessedBarTime);
    expect(state.sent).toEqual({ marker: true });
  });

  test("valid continuous history reaches TradePolicy", () => {
    scan.setState({
      active: { TEST: activeTrade() },
      sent: {}
    });

    resolveSpy.mockReturnValue({
      status: "open",
      currentSl: 99,
      lastProcessedBarTime: cursor + 300,
      movedToBE: false,
      trailingActive: false
    });

    scan.__testHooks.touchActivesForTest(
      now,
      { TEST: bars(cursor - 300, cursor, cursor + 300) },
      []
    );

    expect(resolveSpy).toHaveBeenCalledTimes(1);
  });
});
