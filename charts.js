// Canvas charts: candles you can pan, zoom and trade on, and a simple line chart.
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const p2 = n => String(n).padStart(2, '0'), MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmtDay = t => { const d = new Date(t); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
export const fmtTime = (t, tf) => { const d = new Date(t); return fmtDay(t) + (tf < 1440 ? ` ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` : ''); };
export function ticks(lo, hi, n) {
  const span = hi - lo; if (!(span > 0)) return [lo];
  const raw = span / n, m = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find(k => k * m >= raw) * m, out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(v);
  return out;
}
function fit(cv) {
  const r = cv.getBoundingClientRect(), k = devicePixelRatio || 1, w = Math.round(r.width * k), h = Math.round(r.height * k);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const g = cv.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, r.width, r.height); g.font = '12px Figtree, system-ui, sans-serif'; g.textBaseline = 'middle';
  return [g, r.width, r.height];
}
const all = new Set();
const redraw = () => all.forEach(c => c.cv.isConnected ? c.draw() : all.delete(c));
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', redraw);
document.fonts?.ready.then(redraw);
function mount(c) { all.add(c); c.ro = new ResizeObserver(() => c.draw()); c.ro.observe(c.cv); }

export class Candles {
  // readout(i) is told which candle is under the pointer, or null.
  constructor(cv, { digits = 2, readout = () => {} } = {}) {
    Object.assign(this, { cv, digits, readout, x: null, end: -1, right: 0, bw: 8, lines: [], trades: [], overlays: [], hover: null });
    this.AX = 68; this.AY = 24; this.bind(); mount(this);
  }
  setData(x, end = x.n - 1) { this.x = x; this.end = end; this.right = end + 4; this.draw(); }
  // Reveal one more candle, following along unless the reader has scrolled back.
  advance(end) { const follow = this.right >= this.end; if (follow) this.right += end - this.end; this.end = end; this.draw(); }
  focus(a, b) { const w = this.cv.clientWidth - this.AX, n = Math.max(b - a + 1, 1); this.bw = Math.min(14, Math.max(2, w / (n * 1.6 + 24))); this.right = Math.round((a + b) / 2 + w / this.bw / 2); this.clamp(); this.draw(); }
  clamp() { const vis = (this.cv.clientWidth - this.AX) / this.bw; this.right = Math.min(Math.max(this.right, Math.min(vis * .5, this.end + 4)), this.end + vis * .6); }
  px(i) { return this.w - this.AX - (this.right - i + .5) * this.bw; }
  at(px) { return Math.round(this.right + .5 - (this.w - this.AX - px) / this.bw); }
  py(p) { return 10 + (this.hi - p) / (this.hi - this.lo) * (this.h - this.AY - 20); }
  price(y) { return this.hi - (y - 10) / (this.h - this.AY - 20) * (this.hi - this.lo); }
  draw() {
    const { x } = this; if (!x || !this.cv.clientWidth) return;
    const [g, w, h] = fit(this.cv); this.w = w; this.h = h;
    const pw = w - this.AX, ph = h - this.AY, a = Math.max(0, Math.floor(this.right - pw / this.bw) - 1), b = Math.min(this.end, Math.ceil(this.right) + 1);
    if (!this.drag?.line) {
      let lo = Infinity, hi = -Infinity;
      for (let i = a; i <= b; i++) { if (x.l[i] < lo) lo = x.l[i]; if (x.h[i] > hi) hi = x.h[i]; }
      if (lo === Infinity) { lo = hi = x.c[this.end]; }
      const span = hi - lo || Math.abs(hi) * .001 || 1;
      // Keep nearby order lines in view without squashing the candles.
      for (const l of this.lines) if (l.price > lo - span && l.price < hi + span) { lo = Math.min(lo, l.price); hi = Math.max(hi, l.price); }
      const pad = (hi - lo || span) * .05; this.lo = lo - pad; this.hi = hi + pad;
    }
    const C = { ink: css('--ink'), soft: css('--soft'), rule: css('--rule'), up: css('--up'), dn: css('--dn'), line: css('--violet'), bg: css('--card') };
    g.lineWidth = 1; g.strokeStyle = C.rule; g.fillStyle = C.soft; g.textAlign = 'left';
    for (const v of ticks(this.lo, this.hi, Math.max(3, ph / 64))) { const y = Math.round(this.py(v)) + .5; if (y > ph - 4) continue; g.beginPath(); g.moveTo(0, y); g.lineTo(pw, y); g.stroke(); g.fillText(v.toFixed(this.digits), pw + 6, y); }
    // Time labels: the clock within a day, the date when the day changes.
    let lastX = -99; const every = Math.max(1, Math.ceil(76 / this.bw)); g.textAlign = 'center';
    let pd = null;
    for (let i = Math.ceil(a / every) * every; i <= b; i += every) {
      const X = this.px(i); if (X < 24 || X > pw - 20 || X - lastX < 60) continue; lastX = X;
      const d = new Date(x.t[i]), day = Math.floor(x.t[i] / 864e5), s = x.tf >= 1440 || day !== pd ? `${d.getUTCDate()} ${MON[d.getUTCMonth()]}${x.tf >= 1440 ? ' ' + String(d.getUTCFullYear()).slice(2) : ''}` : `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
      pd = day; g.fillText(s, X, ph + 13);
    }
    g.save(); g.beginPath(); g.rect(0, 0, pw, ph); g.clip();
    const cw = Math.max(1, Math.min(this.bw * .7, this.bw - 2 > 0 ? this.bw - 2 : this.bw));
    for (const up of [1, 0]) {
      g.fillStyle = g.strokeStyle = up ? C.up : C.dn; g.beginPath();
      for (let i = a; i <= b; i++) if ((x.c[i] >= x.o[i] ? 1 : 0) === up) { const X = Math.round(this.px(i)) + .5; g.moveTo(X, this.py(x.h[i])); g.lineTo(X, this.py(x.l[i])); }
      g.stroke();
      if (cw > 1.4) for (let i = a; i <= b; i++) if ((x.c[i] >= x.o[i] ? 1 : 0) === up) { const X = Math.round(this.px(i)) + .5, y = this.py(Math.max(x.o[i], x.c[i])); g.fillRect(X - cw / 2, y, cw, Math.max(1, this.py(Math.min(x.o[i], x.c[i])) - y)); }
    }
    g.lineWidth = 2; g.lineJoin = 'round';
    this.overlays.forEach((o, k) => {
      g.strokeStyle = k % 2 ? C.soft : C.line; g.setLineDash(k > 1 ? [5, 4] : []); g.beginPath(); let on = false;
      for (let i = a; i <= b; i++) { const v = o.v[i]; if (!(v === v)) { on = false; continue; } on ? g.lineTo(this.px(i), this.py(v)) : g.moveTo(this.px(i), this.py(v)); on = true; }
      g.stroke();
    });
    g.setLineDash([]);
    for (const t of this.trades) {
      if (t.i1 < a || t.i0 > b) continue; const X0 = this.px(t.i0), Y0 = this.py(t.entry), X1 = this.px(t.i1), Y1 = this.py(t.exit);
      g.strokeStyle = C.ink; g.lineWidth = 1.5; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X0, Y0); g.lineTo(X1, Y1); g.stroke(); g.setLineDash([]);
      this.arrow(g, X0, Y0, t.dir, C); g.fillStyle = C.bg; g.strokeStyle = C.ink; g.beginPath(); g.arc(X1, Y1, 4.5, 0, 7); g.fill(); g.stroke();
    }
    if (this.open) this.arrow(g, this.px(this.open.i), this.py(this.open.entry), this.open.dir, C);
    g.restore();
    const tags = [];
    for (const l of this.lines) {
      const y = this.py(l.price); if (y < 0 || y > ph) continue; const col = l.kind === 'target' ? C.up : l.kind === 'stop' ? C.dn : C.ink;
      g.strokeStyle = col; g.lineWidth = 1.5; g.setLineDash(l.kind === 'entry' ? [] : [6, 4]); g.beginPath(); g.moveTo(0, y); g.lineTo(pw, y); g.stroke(); g.setLineDash([]);
      g.textAlign = 'left'; const s = l.label + (l.drag ? '  ↕' : ''), tw = g.measureText(s).width + 14;
      let ty = y; for (const q of tags) if (Math.abs(q - ty) < 22) ty = q + (y >= q ? 22 : -22); tags.push(ty);
      g.fillStyle = C.bg; g.fillRect(8, ty - 10, tw, 20); g.lineWidth = 1; g.strokeRect(8.5, ty - 9.5, tw, 19); g.fillStyle = C.ink; g.fillText(s, 15, ty);
      this.chip(g, l.price, y, C);
    }
    const last = x.c[this.end], ly = this.py(last); if (ly > 0 && ly < ph && !this.lines.some(l => Math.abs(this.py(l.price) - ly) < 16)) this.chip(g, last, ly, C);
    if (this.hover && this.hover.x < pw) {
      const i = Math.min(b, Math.max(a, this.at(this.hover.x))), X = Math.round(this.px(i)) + .5, Y = this.hover.y;
      g.strokeStyle = C.soft; g.lineWidth = 1; g.setLineDash([2, 3]); g.beginPath(); g.moveTo(X, 0); g.lineTo(X, ph); if (Y < ph) { g.moveTo(0, Y); g.lineTo(pw, Y); } g.stroke(); g.setLineDash([]);
      if (Y < ph) this.chip(g, this.price(Y), Y, C); this.readout(i);
    } else this.readout(null);
  }
  arrow(g, X, Y, dir, C) { g.fillStyle = C.ink; g.strokeStyle = C.bg; g.lineWidth = 2; g.beginPath(); g.moveTo(X, Y); g.lineTo(X - 7, Y + 12 * dir); g.lineTo(X + 7, Y + 12 * dir); g.closePath(); g.stroke(); g.fill(); }
  chip(g, p, y, C) { g.fillStyle = C.ink; g.fillRect(this.w - this.AX + 1, y - 9, this.AX - 1, 18); g.fillStyle = C.bg; g.textAlign = 'left'; g.fillText(p.toFixed(this.digits), this.w - this.AX + 6, y + .5); }
  near(y, tol) { let best = null, d = tol; for (const l of this.lines) if (l.drag) { const k = Math.abs(this.py(l.price) - y); if (k < d) { d = k; best = l; } } return best; }
  zoom(f, px) { const w = this.w - this.AX, nb = Math.min(40, Math.max(1.2, this.bw * f)), i = this.right - (w - px) / this.bw; this.bw = nb; this.right = i + (w - px) / nb; this.clamp(); this.draw(); }
  bind() {
    const cv = this.cv, pts = new Map(), pos = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    cv.tabIndex = 0;
    // On touch, vertical swipes scroll the page unless they start on an order line.
    cv.addEventListener('touchstart', e => { if (this.x && this.near(pos(e.touches[0]).y, 20)) e.preventDefault(); }, { passive: false });
    cv.addEventListener('pointerdown', e => {
      if (!this.x) return; const p = pos(e); pts.set(e.pointerId, p); cv.setPointerCapture(e.pointerId);
      if (pts.size === 1) { const line = this.near(p.y, e.pointerType === 'touch' ? 20 : 8); this.drag = { line, x: p.x, right: this.right }; } else this.drag = null;
      this.hover = p; this.draw();
    });
    cv.addEventListener('pointermove', e => {
      if (!this.x) return; const p = pos(e), was = pts.get(e.pointerId);
      if (was && pts.size === 2) { const o = [...pts].find(([k]) => k !== e.pointerId)[1], d0 = Math.abs(was.x - o.x), d1 = Math.abs(p.x - o.x); pts.set(e.pointerId, p); if (d0 > 8 && d1 > 8) this.zoom(d1 / d0, (p.x + o.x) / 2); return; }
      if (was) { pts.set(e.pointerId, p); if (this.drag?.line) { const v = this.price(Math.min(this.h - this.AY, Math.max(0, p.y))); this.drag.line.price = v; this.drag.line.drag(v, false); } else if (this.drag) { this.right = this.drag.right - (p.x - this.drag.x) / this.bw; this.clamp(); } }
      cv.style.cursor = this.near(p.y, 8) ? 'ns-resize' : 'crosshair'; this.hover = p; this.draw();
    });
    const up = e => { pts.delete(e.pointerId); const l = this.drag?.line; this.drag = null; if (l) l.drag(l.price, true); if (e.pointerType === 'touch') this.hover = null; this.draw(); };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', () => { if (!pts.size) { this.hover = null; this.draw(); } });
    cv.addEventListener('wheel', e => { if (!this.x) return; e.preventDefault(); if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { this.right += e.deltaX / this.bw; this.clamp(); this.draw(); } else this.zoom(Math.exp(-e.deltaY * .0015), pos(e).x); }, { passive: false });
    cv.addEventListener('keydown', e => {
      const k = { ArrowLeft: -10, ArrowRight: 10 }[e.key]; if (!this.x) return;
      if (k && !this.noArrows) { this.right += k; this.clamp(); this.draw(); } else if (e.key === '+' || e.key === '=') this.zoom(1.25, this.w / 2); else if (e.key === '-') this.zoom(.8, this.w / 2); else return; e.preventDefault();
    });
  }
}

// One line over time. opts: {fmt, tip(i) -> [[value,label]...], area, base, color}
export class Line {
  constructor(cv, tipEl, opts) {
    Object.assign(this, { cv, tipEl, ...opts, v: [], hover: null }); cv.tabIndex = 0;
    const set = i => { this.hover = i == null ? null : Math.min(this.v.length - 1, Math.max(0, i)); this.peer && (this.peer.hover = this.hover, this.peer.draw()); this.draw(); this.tip(); };
    cv.addEventListener('pointermove', e => { const r = cv.getBoundingClientRect(); set(Math.round((e.clientX - r.left) / (r.width - 68) * (this.v.length - 1))); });
    cv.addEventListener('pointerleave', () => set(null)); cv.addEventListener('blur', () => set(null));
    cv.addEventListener('keydown', e => { const s = Math.max(1, Math.round(this.v.length / 60)), k = { ArrowLeft: -s, ArrowRight: s }[e.key]; if (k) { e.preventDefault(); set((this.hover ?? this.v.length - 1) + k); } });
    mount(this);
  }
  set(v, t, tf) { this.v = v; this.t = t; this.tf = tf; this.hover = null; this.tipEl.hidden = true; this.draw(); }
  tip() {
    const i = this.hover, el = this.tipEl; if (i == null) { el.hidden = true; return; }
    el.replaceChildren(); const d = document.createElement('div'); d.textContent = fmtTime(this.t[i], this.tf); d.className = 'soft'; el.append(d);
    for (const [v, l] of this.info(i)) { const r = document.createElement('div'), b = document.createElement('b'); b.textContent = v; r.append(b, ' ' + l); el.append(r); }
    el.hidden = false; const X = this.X(i), w = el.offsetWidth; el.style.left = Math.max(0, X + 14 + w > this.w ? X - w - 14 : X + 14) + 'px';
  }
  X(i) { return i / Math.max(1, this.v.length - 1) * (this.w - 68); }
  draw() {
    const { v } = this; if (!v.length || !this.cv.clientWidth) return; const [g, w, h] = fit(this.cv); this.w = w; const pw = w - 68, top = 8, ph = h - (this.axis ? 24 : 8) - top;
    let lo = this.base ?? Infinity, hi = this.base ?? -Infinity; for (const a of v) { if (a < lo) lo = a; if (a > hi) hi = a; } if (hi === lo) { hi += 1; lo -= this.neg ? 1 : 0; }
    const Y = a => top + (hi - a) / (hi - lo) * ph, col = css(this.color); g.lineWidth = 1; g.fillStyle = css('--soft'); g.strokeStyle = css('--rule');
    for (const a of ticks(lo, hi, Math.max(2, ph / 46))) { const y = Math.round(Y(a)) + .5; g.beginPath(); g.moveTo(0, y); g.lineTo(pw, y); g.stroke(); g.textAlign = 'left'; g.fillText(this.fmt(a), pw + 6, y); }
    if (this.base != null) { g.strokeStyle = css('--line'); const y = Math.round(Y(this.base)) + .5; g.beginPath(); g.moveTo(0, y); g.lineTo(pw, y); g.stroke(); }
    if (this.axis) { const n = Math.max(2, Math.floor(pw / 130)); for (let k = 0; k <= n; k++) { const i = Math.round(k / n * (v.length - 1)); g.textAlign = k === 0 ? 'left' : k === n ? 'right' : 'center'; g.fillText(fmtDay(this.t[i]), this.X(i), h - 9); } }
    g.beginPath(); const step = v.length / (pw * 2);
    if (step <= 1) v.forEach((a, i) => i ? g.lineTo(this.X(i), Y(a)) : g.moveTo(this.X(i), Y(a)));
    else for (let k = 0; k < pw * 2; k++) { const s = Math.floor(k * step), e = Math.min(v.length, Math.floor((k + 1) * step) + 1); let a = Infinity, b = -Infinity; for (let i = s; i < e; i++) { if (v[i] < a) a = v[i]; if (v[i] > b) b = v[i]; } const X = k / 2; if (!k) g.moveTo(X, Y(v[0])); g.lineTo(X, Y(a)); g.lineTo(X, Y(b)); }
    g.strokeStyle = col; g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();
    if (this.area) { g.lineTo(pw, Y(this.base)); g.lineTo(0, Y(this.base)); g.closePath(); g.globalAlpha = .14; g.fillStyle = col; g.fill(); g.globalAlpha = 1; }
    if (this.hover != null) { const X = this.X(this.hover), y = Y(v[this.hover]); g.strokeStyle = css('--soft'); g.lineWidth = 1; g.beginPath(); g.moveTo(X, 0); g.lineTo(X, top + ph); g.stroke(); g.fillStyle = col; g.strokeStyle = css('--card'); g.lineWidth = 2; g.beginPath(); g.arc(X, y, 5, 0, 7); g.fill(); g.stroke(); }
  }
}
