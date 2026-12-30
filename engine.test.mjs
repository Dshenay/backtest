import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from './engine.js';
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) < e, `${a} is not ${b}`);
const T0 = Date.UTC(2024, 0, 2, 9, 0);
const bars = (rows, tf = 5) => E.fromRows(rows.map((r, i) => [T0 + i * tf * 6e4, ...r, 1]), tf);
const cfg = (k, o = {}) => ({ inst: E.INSTRUMENTS[k], balance: 10000, sizing: 'fixed', size: 1, riskPct: 1, spread: 0, slip: 0, fee: 0, ...o });
const over = n => [{ a: { k: 'close' }, op: 'xup', b: { k: 'num', p: n } }];
const base = { long: over(100), short: [], useLong: true, useShort: false, stopType: 'unit', stop: 5, targetType: 'unit', target: 10, exitOpposite: false, maxBars: 0, session: false, from: '09:00', to: '16:00', dayFlat: false };

test('reads the common export formats', () => {
  const f = {
    tvUnix: 'time,open,high,low,close,Volume\n1704186000,1,3,0.5,2,10\n1704189600,2,4,1,3,11',
    tvIso: 'time,open,high,low,close\n2024-01-02T09:00:00-05:00,1,3,0.5,2\n2024-01-02T10:00:00-05:00,2,4,1,3',
    mt4: '2024.01.02,09:00,1,3,0.5,2,10\n2024.01.02,10:00,2,4,1,3,11',
    mt5: '<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\n2024.01.02\t09:00:00\t1\t3\t0.5\t2\t10\n2024.01.02\t10:00:00\t2\t4\t1\t3\t11',
    ninja: '20240102 090000;1;3;0.5;2;10\n20240102 100000;2;4;1;3;11',
    us: 'Date,Time,Open,High,Low,Close\n01/02/2024,9:00 AM,1,3,0.5,2\n01/02/2024,10:00 AM,2,4,1,3',
    euro: 'Date;Open;High;Low;Close\n02.01.2024 09:00;1;3;0,5;2\n13.01.2024 10:00;2;4;1;3',
    newestFirst: 'Date,Open,High,Low,Close\n2024-01-02 10:00,2,4,1,3\n2024-01-02 09:00,1,3,0.5,2',
  };
  for (const [k, v] of Object.entries(f)) { const { data: d } = E.parseCSV(v); assert.equal(d.n, 2, k); assert.equal(d.t[0], T0, k); assert.deepEqual([d.o[0], d.h[0], d.l[0], d.c[0], d.c[1]], [1, 3, 0.5, 2, 3], k); }
});
test('skips broken rows and explains missing columns', () => {
  const r = E.parseCSV('time,open,high,low,close\n2024-01-02,1,3,0.5,2\n2024-01-03,x,3,1,2\n2024-01-04,1,0.5,2,1\n2024-01-05,1,3,0.5,2\n2024-01-05,1,3,0.5,2');
  assert.equal(r.data.n, 2); assert.equal(r.skipped, 2); assert.equal(r.duplicates, 1);
  assert.throws(() => E.parseCSV('time,open,high,close,x\n1,2,3,4,5'), /low/);
});
test('daylight saving repeat hour keeps both candles', () => {
  const r = E.parseCSV('time,open,high,low,close\n2024-11-03T01:00:00-04:00,1,1,1,1\n2024-11-03T01:00:00-05:00,2,2,2,2\n2024-11-03T02:00:00-05:00,3,3,3,3');
  assert.deepEqual([...r.data.c], [1, 2, 3]);
});
test('guesses the market from a file name', () => {
  for (const [f, k] of [['OANDA_EURUSD, 60.csv', 'EURUSD'], ['CME_MINI_NQ1!, 5.csv', 'NQ'], ['MNQH25.csv', 'MNQ'], ['EUR-USD.csv', 'EURUSD'], ['notes.csv', null], ['COMEX_GC1!.csv', 'GC'], ['US100_M5_202401020100_202412312355.csv', 'MNQ'], ['NAS100.cash_M5.csv', 'MNQ'], ['GOLD_M15.csv', 'XAUUSD'], ['XAUUSDm_H1.csv', 'XAUUSD']]) assert.equal(E.guessInstrument(f), k, f);
});
test('indicators match hand calculations', () => {
  assert.deepEqual([...E.sma([1, 2, 3, 4], 2)].slice(1), [1.5, 2.5, 3.5]);
  near(E.ema([1, 2, 3, 6], 3)[3], 4);
  near(E.rsi([1, 2, 1, 2], 2)[2], 50); near(E.rsi([1, 2, 1, 2], 2)[3], 75);
  const x = bars([[1, 5, 1, 2], [2, 4, 0, 3], [3, 9, 3, 4], [4, 5, 4, 5]]);
  assert.deepEqual([...E.series(x, { k: 'hh', p: 2 })].slice(2), [5, 9]);
  assert.deepEqual([...E.series(x, { k: 'll', p: 2 })].slice(2), [0, 0]);
});
test('rolling high and low agree with a plain search', () => {
  const x = E.sample('nq'), h = E.series(x, { k: 'hh', p: 20 }), l = E.series(x, { k: 'll', p: 20 });
  for (let i = 20; i < 2000; i++) { assert.equal(h[i], Math.max(...x.h.slice(i - 20, i))); assert.equal(l[i], Math.min(...x.l.slice(i - 20, i))); }
});
test('profit and loss use the right contract values', () => {
  const go = (k, dir, a, b, o) => { const c = new E.Account(cfg(k, o)); c.open(dir, a, 0); return c.close(b, 1, 'manual').net; };
  near(go('EURUSD', 1, 1.1, 1.101), 100); near(go('USDJPY', -1, 150, 149), 1e5 / 149); near(go('NQ', 1, 18000, 18010), 200);
  near(go('MES', -1, 5000, 5010), -50); near(go('CL', 1, 70, 70.01), 10); near(go('6E', 1, 1.1, 1.10005), 6.25); near(go('XAUUSD', 1, 2000, 2001), 100);
  near(go('EURUSD', 1, 1.1, 1.1, { spread: 1.5, fee: 7 }), -22); near(go('NQ', 1, 100, 100, { slip: 1, fee: 4 }), -14);
});
test('risk sizing rounds down and never risks more than asked', () => {
  const c = new E.Account(cfg('EURUSD', { sizing: 'risk' })); near(c.sizeFor(1.1, 1.097), 0.33);
  const n = new E.Account(cfg('NQ', { sizing: 'risk' })); assert.equal(n.sizeFor(18000, 17990), 0); assert.equal(n.open(1, 18000, 0, { stop: 17990 }), null);
});
test('enters at the next open, not on the signal candle', () => {
  const r = E.run(bars([[99, 99, 99, 99], [99, 102, 99, 101], [103, 104, 102, 103], [103, 114, 103, 113]]), base, cfg('MES'));
  const t = r.trades[0]; assert.equal(t.i0, 2); assert.equal(t.entry, 103); assert.equal(t.exit, 113); assert.equal(t.why, 'target'); near(t.net, 50); near(t.r, 2);
});
test('stop is assumed first when one candle reaches both', () => {
  const r = E.run(bars([[99, 99, 99, 99], [99, 102, 99, 101], [103, 120, 90, 103], [103, 103, 103, 103]]), base, cfg('MES'));
  assert.equal(r.trades[0].why, 'stop'); assert.equal(r.trades[0].exit, 98); assert.equal(r.both, 1);
});
test('a gap through the stop fills at the open', () => {
  const r = E.run(bars([[99, 99, 99, 99], [99, 102, 99, 101], [103, 104, 102, 103], [90, 91, 89, 90]]), base, cfg('MES'));
  assert.equal(r.trades[0].exit, 90); near(r.trades[0].net, -65);
});
test('short trades mirror long trades', () => {
  const s = { ...base, useLong: false, useShort: true, short: E.mirror(over(100)) };
  const r = E.run(bars([[101, 101, 101, 101], [101, 101, 98, 99], [97, 98, 96, 97], [97, 97, 86, 87]]), s, cfg('MES'));
  assert.equal(r.trades[0].dir, -1); assert.equal(r.trades[0].exit, 87); near(r.trades[0].net, 50);
});
test('future candles never change earlier trades', () => {
  const x = E.sample('fx'), cut = 6000, y = { ...x, n: cut }; for (const k of 'tohlcv') y[k] = x[k].slice(0, cut);
  const s = { ...base, long: [{ a: { k: 'ema', p: 20 }, op: 'xup', b: { k: 'ema', p: 50 } }], useShort: true, stopType: 'atr', stop: 2, targetType: 'r', target: 2 }; s.short = E.mirror(s.long);
  const c = cfg('EURUSD', { sizing: 'risk' }), a = E.run(x, s, c).trades.filter(t => t.i1 < cut - 1), b = E.run(y, s, c).trades.filter(t => t.i1 < cut - 1);
  assert.ok(a.length > 20); assert.deepEqual(a, b);
});
test('trading hours: flat by the end even when data stops at the bell', () => {
  const x = E.sample('nq'), s = { ...base, long: [{ a: { k: 'close' }, op: 'above', b: { k: 'num', p: 0 } }], stop: 4000, target: 9000, session: true, from: '09:30', to: '16:00', dayFlat: true };
  const r = E.run(x, s, cfg('MNQ', { balance: 1e6 })); assert.equal(r.trades.length, 180);
  for (const t of r.trades) assert.equal(Math.floor(x.t[t.i0] / 864e5), Math.floor(x.t[t.i1] / 864e5));
});
test('final equity equals the start plus every trade', () => {
  const x = E.sample('nq'), s = { ...base, long: [{ a: { k: 'close' }, op: 'xup', b: { k: 'hh', p: 20 } }], stop: 30, target: 60 };
  const r = E.run(x, s, cfg('MNQ', { spread: 1, slip: 1, fee: 2 }));
  near(r.equity.at(-1), 10000 + r.trades.reduce((a, t) => a + t.net, 0), 1e-4); near(r.stats.net, r.equity.at(-1) - 10000, 1e-4);
});
test('resampling keeps open, high, low, close and volume', () => {
  const x = E.resample(bars([[1, 5, 1, 2], [2, 4, 0, 3], [3, 9, 3, 4], [4, 5, 4, 5]]), 15);
  assert.deepEqual([x.n, x.o[0], x.h[0], x.l[0], x.c[0], x.v[0], x.c[1]], [2, 1, 9, 0, 4, 3, 5]);
});
