// Downloads forex candles from Twelve Data with the reader's own key. No screen code here.
// The service returns at most 5,000 candles a request, so longer ranges are fetched newest first, in pages.
export const INTERVALS = { 1: '1min', 5: '5min', 15: '15min', 30: '30min', 60: '1h', 240: '4h', 1440: '1day' };
const PAGE = 5000, PER_MINUTE = 8, iso = t => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
export const requestsFor = (from, to, tf) => Math.max(1, Math.ceil((to - from) / (tf * 6e4) / PAGE));
// Forex closes at 17:00 New York time on Friday and reopens at 17:00 on Sunday. The service also sends
// indicative weekend prices, which nobody could have traded, so those candles are left out.
const clocks = {}, offset = (zone, utc) => { // minutes ahead of UTC
  if (zone === 'UTC') return 0;
  const f = clocks[zone] ||= new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const p = Object.fromEntries(f.formatToParts(utc).map(x => [x.type, +x.value]));
  return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(utc / 6e4) * 6e4) / 6e4;
};
// Gold reopens an hour later, at 18:00, and also pauses from 17:00 to 18:00 on weekdays.
export function closed(t, tf, zone, gold = false) {
  const day = new Date(t).getUTCDay(); if (tf >= 1440) return day === 6 || day === 0; if (!gold && day > 1 && day < 5) return false;
  const utc = t - offset(zone, t - offset(zone, t) * 6e4) * 6e4, ny = new Date(utc + offset('America/New_York', utc) * 6e4), d = ny.getUTCDay(), m = ny.getUTCHours() * 60 + ny.getUTCMinutes();
  const opens = gold ? 1080 : 1020; if (gold && d > 0 && d < 5 && m >= 1020 && m + tf <= 1080) return true;
  return d === 6 ? true : d === 5 ? m >= 1020 : d === 0 && m + tf <= opens; // a candle that spans the Sunday open is kept
}
const pause = (ms, signal) => new Promise((ok, no) => {
  const stop = () => { clearTimeout(t); no(new DOMException('Stopped', 'AbortError')); }, t = setTimeout(() => { signal?.removeEventListener('abort', stop); ok(); }, ms);
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
});

// scale and tick turn one market's prices into another's size, such as QQQ into Nasdaq points.
// from, to: clock times in ms (as if UTC), read in the chosen zone. Returns {rows, problem}.
// If something fails part way, the candles already downloaded are returned along with the problem.
export async function download({ symbol, tf, from, to, zone = 'UTC', scale = 1, tick = 0, key, signal, progress = () => {}, get = (...a) => fetch(...a), wait = pause, now = Date.now }) {
  const seen = new Map(), sent = []; let end = to, retries = 0;
  const done = problem => ({ rows: [...seen.values()].sort((a, b) => a[0] - b[0]), problem });
  try {
    while (end >= from) {
      while (sent.length && now() - sent[0] >= 61000) sent.shift();
      if (sent.length >= PER_MINUTE) { progress({ candles: seen.size, end, waiting: true }); await wait(61000 - (now() - sent[0]), signal); continue; }
      progress({ candles: seen.size, end, waiting: false }); sent.push(now());
      const q = new URLSearchParams({ symbol, interval: INTERVALS[tf], start_date: iso(from), end_date: iso(end), outputsize: PAGE, timezone: zone, order: 'DESC', apikey: key });
      let j;
      try { j = await (await get('https://api.twelvedata.com/time_series?' + q, { signal, cache: 'no-store', referrerPolicy: 'no-referrer' })).json(); }
      catch (e) { if (e.name === 'AbortError') throw e; if (++retries < 3) { await wait(3000, signal); continue; } return done('Twelve Data could not be reached. Check your connection and try again.'); }
      if (j.status === 'error' || !Array.isArray(j.values)) {
        const m = String(j.message || '');
        if (j.code === 429 && !/day|daily/i.test(m) && ++retries < 4) { progress({ candles: seen.size, end, waiting: true }); await wait(61000, signal); continue; }
        if (j.code === 429) return done('You have used up your Twelve Data allowance for now. Free accounts reset at midnight UTC.');
        if (j.code === 401) return done('Twelve Data did not accept that key. Copy it again from your Twelve Data account.');
        if (/no data/i.test(m)) return done(seen.size ? null : 'Twelve Data has no candles for those dates.');
        return done('Twelve Data replied: ' + (m.slice(0, 240) || 'unknown error'));
      }
      retries = 0; let oldest = Infinity;
      for (const v of j.values) {
        const m = /^(\d{4})-(\d\d)-(\d\d)(?: (\d\d):(\d\d)(?::(\d\d))?)?$/.exec(v.datetime), r = [v.open, v.high, v.low, v.close].map(p => scale === 1 ? +p : +(Math.round(p * scale / tick) * tick).toFixed(6)); if (!m) continue;
        const t = Date.UTC(m[1], m[2] - 1, m[3], m[4] || 0, m[5] || 0, m[6] || 0); oldest = Math.min(oldest, t);
        if (t < from || t > to || !r.every(x => x > 0) || r[1] < Math.max(...r) || r[2] > Math.min(...r) || closed(t, tf, zone, symbol === 'XAU/USD')) continue;
        seen.set(t, [t, ...r, +v.volume || 0]);
      }
      if (j.values.length < PAGE || !(oldest <= end)) break;
      end = oldest - 1000;
    }
    return done(null);
  } catch (e) { if (e.name === 'AbortError') return done('Stopped.'); throw e; }
}
