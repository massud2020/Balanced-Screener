const fs = require("fs");
const path = require("path");

describe("Range Ready portfolio filter fail-closed regression guard", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "scan.js"),
    "utf8"
  );

  const filterStart = source.indexOf("let entryFilterError = null;");
  const nextStage = source.indexOf(
    "const MAX_NEW_PER_SCAN = 3",
    filterStart
  );

  const block =
    filterStart >= 0 && nextStage > filterStart
      ? source.slice(filterStart, nextStage)
      : "";

  const dailyStart = block.indexOf("let dailyNetR = 0;");
  const dailyEnd = block.indexOf(
    "const circuitDaily =",
    dailyStart
  );

  const dailyBlock =
    dailyStart >= 0 && dailyEnd > dailyStart
      ? block.slice(dailyStart, dailyEnd)
      : "";

  const outerCatch = block.match(
    /catch\s*\(\s*e\s*\)\s*\{([\s\S]*?)\}\s*$/
  );

  const executionStart = source.indexOf(
    "for (const row of allRows)",
    nextStage
  );

  const executionEnd = source.indexOf(
    "processAlerts(now)",
    executionStart
  );

  const executionBlock =
    executionStart >= 0 && executionEnd > executionStart
      ? source.slice(executionStart, executionEnd)
      : "";

  test("portfolio filter block exists and ends before order execution", () => {
    expect(filterStart).toBeGreaterThanOrEqual(0);
    expect(nextStage).toBeGreaterThan(filterStart);
    expect(block).toContain("filterCorrelated(candidates)");
  });

  test("missing correlation filter causes an error inside the protected block", () => {
    expect(block).toMatch(
      /typeof filterCorrelated !== "function"/
    );
    expect(block).toMatch(
      /throw new Error\("filterCorrelated is unavailable"\)/
    );
  });

  test("Daily Circuit Breaker errors propagate to the outer catch", () => {
    expect(dailyStart).toBeGreaterThanOrEqual(0);
    expect(dailyEnd).toBeGreaterThan(dailyStart);
    expect(dailyBlock).toContain("history");
    expect(dailyBlock).not.toMatch(/catch\s*\(/);
  });

  test("outer catch records the error and activates fail-closed state", () => {
    expect(outerCatch).not.toBeNull();

    const body = outerCatch ? outerCatch[1] : "";

    expect(body).toMatch(/entryFilterError\s*=\s*e/);
    expect(body).toMatch(
      /console\.error\("\[FAIL-CLOSED\] Portfolio\/Circuit Breaker error:"/
    );
    expect(body.trim()).not.toBe("");
  });

  test("new order execution is skipped after a filter error", () => {
    expect(executionStart).toBeGreaterThanOrEqual(0);
    expect(executionEnd).toBeGreaterThan(executionStart);

    const guard = executionBlock.indexOf(
      "if (entryFilterError) continue;"
    );
    const normalGuard = executionBlock.indexOf(
      "if (!row || !row.side || !row._pendingNotify) continue;"
    );

    expect(guard).toBeGreaterThanOrEqual(0);
    expect(normalGuard).toBeGreaterThan(guard);
  });

  test("error handling does not delete Range Ready pending state", () => {
    expect(block).not.toMatch(/delete\s+STATE\.rangePending/);
  });

  test("open-position management remains before the filter block", () => {
    const management = source.indexOf(
      "touchActives(now, barMap, history)"
    );

    expect(management).toBeGreaterThanOrEqual(0);
    expect(management).toBeLessThan(filterStart);
  });

  test("alerts and state persistence remain after order execution", () => {
    expect(source.indexOf("processAlerts(now)", executionEnd))
      .toBeGreaterThanOrEqual(executionEnd);

    expect(source.indexOf("persistData(allRows, dailyIncompleteCount)", executionEnd))
      .toBeGreaterThan(executionEnd);

    expect(source.indexOf('atomicWriteJson(path.resolve("history.json")', executionEnd))
      .toBeGreaterThan(executionEnd);
  });
});
