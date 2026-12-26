// btengine.js — Unified Backtest Engine (Browser & Node) V6
(function (root, factory) {
    if (typeof define === 'function' && define.amd) { define(['./engine.js', './trade-policy.js'], factory); }
    else if (typeof module === 'object' && module.exports) { module.exports = factory(require('./engine.js'), require('./trade-policy.js')); }
    else { root.Backtest = factory(root.Engine, root.TradePolicy || (typeof TradePolicy !== "undefined" ? TradePolicy : null)); }
}(typeof self !== 'undefined' ? self : this, function (Engine, TradePolicy) {
    'use strict';
    if (!Engine) throw new Error("Engine.js required");
    if (!TradePolicy) throw new Error("trade-policy.js required");

    // 🛠 فیلتر تعطیلی بازار (کریپتو ۲۴/۷، فارکس از جمعه شب تا یکشنبه شب تعطیل)
    function isMarketOpen(timestampSec, symbol) {
        if (symbol.endsWith('USDT') || symbol.includes('BTC') || symbol.includes('ETH') || symbol.includes('SOL')) return true;
        const d = new Date(timestampSec * 1000);
        const day = d.getUTCDay();
        const hour = d.getUTCHours();
        if (day === 6) return false;
        if (day === 0 && hour < 21) return false;
        if (day === 5 && hour >= 21) return false;
        return true;
    }

    // Shared exit policy used by live scanner and historical simulation.
    function simulateTrade(side, entry, sl, tp1, tp2, futureCandles, costR, mode = "pattern", startTime = 0, opts = {}) {
        const state = TradePolicy.resolveTrade({
            side, entry, sl, mode, bars: futureCandles,
            startTime, maxHoldSec: opts.maxHoldSec || (18 * 3600), opts,
            now: futureCandles.length ? futureCandles[futureCandles.length - 1].time : startTime
        });
        if (state.status !== "closed") return null;
        const totalCostR = Math.max(0, Number(costR) || 0);
        const grossR = Number(state.R);

        if (!Number.isFinite(grossR)) {
            throw new Error("Invalid gross R from TradePolicy");
        }

        // Fixed cost is deducted exactly once.
        // Spread and BE slippage are not added to Net R separately.
        const spreadCostR = 0;
        const embeddedSlippageR = 0;
        const netR = grossR - totalCostR;

        return {
            ...state,
            grossR: +grossR.toFixed(4),
            spreadCostR: +spreadCostR.toFixed(4),
            embeddedSlippageR: +embeddedSlippageR.toFixed(4),
            totalCostR: +totalCostR.toFixed(4),
            netR: +netR.toFixed(4),
            result: netR > 0 ? "win" : (netR < 0 ? "loss" : "flat"),
            R: +netR.toFixed(4)
        };
    }

    function getBacktestRisk(result, opts = {}) {
        const side = result && result.side;
        if (side !== "LONG" && side !== "SHORT") return null;

        const entry = Number(result && result.entry);
        const sl = Number(result && (result.mode === "range"
            ? (result.structuralSl ?? result.sl)
            : result.sl));

        if (!Number.isFinite(entry) || !Number.isFinite(sl)) return null;

        // LONG stop must be below entry; SHORT stop must be above entry.
        if (side === "LONG" ? sl >= entry : sl <= entry) return null;

        const riskDist = Math.abs(entry - sl);
        if (!Number.isFinite(riskDist) || riskDist <= 0) return null;

        const configuredRAtr = Number(opts.rAtrMult);
        const hasExplicitRUnit = Number.isFinite(configuredRAtr) && configuredRAtr > 0;

        if (hasExplicitRUnit) {
            const oneR = Number(result && result.oneR);
            if (!Number.isFinite(oneR) || oneR <= 0) return null;

            if (result.mode !== "range") {
                const expectedRiskDist = 2 * oneR;
                const tolerance = Math.max(1e-10, Math.abs(expectedRiskDist) * 1e-8);
                if (Math.abs(riskDist - expectedRiskDist) > tolerance) return null;
            }

            return { riskDist, oneR };
        }

        // Preserve compatibility for legacy callers without an explicit R scenario.
        const suppliedOneR = Number(result && result.oneR);
        const oneR = Number.isFinite(suppliedOneR) && suppliedOneR > 0
            ? suppliedOneR
            : riskDist;

        return { riskDist, oneR };
    }

    function runBacktestOnSymbol(symbol, candlesM5, candlesM15, candlesH1, opts = {}) {
  const normalizedSymbol = String(symbol || "").toUpperCase();
        const trades = [];
        let openTrade = null;
        let rangePending = null;
        const entryStartTime = Number(opts.entryStartTime);
        let evaluationStarted = !(Number.isFinite(entryStartTime) && entryStartTime > 0);
        if (!Array.isArray(candlesM5) || candlesM5.length < 200) return trades;
        candlesM15 = Array.isArray(candlesM15) ? candlesM15 : [];
        candlesH1 = Array.isArray(candlesH1) ? candlesH1 : [];

        const signalIntervalSec = Number(opts.signalIntervalSec) > 0 ? Number(opts.signalIntervalSec) : 300;
        const maxSpreadR = Number(opts.maxSpreadR) > 0 ? Number(opts.maxSpreadR) : 0.28;

        // Work on SHALLOW COPIES so caller arrays are never destroyed.
        // Truncating .length on copies avoids O(n²) slice while keeping originals intact.
        const m5 = candlesM5.slice();
        const m15 = candlesM15.slice();
        const h1 = candlesH1.slice();
        const m5Full = m5.length;
        const m15Full = m15.length;
        const h1Full = h1.length;
        let i15 = 0, iH1 = 0;
        // A fresh cache per symbol backtest; never shared across runs.
        const indicatorCache = typeof Engine.createIndicatorCache === 'function'
            ? Engine.createIndicatorCache() : null;

        try {
        for (let i = 199; i < m5Full - 1; i++) {
        const curM5 = m5[i];
        const nextM5 = m5[i + 1];
        if (!curM5 || !nextM5 || !Number.isFinite(Number(curM5.time)) || !Number.isFinite(Number(nextM5.time))) {
          continue;
        }

        const decisionTime = Number(curM5.time) + signalIntervalSec;
        const executionTime = Number(nextM5.time);

        // Cheap gates first - no per-bar copies
        if (!isMarketOpen(executionTime, symbol)) continue;
        if (openTrade && decisionTime <= openTrade.closeTime) continue;
        if (openTrade) openTrade = null;

        // Advance higher-TF cursors (monotonic)
        while (i15 < m15Full && m15[i15] && Number.isFinite(Number(m15[i15].time)) && Number(m15[i15].time) <= decisionTime) i15++;
        while (iH1 < h1Full && h1[iH1] && Number.isFinite(Number(h1[iH1].time)) && Number(h1[iH1].time) <= decisionTime) iH1++;

        if (!evaluationStarted && executionTime >= entryStartTime) {
            rangePending = null;
            evaluationStarted = true;
        }

        const result = Engine.evaluate(
            symbol, m5, m15, h1,
            { ...opts, __useRangePending: true, __rangePending: rangePending },
            decisionTime,
            { m5: i + 1, m15: i15, h1: iH1 },
            indicatorCache
        );
        if (result && result.mode === "range") rangePending = result.pendingRange || null;
        else rangePending = null;
        if (!result || !result.side) continue;

        // Warmup candles may inform indicators, but cannot create trades
        // before the evaluation window begins.
        if (
            Number.isFinite(entryStartTime) &&
            entryStartTime > 0 &&
            executionTime < entryStartTime
        ) continue;

        const cryptoExecution = /USDT|BTC|ETH|SOL|CRYPTO/i.test(normalizedSymbol);

        const hasBidAskEntry =
          nextM5.bidOpen != null &&
          nextM5.askOpen != null &&
          Number.isFinite(Number(nextM5.bidOpen)) &&
          Number.isFinite(Number(nextM5.askOpen)) &&
          Number(nextM5.bidOpen) <= Number(nextM5.askOpen);

        // Crypto uses its single SPOT price stream.
        // LONG enters at ASK; SHORT enters at BID.
        const nextOpen = cryptoExecution
          ? Number(nextM5.open)
          : (result.side === "LONG"
              ? Number(nextM5.askOpen)
              : Number(nextM5.bidOpen));

        const risk = getBacktestRisk(result, opts);
        if (
          !risk ||
          !Number.isFinite(nextOpen) ||
          (!cryptoExecution && !hasBidAskEntry)
        ) continue;

        const { riskDist, oneR } = risk;

        // Preserve executable BID/ASK data in the final trade record.
        // Crypto uses a single SPOT stream, so quote fields remain null.
        const bidOpen = cryptoExecution ? null : Number(nextM5.bidOpen);
        const askOpen = cryptoExecution ? null : Number(nextM5.askOpen);
        const actualSpread = cryptoExecution ? null : askOpen - bidOpen;
        const actualSpreadR = cryptoExecution ? null : actualSpread / oneR;

        // Spread is a quality gate, not an additional R cost.
        if (!cryptoExecution) {
          if (
            !Number.isFinite(actualSpreadR) ||
            actualSpread < 0 ||
            actualSpreadR > maxSpreadR
          ) continue;
        }

        const direction = result.side === "LONG" ? 1 : -1;
        const isRangeTrade = result.mode === "range";
        const executionSl = isRangeTrade
          ? Number(result.structuralSl ?? result.sl)
          : nextOpen - direction * riskDist;
        const executionTp1 = isRangeTrade
          ? null
          : nextOpen + direction * oneR * (Number(result.tp1R) > 0 ? Number(result.tp1R) : 2.0);
        const executionTp2 = isRangeTrade
          ? null
          : nextOpen + direction * oneR * (Number(result.tp2R) > 0 ? Number(result.tp2R) : 4.0);
        const targetSideOpen = isRangeTrade && !cryptoExecution
          ? (result.side === "LONG" ? Number(nextM5.bidOpen) : Number(nextM5.askOpen))
          : nextOpen;
        const invalidRangeEntry = isRangeTrade && (
          !Number.isFinite(executionSl) ||
          !Number.isFinite(targetSideOpen) ||
          (result.side === "LONG" ? executionSl >= nextOpen : executionSl <= nextOpen)
        );
        if (invalidRangeEntry) continue;
        const executionResult = {
          ...result, entry: nextOpen, sl: executionSl,
          structuralSl: isRangeTrade ? Number(result.structuralSl ?? result.sl) : (result.structuralSl ?? null),
          tp: null,
          tp1: null,
          tp2: isRangeTrade ? null : executionTp2,
          openTime: executionTime,
          bidOpen,
          askOpen,
          actualSpread,
          actualSpreadR
        };


        // Fixed execution cost: exactly 0.20R, deducted once in simulateTrade.
        const costR = 0.20;
        const from = Math.max(0, i - 100);
        const to = Math.min(m5Full, i + 501);
        const futureCandles = m5.slice(from, to);
        if (!futureCandles.length) break;

        const tradeOpts = {
          ...opts,
          exitMode: opts.exitMode ?? opts.exitMethod,
          oneR,
          initialAtr: executionResult.atr,
          entrySpreadPrice: actualSpread,
          ...(isRangeTrade ? { rangeBbPeriod: 20 } : {}),
        };
        const outcome = simulateTrade(
          executionResult.side, executionResult.entry, executionResult.sl, executionResult.tp1,
          executionResult.tp2, futureCandles, costR,
          executionResult.mode || opts.mode || "pattern", executionTime, tradeOpts
        );
        if (!outcome) break;

        openTrade = { ...executionResult, ...outcome, symbol, openTime: executionTime, costR };
        trades.push(openTrade);
      }
    } catch (err) {
      // Keep backtest alive on single-bar engine errors
      if (typeof console !== "undefined" && console.error) console.error("btengine", err && err.message ? err.message : err);
    }
        return trades;
    }

    function calculateStats(trades) {
        if (!trades || !trades.length) return { total: 0, wins: 0, losses: 0, flats: 0, winRate: 0, netR: 0, pf: 0, maxDD: 0, maxDDUnit: "R" };
        const sortedTrades = [...trades].sort((a, b) => a.closeTime - b.closeTime);
        let wins = 0, losses = 0, flats = 0, netR = 0, grossProfit = 0, grossLoss = 0;
        let peakR = 0, maxDD = 0, currentR = 0;

        sortedTrades.forEach(t => {
            const r = Number(t.R || 0);
            netR += r;
            currentR += r;
            if (r > 0) { wins++; grossProfit += r; }
            else if (r < 0) { losses++; grossLoss += Math.abs(r); }
            else { flats++; }
            if (currentR > peakR) peakR = currentR;
            const dd = peakR - currentR;
            if (dd > maxDD) maxDD = dd;
        });

        const total = wins + losses + flats;
        const winRate = total > 0 ? (wins / total) * 100 : 0;
        const pf = grossLoss > 0 ? (grossProfit / grossLoss) : (grossProfit > 0 ? Infinity : 0);

        return { total, wins, losses, flats, winRate: +winRate.toFixed(1), netR: +netR.toFixed(2), pf: +pf.toFixed(2), maxDD: +maxDD.toFixed(2), maxDDUnit: "R" };
    }

    function applyPortfolioConstraints(trades, options = {}) {
        const maxOpenPositions = Number.isInteger(options.maxOpenPositions) && options.maxOpenPositions > 0 ? options.maxOpenPositions : 5;
        const maxPerCorrelationGroup = Number.isInteger(options.maxPerCorrelationGroup) && options.maxPerCorrelationGroup > 0 ? options.maxPerCorrelationGroup : 1;
        const maxPerDirection = Number.isInteger(options.maxPerDirection) && options.maxPerDirection > 0 ? options.maxPerDirection : 3;
        const maxDailyNetR = Number.isFinite(Number(options.maxDailyNetR)) ? Number(options.maxDailyNetR) : -3;
        const timeZone = options.timeZone || "Asia/Tehran";
        const selected = [];
        const blocked = [];
        const active = [];

        const dayKey = (timestamp) => {
            const parts = new Intl.DateTimeFormat("en-CA", {
                timeZone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit"
            }).formatToParts(new Date(Number(timestamp) * 1000));
            const values = {};
            for (const part of parts) values[part.type] = part.value;
            return values.year + "-" + values.month + "-" + values.day;
        };

        const directionOf = (trade) => {
            const side = String(trade.side || trade.dir || "").toUpperCase();
            return side === "LONG" || side === "BUY" ? "LONG" :
                side === "SHORT" || side === "SELL" ? "SHORT" : "UNKNOWN";
        };

        const modeRank = (trade) => {
            const mode = String(trade.mode || trade.pattern || "").toLowerCase();
            return mode === "pattern" || mode === "trend" ? 0 :
                mode === "range" ? 1 : 2;
        };

        const rawScore = (trade) => {
            const value = Number(trade.score ?? trade.pass ?? 0);
            return Number.isFinite(value) ? value : 0;
        };

        const compareSameTime = (a, b) =>
            (Number(b.scorePercent) || 0) - (Number(a.scorePercent) || 0) ||
            modeRank(a) - modeRank(b) ||
            rawScore(b) - rawScore(a) ||
            (String(a.symbol).toUpperCase() === "BTCUSDT" ? -1 : 0) -
                (String(b.symbol).toUpperCase() === "BTCUSDT" ? -1 : 0);

        const indexed = (trades || []).map((trade, index) => ({ trade, index }));
        indexed.sort((a, b) => {
            const timeDiff = (Number(a.trade.openTime) || 0) - (Number(b.trade.openTime) || 0);
            return timeDiff || compareSameTime(a.trade, b.trade) || a.index - b.index;
        });

        for (const item of indexed) {
            const trade = item.trade;
            const openTime = Number(trade.openTime) || 0;

            for (let i = active.length - 1; i >= 0; i--) {
                if (Number(active[i].closeTime) < openTime) active.splice(i, 1);
            }

            const day = dayKey(openTime);
            const closedToday = selected.filter(t =>
                Number(t.closeTime) <= openTime &&
                dayKey(Number(t.closeTime)) === day
            );
            const dailyNetR = closedToday.reduce((sum, t) => sum + (Number(t.R) || 0), 0);

            const groups = Engine.getCorrelationGroups
                ? Engine.getCorrelationGroups(trade.symbol) : [];
            const sameSymbol = active.some(t => t.symbol === trade.symbol);
            const sameGroup = groups.some(group => {
                const groupCount = active.filter(t => {
                    const otherGroups = Engine.getCorrelationGroups
                        ? Engine.getCorrelationGroups(t.symbol) : [];
                    return otherGroups.includes(group);
                }).length;
                return groupCount >= maxPerCorrelationGroup;
            });

            const direction = directionOf(trade);
            const sameDirection = active.filter(t => directionOf(t) === direction);

            let reason = null;
            if (dailyNetR <= maxDailyNetR) reason = "daily_loss_limit";
            else if (sameSymbol) reason = "same_symbol";
            else if (sameGroup) reason = "correlation_group";
            else if (active.length >= maxOpenPositions) reason = "max_open_positions";
            else if (sameDirection.length >= maxPerDirection) reason = "max_per_direction";

            if (reason) {
                blocked.push({ trade, reason, dailyNetR });
                continue;
            }

            selected.push(trade);
            active.push(trade);
        }

        return options.returnDetails === true
            ? { selected, blocked }
            : selected;
    }

    return { runBacktestOnSymbol, calculateStats, isMarketOpen, simulateTrade, applyPortfolioConstraints, getBacktestRisk };
}));
