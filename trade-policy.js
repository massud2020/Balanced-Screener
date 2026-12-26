// trade-policy.js — deterministic exit policy with real Bid/Ask spread support.
const TradePolicy = (() => {

function calcSMA(vals, period = 20) {
  const out = new Array(vals.length).fill(null);
  if (!Array.isArray(vals) || !Number.isInteger(period) || period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    const value = Number(vals[i]);
    if (!Number.isFinite(value)) {
      sum = 0;
      continue;
    }
    sum += value;
    if (i >= period) sum -= Number(vals[i - period]);
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function calcEMA(vals, period) {
  const out = new Array(vals.length).fill(null);
  if (!Array.isArray(vals) || !vals.length || period <= 0) return out;
  const k = 2 / (period + 1);
  let ema = null;
  for (let i = 0; i < vals.length; i++) {
    const v = Number(vals[i]);
    if (!Number.isFinite(v)) continue;
    ema = ema === null ? v : (v - ema) * k + ema;
    out[i] = ema;
  }
  return out;
}

function parseChandelierMult(modeStr, opts = {}) {
  if (Number.isFinite(Number(opts.chandelierMult)) && Number(opts.chandelierMult) > 0) {
    return Number(opts.chandelierMult);
  }
  const m = String(modeStr || "").match(/^CHANDELIER_(\d+(?:_\d+)?)$/i);
  if (!m) return null;
  return Number(m[1].replace("_", "."));
}

function calcRSI(closes, period = 14) {
        const out = new Array(closes.length).fill(null);
        if (closes.length <= period) return out;
        let avgGain = 0, avgLoss = 0;
        for (let i = 1; i <= period; i++) {
            const diff = closes[i] - closes[i - 1];
            if (diff > 0) avgGain += diff;
            else avgLoss += -diff;
        }
        avgGain /= period; avgLoss /= period;
        const value = () => (avgGain === 0 && avgLoss === 0) ? 50 : (avgLoss === 0 ? 100 : (avgGain === 0 ? 0 : 100 - (100 / (1 + avgGain / avgLoss))));
        out[period] = value();
        for (let i = period + 1; i < closes.length; i++) {
            const diff = closes[i] - closes[i - 1];
            avgGain = (avgGain * (period - 1) + Math.max(0, diff)) / period;
            avgLoss = (avgLoss * (period - 1) + Math.max(0, -diff)) / period;
            out[i] = value();
        }
        return out;
    }

    function calcAtrSeries(bars, period = 14, initialAtr = null, previousClose = null) {
        const out = new Array(bars.length).fill(null);
        if (!bars.length) return out;
        let prevAtr = Number(initialAtr) > 0 ? Number(initialAtr) : null;
        let prevClose = previousClose != null && Number.isFinite(Number(previousClose)) ? Number(previousClose) : null;
        let seed = [];
        for (let i = 0; i < bars.length; i++) {
            const bar = bars[i];
            const tr = prevClose == null
                ? Math.max(0, bar.high - bar.low)
                : Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose));
            if (prevAtr == null) {
                seed.push(tr);
                if (seed.length < period) out[i] = seed.reduce((a, b) => a + b, 0) / seed.length;
                else if (seed.length === period) { prevAtr = seed.reduce((a, b) => a + b, 0) / period; out[i] = prevAtr; }
                else { prevAtr = ((prevAtr * (period - 1)) + tr) / period; out[i] = prevAtr; }
            } else {
                prevAtr = ((prevAtr * (period - 1)) + tr) / period;
                out[i] = prevAtr;
            }
            prevClose = bar.close;
        }
        return out;
    }

    function checkDivergence(bars, rsiArr, isLong, lookback = 15, minPivotTime = null, closedLength = bars.length) {
        if (!Array.isArray(bars) || !Array.isArray(rsiArr)) return false;
        const len = Math.min(closedLength, bars.length, rsiArr.length);
        if (!Number.isInteger(len) || len < 5) return false;

        // A pivot requires two candles on each side.
        // The second right-side candle must already be fully closed.
        const start = Math.max(2, len - lookback);
        const peaks = [], troughs = [];

        for (let i = start; i <= len - 3; i++) {
            // Pre-entry bars remain available for RSI warm-up,
            // but a pivot's central candle must form after entry.
            const pivotAfterEntry =
                minPivotTime == null ||
                !Number.isFinite(Number(minPivotTime)) ||
                Number(bars[i].time) > Number(minPivotTime);

            if (
                pivotAfterEntry &&
                bars[i].high > bars[i - 1].high &&
                bars[i].high > bars[i - 2].high &&
                bars[i].high > bars[i + 1].high &&
                bars[i].high > bars[i + 2].high
            ) peaks.push(i);

            if (
                pivotAfterEntry &&
                bars[i].low < bars[i - 1].low &&
                bars[i].low < bars[i - 2].low &&
                bars[i].low < bars[i + 1].low &&
                bars[i].low < bars[i + 2].low
            ) troughs.push(i);
        }

        if (isLong && peaks.length >= 2) {
            const p1 = peaks[peaks.length - 2];
            const p2 = peaks[peaks.length - 1];

            if (
                Number.isFinite(rsiArr[p1]) &&
                Number.isFinite(rsiArr[p2]) &&
                bars[p2].high > bars[p1].high &&
                rsiArr[p2] < rsiArr[p1] &&
                rsiArr[p1] > 65
            ) return true;
        }

        if (!isLong && troughs.length >= 2) {
            const t1 = troughs[troughs.length - 2];
            const t2 = troughs[troughs.length - 1];

            if (
                Number.isFinite(rsiArr[t1]) &&
                Number.isFinite(rsiArr[t2]) &&
                bars[t2].low < bars[t1].low &&
                rsiArr[t2] > rsiArr[t1] &&
                rsiArr[t1] < 35
            ) return true;
        }

        return false;
    }

    function resolveTrade({ side, entry, sl, mode, bars, startTime = 0, maxHoldSec, opts = {} }) {
        if (side !== "LONG" && side !== "SHORT") {
            return { status: "invalid", reason: "invalid_side" };
        }

        const numericEntry = Number(entry);
        const numericSl = Number(sl);

        if (!Number.isFinite(numericEntry) || !Number.isFinite(numericSl) || numericEntry === numericSl) {
            return { status: "invalid", reason: "invalid_entry_or_stop" };
        }

        if ((side === "LONG" && numericSl >= numericEntry) ||
            (side === "SHORT" && numericSl <= numericEntry)) {
            return { status: "invalid", reason: "invalid_stop_direction" };
        }

        entry = numericEntry;
        sl = numericSl;

        const isRangeMode = mode === "range";
        const rangeTarget = Number(opts.rangeTarget);
        const hasRangeTarget = Number.isFinite(rangeTarget) && rangeTarget > 0;
        const isLong = side === "LONG";
        const rawLastProcessedBarTime = opts.lastProcessedBarTime;
        let lastProcessedBarTime = rawLastProcessedBarTime == null
            ? NaN
            : Number(rawLastProcessedBarTime);
        if (!Number.isFinite(lastProcessedBarTime) || lastProcessedBarTime <= 0) {
            lastProcessedBarTime = NaN;
        }
        const hasProcessedCursor = Number.isFinite(lastProcessedBarTime);
        let currentSl = sl;
        // Persisted stop/peak state is trusted only when its matching candle
        // cursor exists. Legacy open trades without a cursor are reconstructed
        // from their retained candle history, avoiding stale-stop replay.
        const rawPersistedSl = hasProcessedCursor ? opts.currentSl : null;
        const persistedSl = rawPersistedSl == null ? NaN : Number(rawPersistedSl);
        let trailingActive = !isRangeMode && hasProcessedCursor && opts.trailingActive === true;
        const rawPeakPrice = hasProcessedCursor ? opts.peakPrice : null;
        let peakPrice = rawPeakPrice == null ? entry : Number(rawPeakPrice);
        if (!Number.isFinite(peakPrice) || (isLong ? peakPrice < entry : peakPrice > entry)) {
            peakPrice = entry;
        }
        if (!isRangeMode && Number.isFinite(persistedSl)) {
            const validPersistedSl = isLong
                ? persistedSl >= sl && (trailingActive ? persistedSl <= peakPrice : persistedSl <= entry)
                : persistedSl <= sl && (trailingActive ? persistedSl >= peakPrice : persistedSl >= entry);
            if (validPersistedSl) currentSl = persistedSl;
        }

        let movedToBE = !isRangeMode && hasProcessedCursor && (
            opts.movedToBE === true || (isLong ? currentSl >= entry : currentSl <= entry)
        );
        if (movedToBE) currentSl = isLong
            ? Math.max(currentSl, entry)
            : Math.min(currentSl, entry);

        if (!Array.isArray(bars) || bars.length === 0) {
            return {
                status: "open", currentSl, movedToBE, trailingActive, peakPrice,
                peakFav: hasProcessedCursor && Number.isFinite(Number(opts.peakFav)) ? Math.max(0, Number(opts.peakFav)) : 0,
                currentR: hasProcessedCursor && Number.isFinite(Number(opts.currentR)) ? Number(opts.currentR) : 0,
                lastProcessedBarTime: hasProcessedCursor ? lastProcessedBarTime : null
            };
        }

        const normalizedBars = [];

        for (const raw of bars) {
            if (!raw) continue;

            const time = Number(raw.time);
            const open = Number(raw.open == null ? raw.close : raw.open);
            const high = Number(raw.high);
            const low = Number(raw.low);
            const close = Number(raw.close);

            if (![time, open, high, low, close].every(Number.isFinite)) continue;

            if (high < low || open < low || open > high || close < low || close > high) {
                continue;
            }

            const quoteFields = [
                "bidOpen", "bidHigh", "bidLow", "bidClose",
                "askOpen", "askHigh", "askLow", "askClose"
            ];

            let quoteValid = true;

            for (const field of quoteFields) {
                if (raw[field] != null && !Number.isFinite(Number(raw[field]))) {
                    quoteValid = false;
                    break;
                }
            }

            if (!quoteValid) continue;

            for (const prefix of ["bid", "ask"]) {
                const qOpen = raw[prefix + "Open"];
                const qHigh = raw[prefix + "High"];
                const qLow = raw[prefix + "Low"];
                const qClose = raw[prefix + "Close"];

                if ([qOpen, qHigh, qLow, qClose].every(v => v != null)) {
                    const qo = Number(qOpen);
                    const qh = Number(qHigh);
                    const ql = Number(qLow);
                    const qc = Number(qClose);

                    if (qh < ql || qo < ql || qo > qh || qc < ql || qc > qh) {
                        quoteValid = false;
                        break;
                    }
                }
            }

            if (!quoteValid) continue;

            for (const field of ["Open", "High", "Low", "Close"]) {
                const bid = raw["bid" + field];
                const ask = raw["ask" + field];

                if (bid != null && ask != null && Number(bid) > Number(ask)) {
                    quoteValid = false;
                    break;
                }
            }

            if (!quoteValid) continue;

            const normalized = { ...raw, time, open, high, low, close };

            for (const field of quoteFields) {
                if (raw[field] != null) normalized[field] = Number(raw[field]);
            }

            normalizedBars.push(normalized);
        }

        if (normalizedBars.length === 0) {
            return { status: "invalid", reason: "invalid_bars" };
        }

        bars = normalizedBars;

    const trendExitEnabled = mode === 'trend' || mode === 'pattern';
        const risk = Math.abs(entry - sl);
        const configuredOneR = Number(opts.oneR);
        const oneR = Number.isFinite(configuredOneR) && configuredOneR > 0 ? configuredOneR : risk;
        const period = Math.max(2, Math.floor(Number(opts.atrPeriod) || 14));
        const closes = bars.map(b => b.close);
        const rsiArr = calcRSI(closes, 14);
        const atrArr = calcAtrSeries(bars, period, opts.initialAtr, opts.previousClose);
        const isRange = isRangeMode;
        const isTrend = mode === "trend" || mode === "pattern";
        // Shared TIME exit default for Trend and Range: 18 hours.
        const defaultMaxHold = 18 * 3600;
        const maxHold = Number(maxHoldSec) > 0 ? Number(maxHoldSec) : defaultMaxHold;
        const timeTarget =
            (Number.isFinite(Number(startTime)) ? Number(startTime) : 0) + maxHold;
        // Range exits against the latest fully closed M5 Bollinger Middle.
        // The current bar uses the Middle calculated from the preceding
        // fully closed candle, avoiding same-bar look-ahead.
        // Approved Trend/Pattern management: close-confirmed BE at +1.2R,
        // close-confirmed ATR trailing at +2R using the latest fully closed candle ATR.
        const beAtR = 1.2;
        const trailAfterR = 2.0;
        const trailAtrMult = 2.2;

        let peakFav = hasProcessedCursor && Number.isFinite(Number(opts.peakFav))
            ? Math.max(0, Number(opts.peakFav)) : 0;
        let currentR = hasProcessedCursor && Number.isFinite(Number(opts.currentR))
            ? Number(opts.currentR) : 0;
    const rawExitMode = opts.exitMode ?? opts.exitMethod;
    let exitMode = rawExitMode == null || String(rawExitMode).trim() === ""
      ? "RSI_DIV"
      : String(rawExitMode).trim().toUpperCase();

    if (exitMode.startsWith("CHANDELIER_")) {
      // Preserve support for the legacy CHANDELIER_2_5 naming form.
      const legacyMode = exitMode;
      exitMode = "CHANDELIER";
      if (opts.chandelierMult == null) {
        opts = { ...opts, chandelierMult: parseChandelierMult(legacyMode, {}) };
      }
    }

    if (!["EMA21", "EMA50", "RSI_DIV", "CHANDELIER"].includes(exitMode)) {
      return { status: "invalid", reason: "unsupported_exit_mode", exitMode };
    }

    const chandMult = parseChandelierMult(exitMode, opts);
    if (exitMode === "CHANDELIER" &&
        (!Number.isFinite(chandMult) || chandMult <= 0)) {
      return { status: "invalid", reason: "invalid_chandelier_multiplier" };
    }

    const ema21Arr = calcEMA(closes, 21);
    const ema50Arr = calcEMA(closes, 50);
    const atr22Arr = calcAtrSeries(
      bars,
      Number(opts.chandelierAtrPeriod) === 22 ? 22 : 22,
      opts.initialAtr,
      opts.previousClose
    );
    let chandLine = null;
    // Existing indicator arrays retain the full candle history, but execution
    // is strictly incremental: never retest a candle already processed by a
    // prior Live scan. Persisted state makes this survive process restarts.
    let entrySeen = Number.isFinite(lastProcessedBarTime);

    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (!bar || bar.time < startTime) continue;
      if (Number.isFinite(lastProcessedBarTime) && bar.time <= lastProcessedBarTime) continue;
      if (![bar.high, bar.low, bar.close, bar.time].every(Number.isFinite)) continue;

      const bidOpen = Number.isFinite(bar.bidOpen) ? bar.bidOpen : bar.open;
      const bidHigh = Number.isFinite(bar.bidHigh) ? bar.bidHigh : bar.high;
      const bidLow = Number.isFinite(bar.bidLow) ? bar.bidLow : bar.low;
      const bidClose = Number.isFinite(bar.bidClose) ? bar.bidClose : bar.close;

      const askOpen = Number.isFinite(bar.askOpen) ? bar.askOpen : bar.open;
      const askHigh = Number.isFinite(bar.askHigh) ? bar.askHigh : bar.high;
      const askLow = Number.isFinite(bar.askLow) ? bar.askLow : bar.low;
      const askClose = Number.isFinite(bar.askClose) ? bar.askClose : bar.close;

      // At the TIME boundary, any SL touch in this candle has priority.
      // A gap through the stop fills at the worse executable open.
      if (bar.time >= timeTarget) {
        const exitPrice = isLong ? bidOpen : askOpen;
        const stopTouched = isLong
          ? bidLow <= currentSl
          : askHigh >= currentSl;
        if (stopTouched) {
          const stopExit = isLong
            ? (exitPrice < currentSl ? exitPrice : currentSl)
            : (exitPrice > currentSl ? exitPrice : currentSl);
          const rVal = isLong
            ? (stopExit - entry) / oneR
            : (entry - stopExit) / oneR;
          return {
            status: 'closed',
            finalSl: currentSl,
            why: movedToBE ? 'BE' : 'SL',
            exit: stopExit,
            closeTime: bar.time,
            R: rVal,
            peakFav,
          };
        }

        const rVal = isLong
          ? (exitPrice - entry) / oneR
          : (entry - exitPrice) / oneR;
        return {
          status: 'closed',
          finalSl: currentSl,
          why: 'TIME',
          exit: exitPrice,
          closeTime: bar.time,
          R: rVal,
          peakFav,
        };
      }

      // Trend exit on confirmed RSI divergence from previous closed candle(s), at first available real price
      if (trendExitEnabled && entrySeen && i >= 1) {
        const prevIdx = i - 1;
        const prevCloseRef = isLong
          ? (Number.isFinite(bars[prevIdx].bidClose) ? bars[prevIdx].bidClose : bars[prevIdx].close)
          : (Number.isFinite(bars[prevIdx].askClose) ? bars[prevIdx].askClose : bars[prevIdx].close);
        const nextRealOpen = isLong ? bidOpen : askOpen;

        if (exitMode === "EMA21" || exitMode === "EMA50") {
          const emaArr = exitMode === "EMA21" ? ema21Arr : ema50Arr;
          const ev = emaArr[prevIdx];
          if (Number.isFinite(ev) && ((isLong && prevCloseRef < ev) || (!isLong && prevCloseRef > ev))) {
            const rVal = isLong ? (nextRealOpen - entry) / oneR : (entry - nextRealOpen) / oneR;
            return { status: "closed",
            finalSl: currentSl, why: exitMode, exit: nextRealOpen, closeTime: bar.time, R: rVal, peakFav };
          }
        } else if (exitMode === "CHANDELIER" && i >= 22) {
          let hi22 = -Infinity, lo22 = Infinity;
          for (let j = Math.max(0, prevIdx - 21); j <= prevIdx; j++) {
            const h = Number.isFinite(bars[j].high) ? bars[j].high : -Infinity;
            const l = Number.isFinite(bars[j].low) ? bars[j].low : Infinity;
            if (h > hi22) hi22 = h;
            if (l < lo22) lo22 = l;
          }
          const a22 = atr22Arr[prevIdx];
          if (Number.isFinite(a22) && Number.isFinite(hi22) && Number.isFinite(lo22)) {
            const rawLine = isLong ? (hi22 - chandMult * a22) : (lo22 + chandMult * a22);
            chandLine = chandLine === null
              ? rawLine
              : (isLong ? Math.max(chandLine, rawLine) : Math.min(chandLine, rawLine));
            if ((isLong && prevCloseRef < chandLine) || (!isLong && prevCloseRef > chandLine)) {
              const rVal = isLong ? (nextRealOpen - entry) / oneR : (entry - nextRealOpen) / oneR;
              return { status: "closed", finalSl: currentSl, why: exitMode, exit: nextRealOpen, closeTime: bar.time, R: rVal, peakFav };
            }
          }
        } else if (exitMode === "RSI_DIV" && i >= 2) {
          if (checkDivergence(bars, rsiArr, isLong, opts.divLookback || 15, startTime, i)) {
            const divExit = isLong ? bidOpen : askOpen;
            const divR = isLong ? (divExit - entry) / oneR : (entry - divExit) / oneR;
            return { status: "closed", finalSl: currentSl, why: "RSI_DIV", exit: divExit, closeTime: bar.time, R: divR, peakFav };
          }
        }
      }

      entrySeen = true;

      // Initial SL always has priority over an intrabar BE trigger.
      if (isLong && bidLow <= currentSl) {
        const exit = Number.isFinite(bidOpen) && bidOpen < currentSl ? bidOpen : currentSl;
        return {
          status: 'closed',
            finalSl: currentSl,
          why: movedToBE ? 'BE' : 'SL',
          exit,
          closeTime: bar.time,
          R: (exit - entry) / oneR,
          peakFav,
        };
      }

      if (!isLong && askHigh >= currentSl) {
        const exit = Number.isFinite(askOpen) && askOpen > currentSl ? askOpen : currentSl;
        return {
          status: 'closed',
            finalSl: currentSl,
          why: movedToBE ? 'BE' : 'SL',
          exit,
          closeTime: bar.time,
          R: (entry - exit) / oneR,
          peakFav,
        };
      }

      const favHigh = isLong ? bidHigh : askHigh;
      const favLow = isLong ? bidLow : askLow;
      const curFavR = isLong
        ? (favHigh - entry) / oneR
        : (entry - favLow) / oneR;

      if (curFavR > peakFav) peakFav = curFavR;
      if (isLong) peakPrice = Math.max(peakPrice, favHigh);
      else peakPrice = Math.min(peakPrice, favLow);

      const closeRef = isLong ? bidClose : askClose;
      currentR = isLong
        ? (closeRef - entry) / oneR
        : (entry - closeRef) / oneR;

      // Stops are checked before this close-based update above. Any new or
      // improved stop therefore becomes eligible only on the next candle.
      if (isTrend && !movedToBE && currentR >= beAtR) {
        currentSl = isLong ? Math.max(currentSl, entry) : Math.min(currentSl, entry);
        movedToBE = true;
      }

      if (isTrend && !trailingActive && currentR >= trailAfterR &&
          Number.isFinite(atrArr[i]) && atrArr[i] > 0) {
        trailingActive = true;
      }
      if (isTrend && trailingActive &&
          Number.isFinite(atrArr[i]) && atrArr[i] > 0) {
        const trailCandidate = isLong
          ? peakPrice - trailAtrMult * atrArr[i]
          : peakPrice + trailAtrMult * atrArr[i];
        currentSl = isLong
          ? Math.max(currentSl, trailCandidate)
          : Math.min(currentSl, trailCandidate);
      }


      if (isRange && i > 0 && hasRangeTarget) {
        const middle = rangeTarget;
        const touched = isLong ? bidHigh >= middle : askLow <= middle;
        if (touched) {
          const openAlreadyBeyond = isLong ? bidOpen >= middle : askOpen <= middle;
          const exit = openAlreadyBeyond
            ? (isLong ? bidOpen : askOpen)
            : middle;
          return {
            status: 'closed',
            finalSl: currentSl,
            why: 'RANGE_BB_MID',
            exit,
            closeTime: bar.time,
            R: isLong ? (exit - entry) / oneR : (entry - exit) / oneR,
            peakFav,
          };
        }
      }

      // Commit the candle cursor only after its management logic has completed.
      lastProcessedBarTime = bar.time;
    }

    return {
      status: 'open', currentSl, movedToBE, trailingActive, peakPrice,
      peakFav, currentR,
      lastProcessedBarTime: Number.isFinite(lastProcessedBarTime) ? lastProcessedBarTime : null
    };
  }

    return { resolveTrade, calcRSI, calcAtrSeries, checkDivergence };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = TradePolicy;
if (typeof globalThis !== 'undefined') globalThis.TradePolicy = TradePolicy;
if (typeof window !== 'undefined') window.TradePolicy = TradePolicy;
