import test from 'node:test';
import assert from 'node:assert/strict';
import { download, requestsFor, closed } from './feed.js';
const H = 36e5, T = Date.UTC(2024, 0, 1), iso = t => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
// A stand-in service holding hourly candles from T for n hours.
function service(n, { fail = {} } = {}) {
  const log = []; let clock = 0, calls = 0;
  return { log, now: () => clock, wait: async ms => { log.push(ms); clock += ms; }, get calls() { return calls; },
    get: async url => { const f = fail[++calls]; if (f === 'net') throw new TypeError('x'); if (f) return { json: async () => ({ status: 'error', ...f }) };
      const q = new URL(url).searchParams, a = Date.parse(q.get('start_date') + 'Z'), b = Date.parse(q.get('end_date') + 'Z'), values = [];
      for (let i = n - 1; i >= 0 && values.length < +q.get('outputsize'); i--) { const t = T + i * H; if (t >= a && t <= b) values.push({ datetime: iso(t), open: '1.1', high: '1.2', low: '1.0', close: String(1.1 + i / 1e7) }); }
      return { json: async () => values.length ? { status: 'ok', values } : { status: 'error', code: 400, message: 'No data is available on the specified dates.' } }; } };
}
const openHours = n => Array.from({ length: n }, (_, i) => T + i * H).filter(t => !closed(t, 60, 'UTC'));
const ask = (s, o = {}) => download({ symbol: 'EUR/USD', tf: 60, from: T, to: T + 1e6 * H, key: 'k', get: s.get, wait: s.wait, now: s.now, ...o });
test('joins pages with no gaps or repeats, oldest first', async () => {
  const s = service(12345), r = await ask(s); assert.equal(r.problem, null); assert.equal(s.calls, 3);
  assert.deepEqual(r.rows.map(x => x[0]), openHours(12345));
});
test('an exact page multiple ends cleanly', async () => { const r = await ask(service(10000)); assert.equal(r.problem, null); assert.equal(r.rows.length, openHours(10000).length); });
test('never sends more than 8 requests a minute', async () => { const s = service(5000 * 17); const r = await ask(s); assert.equal(r.rows.length, openHours(85000).length); assert.equal(s.log.filter(x => x > 50000).length, 2); });
test('waits and continues after a busy minute, but stops at the daily limit', async () => {
  const a = service(6000, { fail: { 2: { code: 429, message: 'You have run out of API credits for the current minute.' } } }); assert.equal((await ask(a)).rows.length, openHours(6000).length);
  const r = await ask(service(6000, { fail: { 2: { code: 429, message: 'You have run out of API credits for the day.' } } })); assert.equal(r.rows.length, openHours(6000).filter(t => t >= T + 1000 * H).length); assert.match(r.problem, /allowance/);
});
test('explains a bad key and survives a dropped connection', async () => {
  assert.match((await ask(service(5, { fail: { 1: { code: 401, message: 'bad' } } }))).problem, /key/);
  assert.equal((await ask(service(5, { fail: { 1: 'net' } }))).rows.length, 5);
});
test('stopping keeps what was downloaded', async () => {
  const c = new AbortController(), s = service(20000), r = await ask(s, { signal: c.signal, get: async u => { if (s.calls === 2) { c.abort(); throw new DOMException('x', 'AbortError'); } return s.get(u); } });
  assert.equal(r.rows.length, openHours(20000).filter(t => t >= T + 10000 * H).length); assert.equal(r.problem, 'Stopped.');
});
test('estimates requests', () => assert.equal(requestsFor(T, T + 365 * 24 * H, 60), 2));
test('weekend hours follow New York time in winter, summer and mismatched clock-change weeks', () => {
  const at = (s, z = 'UTC', tf = 60) => closed(Date.parse(s + 'Z'), tf, z);
  assert.deepEqual(['2026-01-09T21:00', '2026-01-09T22:00', '2026-01-10T12:00', '2026-01-11T21:00', '2026-01-11T22:00', '2026-01-12T00:00'].map(s => at(s)), [false, true, true, true, false, false]);
  assert.deepEqual(['2026-07-10T20:00', '2026-07-10T21:00', '2026-07-12T20:00', '2026-07-12T21:00'].map(s => at(s)), [false, true, true, false]);
  assert.deepEqual(['2026-07-10T16:00', '2026-07-10T17:00', '2026-07-12T16:00', '2026-07-12T17:00'].map(s => at(s, 'America/New_York')), [false, true, true, false]);
  // London is usually 5 hours ahead of New York, but 4 between the two clock changes in March.
  assert.deepEqual(['2026-01-09T21:00', '2026-01-09T22:00', '2026-03-13T20:00', '2026-03-13T21:00'].map(s => at(s, 'Europe/London')), [false, true, false, true]);
  assert.equal(at('2026-01-11T20:00', 'UTC', 240), false); assert.equal(at('2026-01-11T16:00', 'UTC', 240), true);
  assert.equal(at('2026-01-11T00:00', 'UTC', 1440), true); assert.equal(at('2026-01-09T00:00', 'UTC', 1440), false);
});
test('gold also skips its daily pause and opens an hour later', () => {
  const g = (s, tf = 60) => closed(Date.parse(s + 'Z'), tf, 'America/New_York', true);
  assert.deepEqual(['2026-01-07T16:00', '2026-01-07T17:00', '2026-01-07T18:00', '2026-01-09T16:55', '2026-01-09T17:00', '2026-01-11T17:00', '2026-01-11T18:00'].map(s => g(s)), [false, true, false, false, true, true, false]);
  assert.equal(closed(Date.parse('2026-01-07T22:00Z'), 60, 'UTC', true), true); assert.equal(g('2026-01-07T16:00', 240), false);
});
test('scaled prices land on the tick and stay in order', async () => {
  const r = await ask(service(200), { scale: 41, tick: 0.25 }); assert.ok(r.rows.length > 100);
  for (const [, o, h, l, c] of r.rows) { assert.equal(o, 45); assert.ok(h >= Math.max(o, c) && l <= Math.min(o, c)); assert.equal(h * 4 % 1, 0); }
});
