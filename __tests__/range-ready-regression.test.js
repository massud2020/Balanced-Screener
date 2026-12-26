const fs = require("fs");
const path = require("path");

describe("Range Ready histKey regression guard", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "scan.js"),
    "utf8"
  );

  const start = source.indexOf("for (const row of allRows) {");
  const end = source.indexOf(
    "STATE.sent[lockKey] = tradeNow;",
    start
  );

  test("execution block declares histKey with let before reassignment", () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const block = source.slice(start, end);

    const declaration = block.indexOf(
      'let histKey = row._histKey || (row.id + "|" + row.side + "|" + dayKey(now));'
    );

    const reassignment = block.indexOf(
      "histKey = `${row.id}|${row.side}|${dayKey(tradeNow)}`;"
    );

    expect(declaration).toBeGreaterThanOrEqual(0);
    expect(reassignment).toBeGreaterThan(declaration);
    expect(block).not.toMatch(/const\s+histKey\s*=/);
  });
});
