// Range Pending: H1 non-opposition gate (approved Range design).
// At confirmation, H1 must be NEUTRAL or aligned with the signal side. Applies when opts.h1 !== false and
// at least 200 closed H1 candles exist (same applicability as the removed legacy gate).
const Engine = require('../engine.js');
const F = require('../test-fixtures/golden-fixtures.js');

const SYMBOL = 'BTCUSDT';

// Walk M5 candles like the backtest does and capture the first CONFIRMED Range signal of the given side
// (H1 gate disabled during discovery so discovery does not depend on the gate under test).
function findConfirmation(side) {
  for (let seed = 1; seed <= 12; seed++) {
    const m5 = F.buildM5(SYMBOL, seed, 3000);
    let pending = null;
    for (let i = 250; i < m5.length - 1; i++) {
      const now = m5[i].time + 301;
      const r = Engine.evaluate(SYMBOL, m5.slice(0, i + 1), [], [], { mode: 'range', h1: false, __useRangePending: true, __rangePending: pending }, now);
      const before = pending;
      pending = r && r.mode === 'range' ? (r.pendingRange || null) : null;
      if (r && r.side === side && r.pendingStatus === 'confirmed') return { m5: m5.slice(0, i + 1), now, before, side };
    }
  }
  throw new Error('no confirmed ' + side + ' Range signal found in fixtures');
}

// Synthetic H1 history (closed candles ending before `now`) with a chosen trend: UP / DOWN / NEUTRAL.
function h1History(now, kind, count) {
  const last = Math.floor(now / 3600) * 3600 - 3600;
  const out = [];
  for (let k = 0; k < count; k++) {
    const t = last - (count - 1 - k) * 3600;
    // NEUTRAL uses an all-zero series: EMA50 === EMA200 exactly (a constant non-zero price can differ by 1 ulp)
    const px = kind === 'UP' ? 100 + k * 0.5 : kind === 'DOWN' ? 400 - k * 0.5 : 0;
    const w = kind === 'NEUTRAL' ? 0 : 0.2;
    out.push({ time: t, open: px, high: px + w, low: px - w, close: px, volume: 1 });
  }
  return out;
}

function run(c, kind, count, extra) {
  const h1 = kind ? h1History(c.now, kind, count) : [];
  const opts = Object.assign({ mode: 'range', __useRangePending: true, __rangePending: c.before }, extra || {});
  return Engine.evaluate(SYMBOL, c.m5, [], h1, opts, c.now);
}

for (const side of ['LONG', 'SHORT']) {
  const aligned = side === 'LONG' ? 'UP' : 'DOWN';
  const opposed = side === 'LONG' ? 'DOWN' : 'UP';
  describe('Range Pending H1 gate: ' + side, () => {
    const c = findConfirmation(side);

    test('aligned H1 keeps the signal', () => {
      const r = run(c, aligned, 260);
      expect(r.side).toBe(side);
      expect(r.pendingStatus).toBe('confirmed');
    });

    test('NEUTRAL H1 keeps the signal', () => {
      const r = run(c, 'NEUTRAL', 260);
      expect(r.side).toBe(side);
    });

    test('opposed H1 blocks the confirmation (no signal, pending cleared, scan.js-compatible status)', () => {
      const r = run(c, opposed, 260);
      expect(r.side).toBeNull();
      expect(r.mode).toBe('range');
      expect(r.pendingRange).toBeNull();
      expect(r.pendingStatus).toBe('expired');
      expect(r.fail).toBe('مخالف H1');
      expect(r.entry).toBeNull();
      expect(r.checks[r.checks.length - 1].ok).toBe(false);
    });

    test('opts.h1 === false disables the gate', () => {
      const r = run(c, opposed, 260, { h1: false });
      expect(r.side).toBe(side);
    });

    test('fewer than 200 closed H1 candles disables the gate', () => {
      const r = run(c, opposed, 199);
      expect(r.side).toBe(side);
    });

    test('exactly 200 closed H1 candles enables the gate', () => {
      const r = run(c, opposed, 200);
      expect(r.side).toBeNull();
    });
  });
}

describe('Range Pending H1 gate: Trend is unaffected', () => {
  test('pattern mode results do not depend on the Range gate code path', () => {
    const m5 = F.buildM5('EURUSD', 3, 1500);
    const now = m5[1400].time + 301;
    const h1 = F.aggregate(m5, 3600).filter(c => c.time + 3600 <= now);
    const a = Engine.evaluate('EURUSD', m5.slice(0, 1401), F.aggregate(m5, 900).filter(c => c.time + 900 <= now), h1, { mode: 'pattern' }, now);
    const b = Engine.evaluate('EURUSD', m5.slice(0, 1401), F.aggregate(m5, 900).filter(c => c.time + 900 <= now), h1, { mode: 'pattern', h1: false }, now);
    expect(a.mode).toBe(b.mode);
    expect(a.mode).not.toBe('range');
  });
});
