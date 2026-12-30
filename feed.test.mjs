import test from 'node:test';
import assert from 'node:assert/strict';
import { download, requestsFor } from './feed.js';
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
const ask = (s, o = {}) => download({ symbol: 'EUR/USD', tf: 60, from: T, to: T + 1e6 * H, key: 'k', get: s.get, wait: s.wait, now: s.now, ...o });
test('joins pages with no gaps or repeats, oldest first', async () => {
  const s = service(12345), r = await ask(s); assert.equal(r.problem, null); assert.equal(r.rows.length, 12345); assert.equal(s.calls, 3);
  r.rows.forEach((x, i) => assert.equal(x[0], T + i * H));
});
test('an exact page multiple ends cleanly', async () => { const r = await ask(service(10000)); assert.equal(r.problem, null); assert.equal(r.rows.length, 10000); });
test('never sends more than 8 requests a minute', async () => { const s = service(5000 * 17); const r = await ask(s); assert.equal(r.rows.length, 85000); assert.equal(s.log.filter(x => x > 50000).length, 2); });
test('waits and continues after a busy minute, but stops at the daily limit', async () => {
  const a = service(6000, { fail: { 2: { code: 429, message: 'You have run out of API credits for the current minute.' } } }); assert.equal((await ask(a)).rows.length, 6000);
  const r = await ask(service(6000, { fail: { 2: { code: 429, message: 'You have run out of API credits for the day.' } } })); assert.equal(r.rows.length, 5000); assert.match(r.problem, /allowance/);
});
test('explains a bad key and survives a dropped connection', async () => {
  assert.match((await ask(service(5, { fail: { 1: { code: 401, message: 'bad' } } }))).problem, /key/);
  assert.equal((await ask(service(5, { fail: { 1: 'net' } }))).rows.length, 5);
});
test('stopping keeps what was downloaded', async () => {
  const c = new AbortController(), s = service(20000), r = await ask(s, { signal: c.signal, get: async u => { if (s.calls === 2) { c.abort(); throw new DOMException('x', 'AbortError'); } return s.get(u); } });
  assert.equal(r.rows.length, 10000); assert.equal(r.problem, 'Stopped.');
});
test('estimates requests', () => assert.equal(requestsFor(T, T + 365 * 24 * H, 60), 2));
