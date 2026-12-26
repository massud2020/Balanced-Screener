const fs = require("fs");
const path = require("path");
const vm = require("vm");

function productionSource() {
  return fs.readFileSync(
    path.join(__dirname, "..", "scan.js"), "utf8"
  );
}

function loadProviderFunctions(J, fetchMock) {
  const source = productionSource();
  const start = source.indexOf("const okx = async");
  const end = source.indexOf(
    "async function fetchOandaBarsForActive", start
  );

  if (start < 0 || end < 0) {
    throw new Error("Could not locate production provider functions");
  }

  const context = {
    J,
    TOK: "test-token",
    ENV: "practice",
    fetch: fetchMock,
    AbortSignal,
    console: { log: jest.fn() },
    Date,
    Number,
    Math,
    isFinite
  };

  vm.runInNewContext(
    source.slice(start, end) +
      "\nglobalThis.api = { okx, oanda, yh, tf };",
    context
  );

  return context.api;
}

function loadCacheFunctions(tf) {
  const source = productionSource();
  const start = source.indexOf("const DC = new Map()");
  const loadStart = source.indexOf("async function loadCached", start);
  const open = source.indexOf("{", loadStart);

  if (start < 0 || loadStart < 0 || open < 0) {
    throw new Error("Could not locate production cache functions");
  }

  let depth = 0;
  let end = -1;

  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }

  if (end < 0) throw new Error("Could not parse loadCached body");

  const context = { tf, Map, String, Number, Math };
  vm.runInNewContext(
    source.slice(start, end) +
      "\nglobalThis.cacheApi = { DC, loadCached };",
    context
  );

  return context.cacheApi;
}


function loadActiveOandaFetchFunction(U, oanda, TOK = "test-token") {
  const source = productionSource();
  const start = source.indexOf(
    "async function fetchOandaBarsForActive"
  );
  const end = source.indexOf("\nconst DC = new Map()", start);

  if (start < 0 || end < 0) {
    throw new Error("Could not locate production active OANDA fetch function");
  }

  const context = { U, oanda, TOK, Map, Promise };
  vm.runInNewContext(
    source.slice(start, end) +
      "\nglobalThis.activeApi = { fetchOandaBarsForActive };",
    context
  );

  return context.activeApi.fetchOandaBarsForActive;
}

const oandaCandle = (time, complete = true) => ({
  time: new Date(time * 1000).toISOString(),
  complete,
  mid: { o: "100", h: "102", l: "99", c: "101" }
});

const okxCandle = (time, completed) => [
  String(time * 1000),
  "100", "102", "99", "101", "0", "0", "0",
  completed ? "1" : "0"
];

describe("Stage A production provider filters and provenance", () => {
  test("OANDA returns only complete candles", async () => {
    const J = jest.fn(async () => ({
      candles: [
        oandaCandle(1800000000, true),
        oandaCandle(1800000300, false),
        oandaCandle(1800000600, true)
      ]
    }));

    const api = loadProviderFunctions(J, jest.fn());
    const result = await api.oanda("EUR_USD", "M5");

    expect(result).toHaveLength(2);
    expect(result.every(x => x.close === 101)).toBe(true);
  });

  test("OKX returns only candles with completed flag", async () => {
    const J = jest.fn(async () => ({
      code: "0",
      data: [
        okxCandle(1800000000, false),
        okxCandle(1800000300, true)
      ]
    }));

    const api = loadProviderFunctions(J, jest.fn());
    const result = await api.okx("BTC-USDT", "5m");

    expect(result).toHaveLength(1);
    expect(result[0].time).toBe(1800000300);
  });

  test("tf records OANDA provenance", async () => {
    const candles = Array.from(
      { length: 60 },
      (_, i) => oandaCandle(1800000000 - i * 300)
    );

    const J = jest.fn(async () => ({ candles }));
    const api = loadProviderFunctions(J, jest.fn());

    const result = await api.tf(
      ["TEST", null, null, 2, "EUR_USD"], "5m"
    );

    expect(result.length).toBe(60);
    expect(result._src).toBe("oanda");
  });

  test("tf records OKX provenance after OANDA fallback", async () => {
    const J = jest.fn(async url => {
      if (url.includes("oanda")) return { candles: [] };
      return {
        code: "0",
        data: [okxCandle(1800000000, true)]
      };
    });

    const api = loadProviderFunctions(J, jest.fn());
    const result = await api.tf(
      ["TEST", "BTC-USDT", null, 2, "EUR_USD"], "5m"
    );

    expect(result).toHaveLength(1);
    expect(result._src).toBe("okx");
  });

  test("tf records Yahoo provenance when other providers are empty", async () => {
    const J = jest.fn(async () => ({
      candles: [],
      code: "0",
      data: []
    }));

    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            timestamp: [1800000000],
            indicators: {
              quote: [{
                open: [100],
                high: [102],
                low: [99],
                close: [101]
              }]
            }
          }]
        }
      })
    }));

    const api = loadProviderFunctions(J, fetchMock);
    const result = await api.tf(
      ["TEST", null, "TEST", 2, 0], "5m"
    );

    expect(result).toHaveLength(1);
    expect(result._src).toBe("yahoo");
  });

  test("loadCached persists and restores source provenance", async () => {
    const tf = jest.fn(async (_u, which) => {
      const bars = Array.from({ length: 60 }, (_, i) => ({
        time: 1800000000 - i * 300,
        open: 100,
        high: 102,
        low: 99,
        close: 101
      }));

      if (which === "5m") bars._src = "okx";
      return bars;
    });

    const cache = loadCacheFunctions(tf);
    const symbol = ["TEST", null, null, 2, 0];

    const [first] = await cache.loadCached(symbol, 1800000000);

    expect(first._src).toBe("okx");
    expect(cache.DC.get("TEST").aSrc).toBe("okx");

    const [second] = await cache.loadCached(symbol, 1800000010);

    expect(second._src).toBe("okx");
    expect(tf).toHaveBeenCalledTimes(3);
  });
});

test("fetchActiveOandaBars returns empty without token",async()=>{const oanda=jest.fn();const fetchActive=loadActiveOandaFetchFunction([],oanda,"");await expect(fetchActive({"1":true})).resolves.toEqual({});expect(oanda).not.toHaveBeenCalled();});

test("fetchActiveOandaBars fetches active instrument",async()=>{const bars=[{time:"2026-12-26T10:00:00Z"}],oanda=jest.fn().mockResolvedValue(bars),U=[["1",null,null,null,"EUR_USD"]],fetchActive=loadActiveOandaFetchFunction(U,oanda,"test-token");await expect(fetchActive({"1":true})).resolves.toEqual({"1":bars});expect(oanda).toHaveBeenCalledWith("EUR_USD","M5");});

test("fetchActiveOandaBars ignores unknown active id",async()=>{const oanda=jest.fn(),U=[["known",null,null,null,"EUR_USD"]],fetchActive=loadActiveOandaFetchFunction(U,oanda,"test-token");await expect(fetchActive({"unknown":true})).resolves.toEqual({});expect(oanda).not.toHaveBeenCalled();});
