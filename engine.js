// Backtest calculations: reading price files, indicators, trade accounting and the rule tester.
// No screen code here, so everything can be checked with: cd backtest && node --test
// Price data is held as columns: {t,o,h,l,c,v,n,tf}. t is the clock time written in the file
// (kept as if it were UTC, so times always show exactly as exported). tf is minutes per candle.

const fx = (name, pip, conv, rate, digits, contract = 1e5) => ({ name, kind: 'forex', contract, tick: pip / 10, unit: pip, unitName: 'pips', costUnit: pip, costName: 'pips', conv, rate, digits, step: 0.01, sizeName: 'lots', spread: 1, slip: 0, fee: 0 });
const fut = (name, tick, contract, digits, unitName = 'points') => ({ name, kind: 'futures', contract, tick, unit: unitName === 'ticks' ? tick : 1, unitName, costUnit: tick, costName: 'ticks', conv: 'none', rate: 1, digits, step: 1, sizeName: 'contracts', spread: 0, slip: 1, fee: name.startsWith('Micro') ? 1.5 : 4 });

// contract = account dollars per 1.0 of price movement, per lot or contract, before currency conversion.
export const INSTRUMENTS = {
  EURUSD: fx('EUR/USD', 0.0001, 'none', 1, 5), GBPUSD: fx('GBP/USD', 0.0001, 'none', 1, 5),
  AUDUSD: fx('AUD/USD', 0.0001, 'none', 1, 5), NZDUSD: fx('NZD/USD', 0.0001, 'none', 1, 5),
  USDJPY: fx('USD/JPY', 0.01, 'inverse', 1, 3), USDCAD: fx('USD/CAD', 0.0001, 'inverse', 1, 5),
  USDCHF: fx('USD/CHF', 0.0001, 'inverse', 1, 5), EURJPY: fx('EUR/JPY', 0.01, 'fixed', 0.0067, 3),
  GBPJPY: fx('GBP/JPY', 0.01, 'fixed', 0.0067, 3), EURGBP: fx('EUR/GBP', 0.0001, 'fixed', 1.27, 5),
  XAUUSD: { ...fx('Gold spot XAU/USD', 0.1, 'none', 1, 2, 100), spread: 3 },
  ES: fut('S&P 500 ES', 0.25, 50, 2), MES: fut('Micro S&P MES', 0.25, 5, 2),
  NQ: fut('Nasdaq NQ', 0.25, 20, 2), MNQ: fut('Micro Nasdaq MNQ', 0.25, 2, 2),
  YM: fut('Dow YM', 1, 5, 0), MYM: fut('Micro Dow MYM', 1, 0.5, 0),
  RTY: fut('Russell RTY', 0.1, 50, 1), M2K: fut('Micro Russell M2K', 0.1, 5, 1),
  GC: fut('Gold GC', 0.1, 100, 1), MGC: fut('Micro Gold MGC', 0.1, 10, 1),
  CL: fut('Crude Oil CL', 0.01, 1000, 2, 'ticks'), MCL: fut('Micro Crude MCL', 0.01, 100, 2, 'ticks'),
  '6E': fut('Euro FX 6E', 0.00005, 125000, 5, 'ticks'),
  CUSTOM: { ...fut('Other futures', 0.01, 1, 2), spread: 0 },
};
const NAMES = Object.keys(INSTRUMENTS).filter(k => k !== 'CUSTOM').sort((a, b) => b.length - a.length);
export function guessInstrument(file) {
  const s = file.toUpperCase().replace(/[^A-Z0-9]+/g, ' ');
  const joined = s.replace(/ /g, '');
  if (/US100|NAS100|USTEC|NDX100|USATECH/.test(joined)) return 'MNQ'; // broker names for the Nasdaq 100
  if (/(^| )GOLD( |$|M\d|H\d)/.test(s)) return 'XAUUSD';
  for (const k of NAMES) if (k.length === 6 && joined.includes(k)) return k;
  // Short futures codes need a word boundary; allow 1! and month codes such as NQH25.
  for (const k of NAMES) if (k.length < 6 && new RegExp(`(^| )${k}(1|[FGHJKMNQUVXZ]\\d{1,2})?( |$)`).test(s)) return k;
  return null;
}

/* ---------- reading price files ---------- */
function splitLine(line, d) {
  if (!line.includes('"')) return line.split(d).map(s => s.trim());
  const out = []; let cur = '', q = false;
  for (const ch of line) { if (ch === '"') q = !q; else if (ch === d && !q) { out.push(cur.trim()); cur = ''; } else cur += ch; }
  out.push(cur.trim()); return out;
}
function num(s, d) {
  if (s == null || s === '') return NaN;
  if (s.includes(',')) s = d !== ',' && !s.includes('.') ? s.replace(',', '.') : s.replace(/,/g, '');
  return Number(s);
}
// Returns [clock time, true time]. The true time only differs when the file states a UTC offset.
function parseTime(s, dayFirst) {
  s = s.trim(); let m;
  if (/^\d{9,10}(\.\d+)?$/.test(s)) return [s * 1000, s * 1000];
  if (/^\d{12,13}$/.test(s)) return [+s, +s];
  let y, mo, d, rest;
  if ((m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(.*)$/)) || (m = s.match(/^(\d{4})(\d\d)(\d\d)(?!\d)(.*)$/))) [, y, mo, d, rest] = m;
  else if ((m = s.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4}|\d{2})(?!\d)(.*)$/))) { [, mo, d, y, rest] = m; if (dayFirst) [mo, d] = [d, mo]; if (y.length === 2) y = '20' + y; }
  else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let H = 0, M = 0, S = 0, off = 0;
  rest = rest.replace(/^[T\s,]+/, '');
  if (rest) {
    m = rest.match(/^(\d{1,2}):(\d\d)(?::(\d\d)(?:\.\d+)?)?\s*([AP]M)?\s*(Z|UTC|GMT|[+-]\d\d:?\d\d)?$/i) || rest.match(/^(\d\d)(\d\d)(\d\d)?()()$/);
    if (!m) return null;
    H = +m[1]; M = +m[2]; S = +(m[3] || 0);
    if (m[4]) H = H % 12 + (/p/i.test(m[4]) ? 12 : 0);
    if (m[5] && /^[+-]/.test(m[5])) { const z = m[5].replace(':', ''); off = (z[0] === '-' ? -1 : 1) * (+z.slice(1, 3) * 60 + +z.slice(3, 5)); }
  }
  const t = Date.UTC(+y, mo - 1, +d, H, M, S);
  return [t, t - off * 60000];
}
export function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).filter(l => l.trim());
  if (lines.length < 2) throw new Error('This file has no price rows.');
  const probe = lines[Math.min(1, lines.length - 1)];
  const d = ['\t', ';', ','].find(x => probe.split(x).length >= 5);
  if (!d) throw new Error('I could not find columns in this file. It needs date, open, high, low and close, separated by commas, semicolons or tabs.');
  const clean = s => s.toLowerCase().replace(/[<>"]/g, '').trim();
  const head = splitLine(lines[0], d).map(clean);
  const hasHead = head.some(x => /^(open|o|close|last)$/.test(x));
  let col, start = 0;
  if (hasHead) {
    start = 1;
    const find = (...n) => head.findIndex(x => n.includes(x));
    col = { date: find('date', 'time', 'datetime', 'date time', 'timestamp', 'gmt time', 'local time', 'utc', 'date/time'), time: -1, o: find('open', 'o'), h: find('high', 'h'), l: find('low', 'l'), c: find('close', 'c', 'last', 'close/last', 'price'), v: find('volume', 'vol', 'vol.', 'v', 'tickvol', 'tick volume') };
    const ti = find('time'); if (ti >= 0 && ti !== col.date) col.time = ti;
    const missing = [['date', 'date or time'], ['o', 'open'], ['h', 'high'], ['l', 'low'], ['c', 'close']].filter(([k]) => col[k] < 0).map(x => x[1]);
    if (missing.length) throw new Error(`This file is missing a column for: ${missing.join(', ')}.`);
  } else {
    const f = splitLine(lines[0], d), k = /^\d{1,2}:\d\d/.test(f[1] || '') ? 1 : 0;
    col = { date: 0, time: k ? 1 : -1, o: 1 + k, h: 2 + k, l: 3 + k, c: 4 + k, v: 5 + k };
  }
  const rows = [], raw = []; let dayFirst = false, slash = false, bad = 0;
  for (let i = start; i < lines.length; i++) {
    const f = splitLine(lines[i], d); const s = (f[col.date] || '') + (col.time >= 0 ? ' ' + (f[col.time] || '') : '');
    const m = s.match(/^(\d{1,2})[-./](\d{1,2})[-./]\d{2,4}/); if (m) { slash = true; if (+m[1] > 12) dayFirst = true; }
    raw.push([s, f]);
  }
  let monthSeen = false;
  for (const [s, f] of raw) {
    const m = slash && s.match(/^(\d{1,2})[-./](\d{1,2})/); if (m && +m[2] > 12) monthSeen = true;
    const t = parseTime(s, dayFirst), o = num(f[col.o], d), h = num(f[col.h], d), l = num(f[col.l], d), c = num(f[col.c], d), v = col.v >= 0 ? num(f[col.v], d) : 0;
    if (!t || ![o, h, l, c].every(Number.isFinite) || h < Math.max(o, c, l) || l > Math.min(o, c)) { bad++; continue; }
    rows.push([t[1], t[0], o, h, l, c, v || 0]);
  }
  if (rows.length < 2) throw new Error('No readable price rows were found. Check that the file has date, open, high, low and close columns.');
  rows.sort((a, b) => a[0] - b[0]);
  const u = rows.filter((r, i) => !i || r[0] !== rows[i - 1][0]);
  const data = fromRows(u.map(r => r.slice(1)));
  return { data, skipped: bad, duplicates: rows.length - u.length, unsureDates: slash && !dayFirst && !monthSeen };
}
export function fromRows(rows, tf) {
  const n = rows.length, a = [0, 1, 2, 3, 4, 5].map(k => Float64Array.from(rows, r => r[k] || 0));
  const x = { t: a[0], o: a[1], h: a[2], l: a[3], c: a[4], v: a[5], n };
  x.tf = tf || inferTf(x.t); return x;
}
function inferTf(t) {
  const g = []; for (let i = 1; i < Math.min(t.length, 5000); i++) if (t[i] > t[i - 1]) g.push(t[i] - t[i - 1]);
  g.sort((a, b) => a - b); return Math.max(1, Math.round((g[g.length >> 1] || 6e4) / 6e4));
}
export function resample(x, tf) {
  if (tf <= x.tf) return x;
  const rows = [], ms = tf * 6e4; let key = null, r;
  for (let i = 0; i < x.n; i++) {
    const k = Math.floor(x.t[i] / ms);
    if (k !== key) { key = k; r = [k * ms, x.o[i], x.h[i], x.l[i], x.c[i], x.v[i]]; rows.push(r); }
    else { r[2] = Math.max(r[2], x.h[i]); r[3] = Math.min(r[3], x.l[i]); r[4] = x.c[i]; r[5] += x.v[i]; }
  }
  return fromRows(rows, tf);
}

/* ---------- indicators (NaN until there is enough history) ---------- */
const blank = n => new Float64Array(n).fill(NaN);
export function sma(a, p) { const r = blank(a.length); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= p) s -= a[i - p]; if (i >= p - 1) r[i] = s / p; } return r; }
export function ema(a, p) {
  const r = blank(a.length), k = 2 / (p + 1); let s = 0, c = 0, e = NaN;
  for (let i = 0; i < a.length; i++) { if (Number.isNaN(a[i])) continue; if (c < p) { s += a[i]; if (++c === p) r[i] = e = s / p; } else r[i] = e = a[i] * k + e * (1 - k); }
  return r;
}
export function rsi(a, p) {
  const r = blank(a.length); let g = 0, l = 0;
  for (let i = 1; i < a.length; i++) {
    const d = a[i] - a[i - 1], u = Math.max(d, 0), w = Math.max(-d, 0);
    if (i <= p) { g += u / p; l += w / p; } else { g = (g * (p - 1) + u) / p; l = (l * (p - 1) + w) / p; }
    if (i >= p) r[i] = l < 1e-15 ? (g < 1e-15 ? 50 : 100) : 100 - 100 / (1 + g / l);
  }
  return r;
}
export function atr(x, p) {
  const r = blank(x.n); let s = 0;
  for (let i = 0; i < x.n; i++) {
    const tr = i ? Math.max(x.h[i], x.c[i - 1]) - Math.min(x.l[i], x.c[i - 1]) : x.h[i] - x.l[i];
    if (i < p) { s += tr; if (i === p - 1) r[i] = s / p; } else r[i] = (r[i - 1] * (p - 1) + tr) / p;
  }
  return r;
}
// Highest high / lowest low of the p candles before this one.
function extreme(a, p, sign) {
  const r = blank(a.length), q = []; let head = 0;
  for (let i = 0; i < a.length; i++) {
    if (i >= p) { while (q[head] < i - p) head++; r[i] = a[q[head]]; }
    while (q.length > head && sign * a[q[q.length - 1]] <= sign * a[i]) q.pop();
    q.push(i);
  }
  return r;
}
function band(a, p, k) {
  const m = sma(a, p), r = blank(a.length);
  for (let i = p - 1; i < a.length; i++) { let s = 0; for (let j = i - p + 1; j <= i; j++) s += (a[j] - m[i]) ** 2; r[i] = m[i] + k * Math.sqrt(s / p); }
  return r;
}
const dayOf = t => Math.floor(t / 864e5);
function prevDay(x, a, f) {
  const r = blank(x.n); let day = null, cur = NaN, prev = NaN;
  for (let i = 0; i < x.n; i++) { const d = dayOf(x.t[i]); if (d !== day) { prev = cur; cur = a[i]; day = d; } else cur = f(cur, a[i]); r[i] = prev; }
  return r;
}
function vwap(x) {
  const r = blank(x.n); let day = null, pv = 0, v = 0;
  for (let i = 0; i < x.n; i++) { const d = dayOf(x.t[i]); if (d !== day) { day = d; pv = v = 0; } pv += (x.h[i] + x.l[i] + x.c[i]) / 3 * x.v[i]; v += x.v[i]; if (v) r[i] = pv / v; }
  return r;
}
// p: needs a period. on: drawn over price. flip: what it becomes when long rules are mirrored to short.
export const OPERANDS = {
  close: { name: 'Close' }, open: { name: 'Open' }, high: { name: 'High', flip: 'low' }, low: { name: 'Low', flip: 'high' },
  sma: { name: 'SMA', p: 50, on: 1 }, ema: { name: 'EMA', p: 20, on: 1 }, rsi: { name: 'RSI', p: 14 },
  hh: { name: 'Highest high of last', p: 20, on: 1, flip: 'll' }, ll: { name: 'Lowest low of last', p: 20, on: 1, flip: 'hh' },
  bbu: { name: 'Bollinger upper', p: 20, on: 1, flip: 'bbl' }, bbl: { name: 'Bollinger lower', p: 20, on: 1, flip: 'bbu' },
  macd: { name: 'MACD line (12, 26)' }, macds: { name: 'MACD signal (9)' },
  pdh: { name: "Yesterday's high", on: 1, flip: 'pdl' }, pdl: { name: "Yesterday's low", on: 1, flip: 'pdh' },
  vwap: { name: "Day's VWAP", on: 1 }, num: { name: 'Number' },
};
export function series(x, op, cache = {}) {
  const k = op.k + ':' + (op.p ?? ''); if (cache[k]) return cache[k];
  const p = Math.round(op.p); let r;
  if (OPERANDS[op.k].p && !(p >= 1)) throw new Error(`${OPERANDS[op.k].name} needs a period of 1 or more.`);
  switch (op.k) {
    case 'close': r = x.c; break; case 'open': r = x.o; break; case 'high': r = x.h; break; case 'low': r = x.l; break;
    case 'sma': r = sma(x.c, p); break; case 'ema': r = ema(x.c, p); break; case 'rsi': r = rsi(x.c, p); break;
    case 'hh': r = extreme(x.h, p, 1); break; case 'll': r = extreme(x.l, p, -1); break;
    case 'bbu': r = band(x.c, p, 2); break; case 'bbl': r = band(x.c, p, -2); break;
    case 'macd': { const f = ema(x.c, 12), s = ema(x.c, 26); r = f.map((v, i) => v - s[i]); break; }
    case 'macds': r = ema(series(x, { k: 'macd' }, cache), 9); break;
    case 'pdh': r = prevDay(x, x.h, Math.max); break; case 'pdl': r = prevDay(x, x.l, Math.min); break;
    case 'vwap': r = vwap(x); break;
    case 'num': if (!Number.isFinite(+op.p) || op.p === '') throw new Error('One of your rules has an empty number.'); r = new Float64Array(x.n).fill(+op.p); break;
  }
  return cache[k] = r;
}
export function signals(x, rules, cache) {
  const out = new Uint8Array(x.n); if (!rules.length) return out; out.fill(1);
  for (const r of rules) {
    const a = series(x, r.a, cache), b = series(x, r.b, cache);
    for (let i = 0; i < x.n; i++) {
      const up = a[i] > b[i], dn = a[i] < b[i]; // comparisons with NaN are false
      const ok = r.op === 'above' ? up : r.op === 'below' ? dn : !i ? false : r.op === 'xup' ? up && a[i - 1] <= b[i - 1] : dn && a[i - 1] >= b[i - 1];
      if (!ok) out[i] = 0;
    }
  }
  return out;
}
export function mirror(rules) {
  const ops = { above: 'below', below: 'above', xup: 'xdn', xdn: 'xup' };
  return rules.map(r => {
    const f = (o, other) => o.k === 'num' ? { k: 'num', p: other.k === 'rsi' ? 100 - o.p : other.k.startsWith('macd') ? -o.p || 0 : o.p } : { ...o, k: OPERANDS[o.k].flip || o.k };
    return { a: f(r.a, r.b), op: ops[r.op], b: f(r.b, r.a) };
  });
}

/* ---------- trade accounting, shared by the rule tester and replay ---------- */
// cfg: {inst, balance, sizing:'risk'|'fixed', riskPct, size, spread, slip, fee}
export class Account {
  constructor(cfg, saved) { this.cfg = cfg; this.balance = cfg.balance; this.pos = null; this.trades = []; if (saved) Object.assign(this, saved); }
  // Dollars per 1.0 of price movement, for one lot or contract, at a given price.
  value(price) { const q = this.cfg.inst; return q.contract * (q.conv === 'inverse' ? 1 / price : q.conv === 'fixed' ? q.rate : 1); }
  round(p) { const k = this.cfg.inst.tick; return +(Math.round(p / k) * k).toFixed(8); }
  sizeFor(entry, stop, balance = this.balance) {
    const { inst, sizing, riskPct, size } = this.cfg;
    const raw = sizing === 'fixed' ? +size : stop == null || stop === entry ? 0 : balance * riskPct / 100 / (Math.abs(entry - stop) * this.value(entry));
    return +(Math.floor(raw / inst.step + 1e-9) * inst.step).toFixed(2);
  }
  open(dir, price, i, { stop = null, target = null, tag = '', slipIn = 1 } = {}) {
    const size = this.sizeFor(price, stop); if (!(size > 0)) return null;
    this.pos = { dir, entry: price, i, stop, target, size, tag, slipIn, risk: stop == null ? null : Math.abs(price - stop) * size * this.value(price) };
    return this.pos;
  }
  pnl(price, slipOut = 1, p = this.pos) {
    const { inst, spread, slip, fee } = this.cfg, v = this.value(price) * p.size;
    const gross = (price - p.entry) * p.dir * v, cost = (+spread + slip * (p.slipIn + slipOut)) * inst.costUnit * v + fee * p.size;
    return { gross, cost, net: gross - cost };
  }
  equity(price) { return this.balance + (this.pos ? this.pnl(price).net : 0); }
  close(price, i, why) {
    const p = this.pos, r = this.pnl(price, why === 'target' ? 0 : 1);
    this.balance += r.net; this.pos = null;
    const t = { dir: p.dir, i0: p.i, i1: i, entry: p.entry, exit: price, size: p.size, stop: p.stop, target: p.target, tag: p.tag, why, ...r, r: p.risk ? r.net / p.risk : null, balance: this.balance };
    this.trades.push(t); return t;
  }
  // Did this candle hit the stop or target? If it could have hit both, the stop is assumed.
  check(x, i, { fromOpen = true, allowTarget = true } = {}) {
    const p = this.pos; if (!p) return null;
    const { dir, stop, target } = p, o = x.o[i], worst = dir > 0 ? x.l[i] : x.h[i], best = dir > 0 ? x.h[i] : x.l[i];
    const hitS = stop != null && (stop - worst) * dir >= 0, hitT = allowTarget && target != null && (best - target) * dir >= 0;
    if (fromOpen && stop != null && (stop - o) * dir >= 0) return this.close(o, i, 'stop');
    if (fromOpen && allowTarget && target != null && (o - target) * dir >= 0) return this.close(o, i, 'target');
    if (hitS) { const t = this.close(stop, i, 'stop'); t.both = hitT; return t; }
    if (hitT) return this.close(target, i, 'target');
    return null;
  }
}

/* ---------- rule tester ---------- */
// s: {long:[], short:[], useLong, useShort, stopType:'none'|'unit'|'atr', stop, targetType:'none'|'r'|'unit'|'atr', target,
//     exitOpposite, maxBars, session, from, to ('HH:MM'), dayFlat, start, end (ms)}
const mins = s => { const [h, m] = String(s).split(':'); return +h * 60 + +m; };
export function run(x, s, cfg) {
  const none = !(s.useLong && s.long.length) && !(s.useShort && s.short.length);
  if (none) throw new Error('Add at least one long or short entry rule.');
  if (cfg.sizing === 'risk' && s.stopType === 'none') throw new Error('Sizing by risk needs a stop loss. Add a stop, or switch to a fixed size.');
  if (s.stopType !== 'none' && !(s.stop > 0)) throw new Error('The stop loss needs to be more than 0.');
  if (s.targetType !== 'none' && !(s.target > 0)) throw new Error('The take profit needs to be more than 0.');
  if (s.targetType === 'r' && s.stopType === 'none') throw new Error('A take profit in R needs a stop loss.');
  if (s.stopType === 'none' && s.targetType === 'none' && !s.exitOpposite && !(s.maxBars > 0) && !(s.session && s.dayFlat)) throw new Error('Trades would never close. Add a stop, a target or another exit.');
  if (!(cfg.balance > 0)) throw new Error('The starting balance needs to be more than 0.');
  const cache = {}, L = s.useLong ? signals(x, s.long, cache) : new Uint8Array(x.n), S = s.useShort ? signals(x, s.short, cache) : new Uint8Array(x.n);
  const A = atr(x, 14), acc = new Account(cfg), eq = new Float64Array(x.n), unit = cfg.inst.unit, ms = x.tf * 6e4;
  const a = mins(s.from), b = mins(s.to), useSes = s.session && x.tf < 1440 && a !== b;
  const within = t => { if (!useSes) return true; const m = Math.floor(t % 864e5 / 6e4); return a < b ? m >= a && m < b : m >= a || m < b; };
  const len = ((b - a + 1440) % 1440 || 1440) * 6e4;
  let first = 0, last = x.n - 1;
  while (first < x.n && s.start != null && x.t[first] < s.start) first++;
  while (last >= 0 && s.end != null && x.t[last] > s.end) last--;
  if (last - first < 1) throw new Error('There are no candles in that date range.');
  let want = 0, exit = null, tooSmall = 0, both = 0, blown = false, i;
  for (i = first; i <= last; i++) {
    // 1. The open: act on what was decided at the previous close.
    if (acc.pos && useSes && s.dayFlat && (!within(x.t[i]) || x.t[i] - x.t[i - 1] > len)) exit = 'session';
    if (acc.pos && exit) acc.close(x.o[i], i, exit);
    exit = null;
    if (want && !acc.pos && within(x.t[i])) {
      const e = x.o[i], sd = s.stopType === 'none' ? null : s.stop * (s.stopType === 'atr' ? A[i - 1] : unit);
      const td = s.targetType === 'none' ? null : s.target * (s.targetType === 'r' ? sd : s.targetType === 'atr' ? A[i - 1] : unit);
      if (!Number.isNaN(sd) && !Number.isNaN(td)) {
        const stop = sd == null ? null : acc.round(e - want * sd), target = td == null ? null : acc.round(e + want * td);
        if (!acc.open(want, e, i, { stop, target })) tooSmall++;
      }
    }
    want = 0;
    // 2. Inside the candle: stop and target.
    const hit = acc.check(x, i); if (hit?.both) both++;
    // 3. The close: decide what to do at the next open.
    if (acc.pos && useSes && s.dayFlat && !within(x.t[i] + ms)) acc.close(x.c[i], i, 'session');
    if (acc.pos && i === last) acc.close(x.c[i], i, 'end');
    const sig = L[i] === S[i] ? 0 : L[i] ? 1 : -1; // both at once cancels out
    if (acc.pos) {
      if (s.exitOpposite && sig === -acc.pos.dir) { exit = 'opposite'; want = sig; }
      else if (s.maxBars > 0 && i - acc.pos.i + 1 >= s.maxBars) exit = 'time';
    } else want = sig;
    if (want && useSes && !within(x.t[i] + ms)) want = 0;
    eq[i] = acc.equity(x.c[i]);
    if (eq[i] <= 0) { if (acc.pos) { acc.close(x.c[i], i, 'end'); eq[i] = acc.balance; } blown = true; break; }
  }
  const stopAt = Math.min(i, last);
  return { trades: acc.trades, equity: eq.subarray(first, stopAt + 1), first, last: stopAt, tooSmall, both, blown, stats: stats(acc.trades, cfg.balance, eq.subarray(first, stopAt + 1)), cache };
}

export function stats(trades, start, equity) {
  const w = trades.filter(t => t.net > 0), l = trades.filter(t => t.net < 0), sum = (a, k) => a.reduce((s, t) => s + t[k], 0), rs = trades.filter(t => t.r != null);
  let peak = start, dd = 0, ddPct = 0, streak = 0, worst = 0;
  for (const e of equity || trades.map(t => t.balance)) { if (e > peak) peak = e; dd = Math.max(dd, peak - e); ddPct = Math.max(ddPct, (peak - e) / peak * 100); }
  for (const t of trades) { streak = t.net < 0 ? streak + 1 : 0; worst = Math.max(worst, streak); }
  const net = sum(trades, 'net'), gw = sum(w, 'net'), gl = -sum(l, 'net'), n = trades.length;
  return { n, net, pct: net / start * 100, win: n ? w.length / n * 100 : null, pf: gl ? gw / gl : gw ? Infinity : null, avgR: rs.length ? sum(rs, 'r') / rs.length : null, exp: n ? net / n : null,
    avgWin: w.length ? gw / w.length : null, avgLoss: l.length ? -gl / l.length : null, dd, ddPct, worst, costs: sum(trades, 'cost'), wins: w.length, losses: l.length };
}

/* ---------- made-up practice data ---------- */
export function sample(kind) {
  let seed = kind === 'fx' ? 11 : 29;
  const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const g = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const f = kind === 'fx', tf = f ? 60 : 5, tick = f ? 0.00001 : 0.25, vol = f ? 0.0009 : 14, rows = [];
  let p = f ? 1.1 : 18000, drift = 0, day = Date.UTC(2023, 0, 2); const mean = p;
  for (let d = 0; d < (f ? 780 : 180); day += 864e5) {
    if ([0, 6].includes(new Date(day).getUTCDay())) continue; d++;
    if (!f) p += g() * vol * 3;
    for (let k = 0; k < (f ? 24 : 78); k++) {
      if (rnd() < 0.012) drift = g() * vol * 0.05;
      const busy = f ? (k > 6 && k < 17 ? 1.3 : 0.6) : (k < 12 || k > 66 ? 1.5 : 0.8), o = p; let h = o, l = o;
      for (let j = 0; j < 6; j++) { p += (drift + (mean - p) * 0.0004 + g() * vol * busy) / 6 * (j % 2 ? 1 : 1.4); h = Math.max(h, p); l = Math.min(l, p); }
      const q = z => +(Math.round(z / tick) * tick).toFixed(6);
      rows.push([day + (f ? k * 36e5 : 34200000 + k * 3e5), q(o), q(h), q(l), q(p), Math.round(900 * busy * (0.6 + rnd()))]);
    }
  }
  return fromRows(rows, tf);
}
