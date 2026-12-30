import * as E from './engine.js';
import { download, requestsFor, INTERVALS } from './feed.js';
import { Candles, Line, fmtTime, fmtDay } from './charts.js';

/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
function h(tag, props = {}, ...kids) { // text always goes in as text, never as HTML
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) if (k === 'class') e.className = v; else if (k === 'style' || k.startsWith('aria') || k === 'for') e.setAttribute(k, v); else if (k.startsWith('data-')) e.setAttribute(k, v); else e[k] = v;
  e.append(...kids.flat().filter(k => k != null && k !== false)); return e;
}
const usd = (v, d = 0) => (v < 0 ? '−$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const signed = (v, d = 0) => (v > 0 ? '+' : '') + usd(v, d), tone = v => v > 0 ? 'good' : v < 0 ? 'bad' : '';
const n = (v, d = 2) => v == null ? 'None' : v === Infinity ? 'No losses' : (v < 0 ? '−' : '') + Math.abs(v).toFixed(d), pct = v => v == null ? 'None' : n(v, 1) + '%', rr = v => v == null ? 'None' : (v > 0 ? '+' : '') + n(v) + 'R';
const clone = o => JSON.parse(JSON.stringify(o));
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem('backtest:' + k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem('backtest:' + k, JSON.stringify(v)); return true; } catch { return false; } }, del(k) { try { localStorage.removeItem('backtest:' + k); } catch {} } };
let noteTimer; function note(m, keep) { const e = $('#note'); e.textContent = m; e.hidden = false; clearTimeout(noteTimer); if (!keep) noteTimer = setTimeout(() => e.hidden = true, 7000); }
const opt = (list, val) => list.map(([v, t]) => h('option', { value: v, selected: String(v) === String(val) }, t));
const TF = { 1: '1 minute', 5: '5 minutes', 15: '15 minutes', 30: '30 minutes', 60: '1 hour', 240: '4 hours', 1440: '1 day' }, tfName = m => TF[m] || (m >= 10080 ? `${Math.round(m / 10080)} week${m >= 20160 ? 's' : ''}` : `${m} minutes`);
const WHY = { stop: 'Stop loss', target: 'Take profit', opposite: 'Opposite signal', time: 'Time limit', session: 'End of hours', end: 'End of test', manual: 'Closed by you' };
function csv(name, rows) { const a = h('a', { href: URL.createObjectURL(new Blob([rows.map(r => r.map(v => /[",\n]/.test(v = String(v ?? '')) ? `"${v.replace(/"/g, '""')}"` : v).join(',')).join('\n')], { type: 'text/csv' })), download: name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }

/* ---------- price files, kept in this browser ---------- */
let dbp; const db = () => dbp ||= new Promise((ok, no) => { const r = indexedDB.open('backtest', 1); r.onupgradeneeded = () => r.result.createObjectStore('files', { keyPath: 'id' }); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const tx = async (mode, f) => { const d = await db(); return new Promise((ok, no) => { const t = d.transaction('files', mode), q = f(t.objectStore('files')); t.oncomplete = () => ok(q.result); t.onerror = t.onabort = () => no(t.error); }); };
const files = [{ id: 'sample-fx', name: 'EUR/USD practice (made up)', inst: 'EURUSD', sample: 'fx' }, { id: 'sample-nq', name: 'Nasdaq practice (made up)', inst: 'MNQ', sample: 'nq' }];
let ds, x; // chosen file, and its candles at the chosen size

/* ---------- settings ---------- */
const over = (a, ap, op, b, bp) => ({ a: { k: a, p: ap }, op, b: { k: b, p: bp } });
const BASE = { long: [], short: [], useLong: true, useShort: true, stopType: 'atr', stop: 2, targetType: 'r', target: 2, exitOpposite: false, maxBars: 0, session: false, from: '09:30', to: '16:00', dayFlat: true, start: '', end: '' };
const preset = (long, o = {}) => ({ ...clone(BASE), long, short: E.mirror(long), ...o });
const PRESETS = {
  'Moving average cross': preset([over('ema', 20, 'xup', 'ema', 50)], { exitOpposite: true }),
  'RSI bounce': preset([over('rsi', 14, 'xup', 'num', 30)], { targetType: 'r', target: 1.5 }),
  '20-candle breakout': preset([over('close', undefined, 'xup', 'hh', 20), over('close', undefined, 'above', 'sma', 100)], { target: 3 }),
  'Bollinger reversal': preset([over('close', undefined, 'xup', 'bbl', 20)], { maxBars: 30 }),
  "Break of yesterday's range": preset([over('close', undefined, 'xup', 'pdh')], {}),
};
let S = { ...clone(BASE), ...store.get('rules', PRESETS['Moving average cross']) }, saved = store.get('saved', {}), sName = store.get('ruleName', 'Moving average cross');
let common = { balance: 10000, sizing: 'risk', riskPct: 1, size: 1, ...store.get('account', {}) }, perInst = store.get('markets', {});
const market = k => { const d = E.INSTRUMENTS[k]; return { spread: d.spread, slip: d.slip, fee: d.fee, rate: d.rate, contract: d.contract, tick: d.tick, ...perInst[k] }; };
function cfg() { const m = market(ds.inst), d = E.INSTRUMENTS[ds.inst], custom = ds.inst === 'CUSTOM'; const inst = { ...d, rate: +m.rate, contract: +m.contract, tick: +m.tick, costUnit: custom ? +m.tick : d.costUnit, digits: custom ? Math.min(8, (String(m.tick).split('.')[1] || '').length) : d.digits }; return { inst, ...common, spread: +m.spread, slip: +m.slip, fee: +m.fee }; }
function badAccount() {
  const c = cfg(); if (!(c.balance > 0)) return 'The starting balance needs to be more than 0.';
  if (c.sizing === 'risk' && !(c.riskPct > 0 && c.riskPct <= 100)) return 'Risk per trade needs to be between 0 and 100%.';
  if (c.sizing === 'fixed' && !(c.size >= c.inst.step)) return `The smallest size is ${c.inst.step} ${c.inst.sizeName}.`;
  if (!(c.inst.tick > 0) || !(c.inst.contract > 0) || !(c.inst.rate > 0)) return 'Check the market values: they need to be more than 0.';
  if ([c.spread, c.slip, c.fee].some(v => !(v >= 0))) return 'Costs need to be 0 or more.'; return null;
}

const num = (label, val, set, o = {}) => h('label', { class: 'fld' }, h('span', {}, label), h('input', { type: 'number', inputMode: 'decimal', step: 'any', min: 0, value: val, oninput: e => set(e.target.value === '' ? '' : +e.target.value), ...o }));
const sel = (label, list, val, set) => h('label', { class: 'fld' }, h('span', {}, label), h('select', { onchange: e => set(e.target.value) }, opt(list, val)));
const chk = (label, val, set) => h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: val, onchange: e => set(e.target.checked) }), label);

function accountForm(changed, redraw) {
  const d = E.INSTRUMENTS[ds.inst], m = market(ds.inst);
  const c = k => v => { common[k] = v; store.set('account', common); changed(); }, k = f => v => { perInst[ds.inst] = { ...perInst[ds.inst], [f]: v }; store.set('markets', perInst); changed(); };
  return h('section', {}, h('h3', {}, 'Account and costs'),
    h('div', { class: 'two' }, num('Starting balance ($)', common.balance, c('balance')), sel('Position size', [['risk', 'Risk % per trade'], ['fixed', 'Fixed size']], common.sizing, v => { c('sizing')(v); redraw(); })),
    h('div', { class: 'two' }, common.sizing === 'risk' ? num('Risk per trade (%)', common.riskPct, c('riskPct')) : num(`Size (${d.sizeName})`, common.size, c('size')),
      num(d.kind === 'forex' ? `Fee per lot ($, in and out)` : `Fee per contract ($, in and out)`, m.fee, k('fee'))),
    h('div', { class: 'two' }, num(`Spread (${d.costName})`, m.spread, k('spread')), num(`Slippage per fill (${d.costName})`, m.slip, k('slip'))),
    d.conv === 'fixed' && num(`US dollars per 1 ${ds.inst.slice(3)}`, m.rate, k('rate')),
    ds.inst === 'CUSTOM' && h('div', { class: 'two' }, num('Dollars per 1.0 price move', m.contract, k('contract')), num('Smallest price step', m.tick, k('tick'))),
    h('p', { class: 's soft' }, `${d.name}. These costs are starting guesses, so set them to what your broker charges.`));
}

/* ---------- shared result pieces ---------- */
const tile = (t, v, sub, cls = '') => h('div', {}, h('dt', {}, t), h('dd', { class: cls }, v, sub && h('small', {}, sub)));
function statTiles(st) {
  return h('dl', { class: 'stats', style: 'margin:0' },
    tile('Net profit', signed(st.net), pct(st.pct) + ' of the start', tone(st.net)), tile('Trades', st.n, `${st.wins} won, ${st.losses} lost`), tile('Win rate', pct(st.win)),
    tile('Average result', rr(st.avgR), st.exp == null ? '' : signed(st.exp, 2) + ' a trade', tone(st.avgR ?? st.exp)), tile('Profit factor', n(st.pf), 'won ÷ lost'),
    tile('Deepest drop', usd(st.dd), pct(st.ddPct) + ' at worst'), tile('Average win', st.avgWin == null ? 'None' : usd(st.avgWin), st.avgLoss == null ? '' : `loss ${usd(-st.avgLoss)}`), tile('Losses in a row', st.worst, 'longest run'), tile('Costs paid', usd(st.costs)));
}
function tradeTable(trades, data, c, onGo, tags) {
  const box = h('div', { class: 'scroll' }); let show = 50;
  const draw = () => {
    const list = trades.map((t, i) => [t, i]).reverse().slice(0, show);
    box.replaceChildren(h('table', {}, h('thead', {}, h('tr', {}, ['Entered', 'Side', 'Size', 'In', 'Out', 'Closed by', 'Result', 'R', ...(tags ? ['Setup'] : [])].map(s => h('th', { class: /Side|Closed|Setup/.test(s) ? 'l' : '' }, s)))),
      h('tbody', {}, list.map(([t]) => h('tr', { class: 'go2' }, h('td', {}, h('button', { class: 'link', title: 'Show on the chart', onclick: () => onGo(t) }, fmtTime(data.t[t.i0], data.tf))), h('td', { class: 'l' }, t.dir > 0 ? 'Long' : 'Short'), h('td', {}, t.size), h('td', {}, t.entry.toFixed(c.inst.digits)), h('td', {}, t.exit.toFixed(c.inst.digits)), h('td', { class: 'l' }, WHY[t.why]), h('td', { class: tone(t.net) }, signed(t.net, 2)), h('td', { class: tone(t.net) }, t.r == null ? '' : rr(t.r)), tags && h('td', { class: 'l' }, t.tag))))),
      trades.length > show ? h('button', { class: 'link', onclick: () => { show += 200; draw(); } }, `Show more (${trades.length - show} left)`) : '');
  }; draw(); return box;
}
const exportTrades = (trades, data, name) => csv(name, [['entered', 'closed', 'side', 'size', 'entry', 'exit', 'stop', 'target', 'closed by', 'before costs', 'costs', 'net', 'R', 'balance', 'setup'], ...trades.map(t => [fmtIso(data.t[t.i0]), fmtIso(data.t[t.i1]), t.dir > 0 ? 'long' : 'short', t.size, t.entry, t.exit, t.stop, t.target, WHY[t.why], t.gross.toFixed(2), t.cost.toFixed(2), t.net.toFixed(2), t.r?.toFixed(3), t.balance.toFixed(2), /^[=+\-@]/.test(t.tag) ? "'" + t.tag : t.tag])]);
const fmtIso = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
function readout(el, data, digits, keys = []) {
  let last; return i => { if (i === last) return; last = i; const j = i ?? data().end, d = data().x; if (!d) return; el.replaceChildren(h('span', { class: 'soft' }, fmtTime(d.t[j], d.tf)), ...['o', 'h', 'l', 'c'].map(k => h('span', { class: 'num' }, h('span', { class: 'soft' }, { o: 'Open ', h: 'High ', l: 'Low ', c: 'Close ' }[k]), d[k][j].toFixed(digits)))); };
}

/* ---------- rules ---------- */
let result = null, markStale = () => {};
const changed = () => { store.set('rules', S); markStale(); };
function operand(rule, side) {
  const o = rule[side], d = E.OPERANDS[o.k], hasP = d.p || o.k === 'num';
  return h('div', { class: 'op' + (hasP ? '' : ' solo') },
    h('select', { 'aria-label': side === 'a' ? 'Compare this' : 'With this', onchange: e => { const k = e.target.value; rule[side] = { k, p: k === 'num' ? (rule[side === 'a' ? 'b' : 'a'].k === 'rsi' ? 50 : 0) : E.OPERANDS[k].p }; changed(); drawRules(); } }, opt(Object.entries(E.OPERANDS).map(([k, v]) => [k, v.name]), o.k)),
    hasP && h('input', { type: 'number', step: 'any', min: o.k === 'num' ? undefined : 1, value: o.p, 'aria-label': o.k === 'num' ? 'Value' : 'Period in candles', oninput: e => { o.p = e.target.value === '' ? '' : +e.target.value; changed(); } }));
}
function ruleSide(key, use, title) {
  const list = S[key];
  return h('section', {}, h('div', { class: 'row sp' }, h('h3', {}, chk(title, S[use], v => { S[use] = v; changed(); drawRules(); })), S[use] && key === 'short' && S.long.length ? h('button', { class: 'link', onclick: () => { S.short = E.mirror(S.long); changed(); drawRules(); } }, 'Mirror long') : ''),
    S[use] && [list.length > 1 && h('p', { class: 's soft' }, 'All of these must be true at the same close.'), ...list.map((r, i) => h('div', { class: 'rule' }, operand(r, 'a'),
      h('div', { class: 'mid' }, h('select', { 'aria-label': 'Comparison', onchange: e => { r.op = e.target.value; changed(); } }, opt([['xup', 'crosses above'], ['xdn', 'crosses below'], ['above', 'is above'], ['below', 'is below']], r.op)), h('button', { class: 'btn q', 'aria-label': 'Remove this rule', onclick: () => { list.splice(i, 1); changed(); drawRules(); } }, 'Remove')), operand(r, 'b'))),
      h('div', {}, h('button', { class: 'link', onclick: () => { list.push(over('close', undefined, key === 'long' ? 'above' : 'below', 'sma', 50)); changed(); drawRules(); } }, 'Add a rule'))]);
}
function drawRules() {
  const d = E.INSTRUMENTS[ds.inst], form = $('#form'); const set = (k, re) => v => { S[k] = v; changed(); if (re) drawRules(); };
  const load = (name, src) => { S = { ...clone(BASE), ...clone(src), start: S.start, end: S.end }; sName = name; store.set('ruleName', name); changed(); drawRules(); };
  form.replaceChildren(
    h('label', { class: 'fld' }, h('span', {}, 'Strategy'), h('select', { onchange: e => { const [t, ...r] = e.target.value.split(':'), k = r.join(':'); load(k, t === 's' ? saved[k] : PRESETS[k]); } },
      h('optgroup', { label: 'Examples' }, opt(Object.keys(PRESETS).map(k => ['p:' + k, k]), (saved[sName] ? 's:' : 'p:') + sName)), Object.keys(saved).length ? h('optgroup', { label: 'Saved by you' }, opt(Object.keys(saved).map(k => ['s:' + k, k]), 's:' + sName)) : '')),
    h('div', { class: 'row' }, h('button', { class: 'link', onclick: () => { const k = prompt('Name this strategy', saved[sName] ? sName : '')?.trim(); if (!k) return; saved = { ...saved, [k]: clone(S) }; const ok = store.set('saved', saved); sName = k; store.set('ruleName', k); drawRules(); note(ok ? `Saved “${k}” in this browser.` : 'This browser would not save the strategy. Its storage may be full or turned off.'); } }, 'Save strategy'),
      saved[sName] && h('button', { class: 'link', onclick: () => { if (!confirm(`Delete “${sName}”?`)) return; delete saved[sName]; store.set('saved', saved); sName = 'Moving average cross'; load(sName, PRESETS[sName]); } }, 'Delete')),
    ruleSide('long', 'useLong', 'Buy when'), ruleSide('short', 'useShort', 'Sell short when'),
    h('section', {}, h('h3', {}, 'Exits'),
      h('div', { class: 'two' }, sel('Stop loss', [['atr', '× ATR (14)'], ['unit', d.unitName], ['none', 'None']], S.stopType, v => { if (v !== S.stopType) S.stop = v === 'atr' ? 2 : d.unitName === 'points' ? 40 : 20; set('stopType', 1)(v); }), S.stopType !== 'none' && num(S.stopType === 'atr' ? 'Times ATR' : `Distance (${d.unitName})`, S.stop, set('stop'))),
      h('div', { class: 'two' }, sel('Take profit', [['r', '× the stop (R)'], ['atr', '× ATR (14)'], ['unit', d.unitName], ['none', 'None']], S.targetType, v => { if (v !== S.targetType) S.target = v === 'unit' ? (d.unitName === 'points' ? 80 : 40) : v === 'atr' ? 3 : 2; set('targetType', 1)(v); }), S.targetType !== 'none' && num(S.targetType === 'unit' ? `Distance (${d.unitName})` : S.targetType === 'r' ? 'Times the stop' : 'Times ATR', S.target, set('target'))),
      num('Close after this many candles (0 for never)', S.maxBars, set('maxBars')), chk('Close and reverse on the opposite signal', S.exitOpposite, set('exitOpposite'))),
    h('section', {}, h('h3', {}, 'When to trade'),
      h('div', { class: 'two' }, h('label', { class: 'fld' }, h('span', {}, 'From date'), h('input', { type: 'date', value: S.start, onchange: e => set('start')(e.target.value) })), h('label', { class: 'fld' }, h('span', {}, 'To date'), h('input', { type: 'date', value: S.end, onchange: e => set('end')(e.target.value) }))),
      x.tf < 1440 && chk('Only trade between set hours', S.session, set('session', 1)),
      x.tf < 1440 && S.session && [h('div', { class: 'two' }, h('label', { class: 'fld' }, h('span', {}, 'Start'), h('input', { type: 'time', value: S.from, onchange: e => e.target.value && set('from')(e.target.value) })), h('label', { class: 'fld' }, h('span', {}, 'End'), h('input', { type: 'time', value: S.to, onchange: e => e.target.value && set('to')(e.target.value) }))), h('p', { class: 's soft' }, 'Uses the clock in your price file.'), chk('Close open trades at the end time', S.dayFlat, set('dayFlat'))]),
    accountForm(changed, drawRules),
    h('div', { class: 'go' }, h('p', { class: 'err s', id: 'err', role: 'alert' }), h('button', { class: 'btn', onclick: runRules }, 'Run backtest')));
}
const edited = () => { const f = o => JSON.stringify(Object.keys(BASE).filter(k => k !== 'start' && k !== 'end').map(k => o?.[k])); return f(S) !== f({ ...BASE, ...(saved[sName] || PRESETS[sName]) }); };
function runRules() {
  const err = $('#err'); err.textContent = ''; const c = cfg();
  try {
    const bad = badAccount(); if (bad) throw new Error(bad);
    const day = (s, add) => s ? Date.parse(s + 'T00:00:00Z') + add : null;
    result = E.run(x, { ...S, start: day(S.start, 0), end: day(S.end, 864e5 - 1) }, c); showResult(c);
  } catch (e) { err.textContent = e.message; markStale(); }
}
function showResult(c) {
  const out = $('#out'), r = result, st = r.stats, data = x; out.classList.remove('stale');
  markStale = () => { out.classList.add('stale'); const m = $('#stale'); if (m) m.hidden = false; };
  const warn = [];
  if (ds.sample) warn.push('These prices are made up, so the result says nothing about real markets. Add your own file under Prices.');
  if (r.blown) warn.push('The account ran out of money, so the test stopped early.');
  if (st.n && st.n < 30) warn.push(`Only ${st.n} trade${st.n === 1 ? '' : 's'}. That is too few to tell skill from luck.`);
  if (r.tooSmall) warn.push(`${r.tooSmall} signal${r.tooSmall === 1 ? ' was' : 's were'} skipped because the account was too small for ${c.inst.kind === 'futures' ? 'one contract' : 'the smallest size'} at this risk.`);
  if (r.both) warn.push(`${r.both} candle${r.both === 1 ? '' : 's'} reached both the stop and the target. Those count as losses at the stop. Smaller candles would settle which came first.`);
  const head = h('div', { class: 'panel' }, h('div', {}, h('h2', {}, `${sName}${edited() ? ' (edited)' : ''} on ${ds.name}`), h('p', { class: 'soft s' }, `${fmtDay(data.t[r.first])} to ${fmtDay(data.t[r.last])}, ${tfName(data.tf)} candles`)), h('p', { id: 'stale', class: 'err s', hidden: true }, 'You changed the settings. Run the backtest again to update this.'), statTiles(st), warn.length ? h('ul', { class: 's' }, warn.map(w => h('li', {}, w))) : '');
  if (!st.n) { out.replaceChildren(head, h('div', { class: 'panel' }, h('p', {}, r.tooSmall ? 'Every signal was skipped. Try a smaller contract, a larger balance or a closer stop.' : 'These rules never triggered on this data. Try loosening them or using a longer date range.'))); return; }
  const eqc = h('canvas', { id: 'eq', 'aria-label': 'Account value over time' }), ddc = h('canvas', { id: 'dd', 'aria-label': 'Drop from the highest account value so far' }), tp = h('div', { class: 'tip', hidden: true }), tp2 = h('div', { class: 'tip', hidden: true });
  let pk = c.balance; const eq = Array.from(r.equity), drop = eq.map(e => { pk = Math.max(pk, e); return (e - pk) / pk * 100; }), t = data.t.subarray(r.first, r.last + 1);
  const info = i => [[usd(eq[i]), 'account'], [n(drop[i], 1) + '%', 'from the peak']];
  const months = new Map(); for (const a of r.trades) { const d = new Date(data.t[a.i1]), k = d.toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }), m = months.get(k) || { n: 0, w: 0, net: 0 }; m.n++; m.w += a.net > 0; m.net += a.net; months.set(k, m); }
  const mx = Math.max(...[...months.values()].map(m => Math.abs(m.net))) || 1;
  const read = h('div', { class: 'read' }), cc = h('canvas', { class: 'candles', 'aria-label': 'Price chart with trades. Arrow keys scroll, plus and minus zoom.' });
  const seen = new Map(); for (const q of [...(S.useLong ? S.long : []), ...(S.useShort ? S.short : [])]) for (const o of [q.a, q.b]) if (E.OPERANDS[o.k].on) { const nm = E.OPERANDS[o.k].name + (o.p ? ' ' + o.p : ''); if (seen.size < 4 && !seen.has(nm)) seen.set(nm, E.series(x, o, r.cache)); }
  const chartPanel = h('div', { class: 'panel' }, h('div', { class: 'row sp' }, h('h2', {}, 'Trades on the chart'), h('div', { class: 'row' }, h('button', { class: 'btn q', onclick: () => step(-1) }, 'Previous trade'), h('button', { class: 'btn q', onclick: () => step(1) }, 'Next trade'))), read, seen.size ? h('div', { class: 'read' }, [...seen.keys()].map(k => h('span', { class: 'key' }, h('i'), k))) : '', h('div', { class: 'cv' }, cc), h('p', { class: 's soft' }, 'Arrows mark entries and circles mark exits. Drag to move, scroll or pinch to zoom.'));
  let cur = r.trades.length - 1; const go = (a, scroll) => { cur = r.trades.indexOf(a); chart.focus(a.i0, a.i1); if (scroll) chartPanel.scrollIntoView({ block: 'start' }); }, step = d => { cur = Math.min(r.trades.length - 1, Math.max(0, cur + d)); go(r.trades[cur]); };
  out.replaceChildren(head, h('div', { class: 'panel' }, h('h2', {}, 'Account value'), h('div', { class: 'cv' }, eqc, tp), h('h3', {}, 'Drop from the peak'), h('div', { class: 'cv' }, ddc, tp2)), chartPanel,
    h('div', { class: 'panel' }, h('h2', {}, 'Month by month'), h('div', { class: 'scroll months', tabIndex: 0 }, h('table', {}, h('thead', {}, h('tr', {}, ['Month', 'Trades', 'Win rate', 'Result', ''].map(s => h('th', {}, s)))), h('tbody', {}, [...months].map(([k, m]) => h('tr', {}, h('td', {}, k), h('td', {}, m.n), h('td', {}, pct(m.w / m.n * 100)), h('td', { class: tone(m.net) }, signed(m.net)), h('td', {}, h('div', { class: 'bar', 'aria-hidden': 'true' }, h('i', { class: m.net < 0 ? 'n' : 'p', style: `width:${Math.abs(m.net) / mx * 100}%` }))))))))),
    h('div', { class: 'panel' }, h('div', { class: 'row sp' }, h('h2', {}, 'All trades'), h('button', { class: 'btn q', onclick: () => exportTrades(r.trades, data, 'backtest-trades.csv') }, 'Download CSV')), tradeTable(r.trades, data, c, a => go(a, true))));
  const L1 = new Line(eqc, tp, { fmt: v => usd(v), info, base: c.balance, color: '--violet', axis: true }), L2 = new Line(ddc, tp2, { fmt: v => n(v, Math.abs(Math.min(...drop.slice(0, 1), -st.ddPct)) < 5 ? 1 : 0) + '%', info, base: 0, neg: true, color: '--dn', area: true }); L1.peer = L2; L2.peer = L1;
  L1.set(eq, t, data.tf); L2.set(drop, t, data.tf);
  const chart = new Candles(cc, { digits: c.inst.digits }); chart.readout = readout(read, () => chart, c.inst.digits); chart.trades = r.trades; chart.overlays = [...seen.values()].map(v => ({ v })); chart.setData(data); go(r.trades[cur]);
}

/* ---------- replay ---------- */
let R = null, rchart = null, timer = null, speed = store.get('speed', 700);
let ticket = { stop: '', rr: 2, type: 'market', price: '', tag: '', e1: 20, e2: 50, ...store.get('ticket', {}) };
const rKey = () => `replay:${ds.id}:${x.tf}`;
const saveR = () => { if (R && !store.set(rKey(), { i: R.i, start: R.start, order: R.order, done: R.done, cfg: R.acc.cfg, acc: { balance: R.acc.balance, pos: R.acc.pos, trades: R.acc.trades } }) && !R.warned) { R.warned = true; note('This browser is not saving your replay, so it will be lost if you leave the page.'); } };
const pause = () => { clearInterval(timer); timer = null; const b = $('#play'); if (b) b.textContent = 'Play'; };
function openReplay() {
  pause(); const s = store.get(rKey(), null); R = s && s.i < x.n ? { i: s.i, start: s.start, order: s.order, done: s.done, acc: new E.Account(s.cfg, s.acc) } : null; drawReplay();
}
function startReplay(i) {
  const bad = badAccount(); if (bad) { $('#rerr').textContent = bad; return; }
  R = { i, start: i, order: null, done: false, acc: new E.Account(cfg()) }; saveR(); drawReplay();
}
const minStart = () => Math.min(100, Math.floor(x.n / 3));
function drawReplay() {
  const root = $('#replay');
  if (!R) {
    const lo = minStart(), hi = x.n - 2, redraw = () => drawReplay(); let date = new Date(x.t[lo]).toISOString().slice(0, 10);
    root.replaceChildren(h('div', { class: 'panel' }, h('h2', {}, 'Practise on past prices'), h('p', {}, 'Pick a starting point. Everything after it stays hidden, and you reveal one candle at a time while placing practice trades.'),
      h('label', { class: 'fld', style: 'max-width:220px' }, h('span', {}, 'Start on'), h('input', { type: 'date', value: date, min: date, max: new Date(x.t[hi]).toISOString().slice(0, 10), onchange: e => date = e.target.value })),
      h('p', { class: 'err s', id: 'rerr', role: 'alert' }),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { const t = Date.parse(date + 'T00:00:00Z'); let i = x.t.findIndex(v => v >= t); if (!date || i < 0 || i > hi) { $('#rerr').textContent = `Choose a date between ${fmtDay(x.t[lo])} and ${fmtDay(x.t[hi])}.`; return; } startReplay(Math.max(lo, i)); } }, 'Start from this date'), h('button', { class: 'btn q', onclick: () => startReplay(lo + Math.floor(Math.random() * Math.max(1, (hi - lo) * .8))) }, 'Start somewhere random')),
      ds.sample ? h('p', { class: 's soft' }, 'These practice prices are made up. Add your own file under Prices to practise on a real market.') : ''),
      h('div', { class: 'panel' }, accountForm(() => {}, redraw)));
    return;
  }
  const c = R.acc.cfg, u = c.inst;
  if (ticket.stop === '' || ticket.for !== u.name + x.tf) { const a = E.atr(x, 14)[R.i] || x.h[R.i] - x.l[R.i] || u.unit; ticket.stop = +(a * 1.5 / u.unit).toPrecision(2); ticket.for = u.name + x.tf; }
  const read = h('div', { class: 'read' }), cv = h('canvas', { class: 'candles', 'aria-label': 'Replay price chart. Plus and minus zoom.' }), T = k => v => { ticket[k] = v; store.set('ticket', ticket); drawSide(); };
  const emas = h('div', { class: 'row s' }), lines = () => { rchart.overlays = [ticket.e1, ticket.e2].filter(p => p >= 1).map(p => ({ v: E.ema(x.c, Math.round(p)) })); rchart.draw(); };
  emas.append(...['e1', 'e2'].map((k, j) => h('label', { class: 'row nw' }, h('span', { class: 'key' }, h('i', { style: j ? 'border-color:var(--soft)' : '' }), 'EMA'), h('input', { type: 'number', min: 0, value: ticket[k], style: 'width:78px', 'aria-label': `Moving average ${j + 1} period`, oninput: e => { ticket[k] = +e.target.value; store.set('ticket', ticket); lines(); } }))));
  root.replaceChildren(h('div', { class: 'col flat' }, h('div', { class: 'panel' }, h('div', { class: 'row sp' }, h('div', { class: 'row' },
      h('button', { class: 'btn', id: 'step', onclick: () => { pause(); advance(); } }, 'Next candle'), h('button', { class: 'btn q', id: 'play', onclick: togglePlay }, 'Play'),
      h('select', { 'aria-label': 'Play speed', style: 'width:auto', onchange: e => { speed = +e.target.value; store.set('speed', speed); if (timer) { pause(); togglePlay(); } } }, opt([[1500, 'Slow'], [700, 'Normal'], [250, 'Fast'], [60, 'Very fast']], speed))), emas), read, h('div', { class: 'cv' }, cv),
      h('p', { class: 's soft' }, 'Press ', h('kbd', {}, '→'), ' for the next candle and ', h('kbd', {}, 'Space'), ' to play or pause. Drag the stop and target lines to move them.')), h('div', { id: 'rlog', class: 'panel' })),
    h('div', { class: 'panel', id: 'side' }));
  const side = $('#side'); side.append(h('div', { id: 'pos' }), h('section', { id: 'tick' }), h('section', {}, h('button', { class: 'btn q', id: 'finish', onclick: () => { if (R.acc.pos) R.acc.close(x.c[R.i], R.i, 'manual'); R.order = null; R.done = true; pause(); refresh(true); } }, 'Finish session'), h('button', { class: 'btn q', onclick: () => { if (R.acc.trades.length && !confirm('Start again? This clears the trades in this session.')) return; pause(); store.del(rKey()); R = null; drawReplay(); } }, 'New session')));
  const F = (k, l) => num(l, ticket[k], T(k));
  const priceBox = h('div', {}); const drawPrice = () => priceBox.replaceChildren(ticket.type === 'at' ? num('Order price', ticket.price, T('price')) : '');
  $('#tick').append(h('h3', {}, 'Place a trade'), sel('Order', [['market', 'At the current price'], ['at', 'Wait for a price']], ticket.type, v => { if (v === 'at') ticket.price = +x.c[R.i].toFixed(u.digits); T('type')(v); drawPrice(); }), priceBox, h('div', { class: 'two' }, F('stop', `Stop (${u.unitName})`), F('rr', 'Target (× stop)')),
    h('label', { class: 'fld' }, h('span', {}, 'Setup name (optional)'), h('input', { value: ticket.tag, maxLength: 40, oninput: e => T('tag')(e.target.value) })), h('p', { class: 's soft', id: 'sz' }), h('p', { class: 'err s', id: 'terr', role: 'alert' }), h('div', { class: 'two' }, h('button', { class: 'btn buy', onclick: () => place(1) }, 'Buy'), h('button', { class: 'btn sell', onclick: () => place(-1) }, 'Sell'))); drawPrice();
  rchart = new Candles(cv, { digits: u.digits }); rchart.noArrows = true; let lastEnd; const ro = () => readout(read, () => rchart, u.digits); let f = ro(); rchart.readout = i => { if (rchart.end !== lastEnd) { lastEnd = rchart.end; f = ro(); } f(i); }; rchart.setData(x, R.i); lines(); refresh(true);
}
const plan = (dir, entry) => { const u = R.acc.cfg.inst, sd = +ticket.stop > 0 ? ticket.stop * u.unit : null; const stop = sd ? R.acc.round(entry - dir * sd) : null; return { stop, target: sd && ticket.rr > 0 ? R.acc.round(entry + dir * sd * ticket.rr) : null, tag: ticket.tag.trim() }; };
function place(dir) {
  const err = $('#terr'), a = R.acc, c = a.cfg; err.textContent = ''; const now = x.c[R.i], at = ticket.type === 'at', entry = at ? a.round(+ticket.price) : now;
  if (at && !(entry > 0)) { err.textContent = 'Enter an order price.'; return; }
  const p = plan(dir, entry); if (c.sizing === 'risk' && p.stop == null) { err.textContent = 'Sizing by risk needs a stop.'; return; }
  if (!(a.sizeFor(entry, p.stop) > 0)) { err.textContent = `The account is too small for ${c.inst.kind === 'futures' ? 'one contract' : 'the smallest size'} at this risk. Use a closer stop, or start a new session with a smaller contract or more risk.`; return; }
  if (at && entry !== now) R.order = { dir, price: entry, limit: (now - entry) * dir > 0, ...p }; else a.open(dir, now, R.i, p);
  refresh(true);
}
function advance() {
  if (!R || R.done) return; if (R.i >= x.n - 1) { R.done = true; if (R.acc.pos) R.acc.close(x.c[R.i], R.i, 'end'); R.order = null; pause(); refresh(true); note('You reached the end of the price file.'); return; }
  const i = ++R.i, a = R.acc, before = a.trades.length;
  if (a.pos) a.check(x, i);
  else if (R.order) {
    const q = R.order, o = x.o[i], better = (q.price - o) * q.dir; // > 0: opened below a buy price
    const gap = q.limit ? better >= 0 : better <= 0, touch = x.l[i] <= q.price && x.h[i] >= q.price;
    if (gap || touch) {
      const ok = a.open(q.dir, gap ? o : q.price, i, { stop: q.stop, target: q.target, tag: q.tag, slipIn: q.limit ? 0 : 1 }); R.order = null;
      // We can't tell whether a target inside this candle came before the fill, so only the stop counts here.
      if (ok) { const t = a.check(x, i, { fromOpen: gap, allowTarget: gap }); if (!t) note(`${q.dir > 0 ? 'Bought' : 'Sold'} at ${ok.entry.toFixed(a.cfg.inst.digits)}.`); } else note('Your order was cancelled because the account is too small for that size.');
    }
  }
  const t = a.trades.length > before ? a.trades.at(-1) : null; if (t) note(`${WHY[t.why]}: ${signed(t.net, 2)}${t.r == null ? '' : ` (${rr(t.r)})`}.`);
  if (a.balance <= 0) { R.done = true; pause(); note('The account ran out of money, so this session is over.', true); }
  rchart.advance(i); refresh(!!t);
}
function togglePlay() { if (timer) return pause(); if (R.done) return; $('#play').textContent = 'Pause'; timer = setInterval(advance, speed); }
function refresh(full) {
  const a = R.acc, u = a.cfg.inst, p = a.pos, q = R.order; saveR();
  const drag = (o, k, dir, ref) => (v, done) => { v = a.round(v); const now = x.c[R.i], line = rchart.lines.find(l => l.id === k); // keep the stop and target on their own side of price
    const lim = ref ?? now, side = (v - lim) * dir * (k === 'stop' ? -1 : 1) > 0; if (side) o[k] = v; line.price = o[k]; if (done) refresh(); else drawSide(); };
  rchart.open = p; rchart.trades = a.trades; rchart.lines = [];
  const o = p || q; if (o) { rchart.lines.push({ id: 'entry', price: p ? p.entry : q.price, kind: 'entry', label: p ? (p.dir > 0 ? 'Long' : 'Short') : (q.dir > 0 ? 'Buy order' : 'Sell order') });
    for (const [k, l] of [['stop', 'Stop'], ['target', 'Target']]) if (o[k] != null) rchart.lines.push({ id: k, price: o[k], kind: k, label: l, drag: R.done ? null : drag(o, k, o.dir, p ? null : q.price) }); }
  rchart.draw(); drawSide(); if (full) drawLog();
}
function drawSide() {
  if (!R || !$('#pos')) return; const a = R.acc, u = a.cfg.inst, p = a.pos, q = R.order, now = x.c[R.i], f = v => v == null ? 'None' : v.toFixed(u.digits), bits = [];
  bits.push(h('dl', { class: 'stats', style: 'margin:0;grid-template-columns:1fr 1fr' }, tile('Account', usd(a.equity(now), 2), null), tile('This session', signed(a.equity(now) - a.cfg.balance, 2), null, tone(a.equity(now) - a.cfg.balance))));
  if (R.done) bits.push(h('p', { style: 'margin-top:12px' }, 'This session is finished. Your trades are listed with the chart.'));
  if (p) { const r = a.pnl(now); bits.push(h('section', { style: 'margin-top:14px' }, h('h3', {}, `${p.dir > 0 ? 'Long' : 'Short'} ${p.size} ${u.sizeName}`), h('p', { class: 'num ' + tone(r.net), style: 'font-size:20px;font-weight:600' }, signed(r.net, 2) + (p.risk ? ` (${rr(r.net / p.risk)})` : '')), h('p', { class: 's soft num' }, `In ${f(p.entry)}, stop ${f(p.stop)}, target ${f(p.target)}`),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { const t = a.close(now, R.i, 'manual'); note(`Closed: ${signed(t.net, 2)}.`); refresh(true); } }, 'Close trade'), p.stop != null && (now - p.entry) * p.dir > 0 && p.stop !== a.round(p.entry) && h('button', { class: 'btn q', onclick: () => { p.stop = a.round(p.entry); refresh(); } }, 'Stop to entry')))); }
  if (q) bits.push(h('section', { style: 'margin-top:14px' }, h('h3', {}, `Waiting to ${q.dir > 0 ? 'buy' : 'sell'} at ${f(q.price)}`), h('p', { class: 's soft num' }, `Stop ${f(q.stop)}, target ${f(q.target)}`), h('button', { class: 'btn q', onclick: () => { R.order = null; refresh(); } }, 'Cancel order')));
  $('#pos').replaceChildren(...bits); $('#tick').hidden = !!(p || q || R.done); $('#finish').hidden = R.done; $('#step').disabled = $('#play').disabled = R.done;
  const e = ticket.type === 'at' ? +ticket.price || now : now, pl = plan(1, e), sz = a.sizeFor(e, pl.stop); $('#sz').textContent = sz > 0 ? `Size: ${sz} ${u.sizeName}` + (pl.stop != null ? `, risking about ${usd(Math.abs(e - pl.stop) * a.value(e) * sz)} before costs.` : ' with no stop.') : pl.stop == null ? 'Add a stop to work out the size.' : 'This stop is too wide for the account at this risk.';
}
function drawLog() {
  const t = R.acc.trades, c = R.acc.cfg, el = $('#rlog'); if (!t.length) { el.replaceChildren(h('h2', {}, 'Your trades'), h('p', { class: 'soft' }, 'Trades you close will be listed and scored here.')); return; }
  el.replaceChildren(h('div', { class: 'row sp' }, h('h2', {}, 'Your trades'), h('button', { class: 'btn q', onclick: () => exportTrades(t, x, 'replay-trades.csv') }, 'Download CSV')), statTiles(E.stats(t, c.balance, [c.balance, ...t.map(v => v.balance)])), tradeTable(t, x, c, a => { rchart.focus(a.i0, a.i1); rchart.cv.scrollIntoView({ block: 'center' }); }, true));
}
addEventListener('keydown', e => {
  if (tab !== 'replay' || !R || R.done || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input,select,button:not(#step,#play)')) return;
  if (e.key === 'ArrowRight') { e.preventDefault(); pause(); advance(); } else if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); togglePlay(); }
});

/* ---------- prices tab ---------- */
async function keep(name, inst, data) { // returns false if this browser would not store it
  const rec = { id: 'f' + Date.now() + Math.random().toString(36).slice(2, 6), name, inst, data };
  let kept = true; try { await tx('readwrite', s => s.put(rec)); } catch { kept = false; }
  files.push(rec); await choose(rec.id, true); return kept;
}
const NOT_KEPT = 'This browser would not store the file, so it will be gone when you close the page.';
// What can be downloaded: the service's symbol, and the market it is tested as.
const FEEDS = { NASDAQ: { name: 'Nasdaq for MNQ (from QQQ)', symbol: 'QQQ', inst: 'MNQ', scale: 41, tick: 0.25, share: 0.2 }, XAUUSD: { name: 'Gold XAU/USD', symbol: 'XAU/USD', inst: 'XAUUSD' } };
for (const k in E.INSTRUMENTS) if (E.INSTRUMENTS[k].kind === 'forex' && !FEEDS[k]) FEEDS[k] = { name: E.INSTRUMENTS[k].name, symbol: E.INSTRUMENTS[k].name, inst: k };
const ymd = t => new Date(t).toISOString().slice(0, 10);
let want = { inst: 'NASDAQ', tf: 5, zone: 'America/New_York', from: ymd(Date.now() - 365 * 864e5), to: ymd(Date.now()), ...store.get('feed', {}) }, busy = null, feedText = '';
const feedSay = s => { feedText = s; const e = $('#feedmsg'); if (e) e.textContent = s; };
async function getPrices() {
  if (busy) return; const key = store.get('feedKey', '').trim(), from = Date.parse(want.from + 'T00:00:00Z'), to = Date.parse(want.to + 'T23:59:59Z'), tf = +want.tf;
  if (!key) return feedSay('Paste your Twelve Data key first.'); if (!(from < to)) return feedSay('Choose a start date before the end date.');
  const job = { ...want }, feed = FEEDS[job.inst], name = feed.name; busy = new AbortController(); feedSay('Starting…'); drawData();
  try {
    const { rows, problem } = await download({ symbol: feed.symbol, scale: feed.scale, tick: feed.tick, tf, from, to, zone: job.zone, key, signal: busy.signal, progress: p => feedSay(`${p.candles.toLocaleString()} candles so far${p.candles ? `, back to ${fmtDay(p.end)}` : ''}.${p.waiting ? ' Waiting a minute for the free limit to reset.' : ''}`) });
    if (to > Date.now() - 864e5) rows.pop(); // the newest candle may still be forming
    if (rows.length < 2) feedSay(problem || 'No candles came back for those dates.');
    else { const data = E.fromRows(rows, tf), kept = await keep(`${name}, ${tfName(tf)}`, feed.inst, data); feedSay([`Added ${data.n.toLocaleString()} candles, ${fmtDay(data.t[0])} to ${fmtDay(data.t[data.n - 1])}.`, problem && `The download ended early: ${problem}`, kept ? '' : NOT_KEPT].filter(Boolean).join(' ')); }
  } catch (e) { feedSay('The download failed: ' + e.message); }
  busy = null; if (tab === 'data') drawData();
}
function feedForm() {
  const est = h('p', { class: 's soft' }), about = h('p', { class: 's soft' }), set = k => v => { want[k] = v; store.set('feed', { inst: want.inst, tf: want.tf, zone: want.zone }); estimate(); }, date = (l, k) => h('label', { class: 'fld' }, h('span', {}, l), h('input', { type: 'date', value: want[k], max: ymd(Date.now()), onchange: e => set(k)(e.target.value) }));
  const estimate = () => { const r = requestsFor(0, (Date.parse(want.to) + 864e5 - Date.parse(want.from)) * (FEEDS[want.inst].share || 1), +want.tf); about.textContent = want.inst === 'NASDAQ' ? 'QQQ is a fund that tracks the same index as MNQ. Its price is multiplied by 41 to be close to Nasdaq points, so moves are realistic but levels won’t match your MNQ chart. It covers 9:30 to 16:00 New York time only. Tested as MNQ at $2 a point.' : want.inst === 'XAUUSD' ? 'Spot gold, tested at $100 per $1 move for one lot.' : ''; est.textContent = !(r > 0) ? '' : r > 800 ? 'That is more than the free daily limit. Choose fewer dates or larger candles.' : `About ${r} request${r > 1 ? 's' : ''}${r > 8 ? `, which takes around ${Math.ceil(r / 8) - 1} minute${r > 16 ? 's' : ''} on the free plan. Keep this page open` : ''}.`; }; estimate();
  return h('div', { class: 'panel' }, h('h2', {}, 'Download prices for me'),
    h('p', { class: 's soft' }, 'Prices come from Twelve Data. Create a free account at ', h('a', { href: 'https://twelvedata.com/', target: '_blank', rel: 'noopener noreferrer' }, 'twelvedata.com'), ' and paste your key here. The free plan is for personal use. Weekend prices are left out, because the market is closed.'),
    h('label', { class: 'fld' }, h('span', {}, 'Your Twelve Data key'), h('input', { type: 'password', autocomplete: 'off', value: store.get('feedKey', ''), oninput: e => e.target.value.trim() ? store.set('feedKey', e.target.value.trim()) : store.del('feedKey') })),
    h('div', { class: 'two' }, sel('Market', Object.entries(FEEDS).map(([k, v]) => [k, v.name]), want.inst, set('inst')), sel('Candle size', Object.keys(INTERVALS).map(k => [k, tfName(k)]), want.tf, set('tf'))), about,
    h('div', { class: 'two' }, date('From', 'from'), date('To', 'to')),
    sel('Clock', [['UTC', 'UTC'], ['America/New_York', 'New York time'], ['Europe/London', 'London time']], want.zone, set('zone')), est,
    h('div', { class: 'row' }, busy ? h('button', { class: 'btn q', onclick: () => busy?.abort() }, 'Stop and keep what I have') : h('button', { class: 'btn', onclick: getPrices }, 'Download prices')), h('p', { id: 'feedmsg', role: 'status', class: 's' }, feedText),
    h('p', { class: 's soft' }, 'The key is saved in this browser and sent only to Twelve Data. Real futures prices are not available here, so add those as files.'));
}
async function addFiles(list) {
  for (const f of list) {
    try {
      const { data, skipped, duplicates, unsureDates } = E.parseCSV(await f.text()), g = E.guessInstrument(f.name);
      const kept = await keep(f.name.replace(/\.\w+$/, ''), g || 'CUSTOM', data);
      note([`Added ${data.n.toLocaleString()} candles from ${f.name}.`, g ? `Market set to ${E.INSTRUMENTS[g].name}.` : 'I could not tell the market from the file name, so please choose it below.', skipped ? `${skipped} unreadable row${skipped > 1 ? 's were' : ' was'} left out.` : '', duplicates ? `${duplicates} repeated row${duplicates > 1 ? 's were' : ' was'} left out.` : '', unsureDates ? 'Dates like 01/02 were read as month first. Check that the range below looks right.' : '', kept ? '' : NOT_KEPT].filter(Boolean).join(' '), true);
    } catch (e) { note(`${f.name}: ${e.message}`, true); }
  }
  drawData();
}
function drawData() {
  const pick = h('input', { type: 'file', accept: '.csv,.txt,.tsv,text/csv,text/plain', multiple: true, hidden: true, onchange: e => { addFiles([...e.target.files]); e.target.value = ''; } });
  const drop = h('div', { class: 'drop', ondragover: e => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'), ondrop: e => { e.preventDefault(); drop.classList.remove('over'); addFiles([...e.dataTransfer.files]); } }, h('p', {}, 'Drop price files here, or'), h('button', { class: 'btn', onclick: () => pick.click() }, 'Choose CSV files'), pick, h('p', { class: 's soft' }, 'Needs a date, open, high, low and close for each candle. Exports from TradingView, MetaTrader and NinjaTrader work as they are.'));
  $('#data').replaceChildren(h('div', { class: 'panel' }, h('h2', {}, 'Your price files'), drop, files.map(f => h('div', { class: 'item' }, h('div', {}, h('b', {}, f.name), h('p', { class: 's soft' }, f.data ? `${f.data.n.toLocaleString()} candles of ${tfName(f.data.tf)}, ${fmtDay(f.data.t[0])} to ${fmtDay(f.data.t[f.data.n - 1])}` : 'Included so you can try the app. Not real prices.')),
      f.sample ? h('span', { class: 'soft s' }, E.INSTRUMENTS[f.inst].name) : h('select', { 'aria-label': `Market for ${f.name}`, onchange: e => setInst(f, e.target.value) }, opt(Object.entries(E.INSTRUMENTS).map(([k, v]) => [k, v.name]), f.inst)),
      h('div', { class: 'row' }, f === ds ? h('span', { class: 's soft' }, 'In use') : h('button', { class: 'btn q', onclick: () => choose(f.id, true).then(drawData) }, 'Use'), !f.sample && h('button', { class: 'btn q', onclick: () => remove(f) }, 'Delete')))),
    h('p', { class: 's soft' }, 'Files stay in this browser on this device. Nothing is uploaded, so keep your originals.')), feedForm(),
    h('div', { class: 'panel' }, h('h2', {}, 'How trades are worked out'), h('ul', {}, ['Rules are checked when a candle closes, and trades open at the next candle’s open.', 'If a candle reaches both your stop and your target, it counts as the stop.', 'If price jumps past your stop overnight or on news, you get the worse opening price.', 'Spread and slippage are taken off each result as a cost. They don’t move your entry, stop or target on the chart.', 'Overnight swap, margin limits and futures contract rolls are not included.', 'Past results don’t show what will happen next. A strategy tuned until it looks good on one file often fails on another.'].map(s => h('li', {}, s)))));
}
const dropReplays = f => { try { Object.keys(localStorage).filter(k => k.startsWith(`backtest:replay:${f.id}:`)).forEach(k => localStorage.removeItem(k)); } catch {} };
async function setInst(f, k) { f.inst = k; dropReplays(f); // a replay sized for another market no longer makes sense
  try { await tx('readwrite', s => s.put(f)); } catch {} if (f === ds) load(); drawData(); }
async function remove(f) { if (!confirm(`Delete “${f.name}” from this browser?`)) return; try { await tx('readwrite', s => s.delete(f.id)); } catch { note('The file could not be deleted. Please try again.'); return; } files.splice(files.indexOf(f), 1); dropReplays(f); if (f === ds) await choose(files[0].id, true); drawData(); fillPick(); }

/* ---------- choosing data and tabs ---------- */
let tab = 'rules', dirty = {};
function fillPick() {
  $('#ds').replaceChildren(...opt(files.map(f => [f.id, f.name]), ds.id));
  const b = ds.data.tf; $('#tf').replaceChildren(...opt([b, ...Object.keys(TF).map(Number).filter(t => t > b && t % b === 0)].map(t => [t, tfName(t)]), x.tf));
}
function load(tf = x?.tf) {
  const b = ds.data.tf; x = E.resample(ds.data, tf > b && TF[tf] && tf % b === 0 ? tf : b);
  store.set('pick', { id: ds.id, tf: x.tf }); fillPick(); dirty = { rules: true, replay: true }; show(tab);
}
async function choose(id, base) { pause(); ds = files.find(f => f.id === id) || files[0]; ds.data ||= E.sample(ds.sample); load(base ? 0 : undefined); }
function show(t) {
  tab = t; if (t !== 'replay') pause(); for (const k of ['rules', 'replay', 'data']) $('#' + k).hidden = k !== t;
  document.querySelectorAll('nav button').forEach(b => b.dataset.tab === t ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  if (t === 'data') drawData();
  if (t === 'rules' && dirty.rules) { dirty.rules = false; markStale = () => {}; $('#rules').replaceChildren(h('div', { class: 'panel', id: 'form' }), h('div', { class: 'col', id: 'out' }, h('div', { class: 'panel' }, h('p', {}, 'Set your rules, then press Run backtest.')))); drawRules(); if (x.n < 150000) runRules(); }
  else if (t === 'rules') drawRules();
  if (t === 'replay') { if (dirty.replay) { dirty.replay = false; openReplay(); } else if (!R) drawReplay(); }
  if (location.hash.slice(1) !== t) history.replaceState(null, '', '#' + t);
}
$('nav').addEventListener('click', e => { const t = e.target.dataset.tab; if (t) show(t); });
$('#ds').onchange = e => choose(e.target.value, true); $('#tf').onchange = e => { pause(); load(+e.target.value); };
(async () => {
  try { files.push(...await tx('readonly', s => s.getAll())); } catch { note('This browser is not letting the app store files, so anything you add will be gone when you close the page.', true); }
  const p = store.get('pick', {}); tab = ['rules', 'replay', 'data'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'rules';
  ds = files.find(f => f.id === p.id) || files[0]; ds.data ||= E.sample(ds.sample); load(p.tf);
})();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
