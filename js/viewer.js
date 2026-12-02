// Full-screen reader: page turns, setlist flow, Draw mode.
import * as R from './render.js';
import * as ink from './ink.js';
import { S, saveSettings, esc } from './store.js';
import * as ui from './ui.js';
import * as db from './db.js';

const $ = s => document.querySelector(s);
const viewer = $('#viewer'), stage = $('#stage');
// Everything on the page sits in #zoomer, which pinch-zoom scales and pans (transform-origin: top left).
const zoomer = document.createElement('div'); zoomer.id = 'zoomer'; stage.append(zoomer);
const Z = { z: 1, tx: 0, ty: 0, key: '' };

const V = { half: false, open: false, ids: [], idx: 0, page: 1, name: '', drawing: false, gen: 0, slots: [], onClose: null };
const sid = () => V.ids[V.idx];
const score = () => S.scores.get(sid());
const dpr = () => Math.min(devicePixelRatio || 1, 3);

function geom() {
  const W = stage.clientWidth, H = stage.clientHeight;
  const two = S.settings.twoUp && !S.settings.halfTurns && W > H && W >= 700;
  return { W, H, two, bw: two ? Math.floor(W / 2) : W, bh: H };
}
const step = () => (geom().two ? 2 : 1);
const lastStart = n => (geom().two ? 1 + 2 * Math.floor((n - 1) / 2) : n);
const halfOn = () => S.settings.halfTurns && !V.drawing && !geom().two;
// What the top half shows during a half-page turn: the next page, or the next song's first page.
function halfTarget() {   // half-page turns stay inside one PDF; the last page turns to the next song whole
  const n = score().pageCount || 1;
  return V.page < n ? { id: sid(), p: V.page + 1 } : null;
}

// ---------- open / close ----------
export function openViewer({ ids, idx = 0, page = 1, name = '', onClose, askPassword }) {
  V.askPassword = askPassword;
  V.ids = ids.filter(id => S.scores.has(id));
  if (!V.ids.length) return;
  Object.assign(V, { half: false, open: true, idx: Math.min(idx, V.ids.length - 1), page, name, onClose });
  viewer.hidden = false;
  viewer.classList.toggle('night', !!S.settings.night);
  setDrawing(false);
  ink.resetUndo();
  showBars(false);   // menus stay out of the way until you tap the top of the page
  history.pushState({ viewer: 1 }, '');
  wake(true);
  loadScore();
}
export function closeViewer(fromHistory) {
  if (!V.open) return;
  V.open = false;
  try { localStorage.removeItem('ns-resume'); } catch {}   // closed on purpose: don't reopen next time
  ink.cancel();
  setDrawing(false);
  viewer.hidden = true;
  zoomer.innerHTML = ''; V.slots = []; Z.key = ''; setZoom(1, 0, 0);
  stripThumbs.clear(); stripFor = ''; strip.innerHTML = ''; stripQ = [];
  R.want([], []);
  wake(false);
  if (!fromHistory && history.state?.viewer) history.back();
  V.onClose?.();
  window.dispatchEvent(new Event('viewerclosed'));
}
window.addEventListener('popstate', () => { if (V.open) closeViewer(true); });

let lock = null;
async function wake(on) {
  try {
    if (on && 'wakeLock' in navigator && document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen');
    else if (!on && lock) { await lock.release(); lock = null; }
  } catch {}
}
// Coming back after the app was in the background: iOS may have wiped drawn pages to save memory
// (they would show blank), so draw what's on screen fresh, marks too.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  if (V.open) wake(true);
  if (hiddenAt && Date.now() - hiddenAt > 1500) {
    R.flushPages();
    if (V.open) { V.slots.forEach(sl => { sl.key = ''; }); show(); }
  }
  hiddenAt = 0;
});
window.addEventListener('pageshow', e => { if (e.persisted && V.open) { R.flushPages(); show(); } });

async function loadScore() {
  const id = sid(), s = score();
  ink.loadMarks(id).then(() => { if (sid() === id) refreshInk(); });
  show();
  if (!s.pageCount) {
    try { const d = await R.getDoc(id); s.pageCount = d.numPages; if (sid() === id) show(); } catch {}   // the page itself explains what's wrong
  }
  // Have the next song's marks ready too.
  if (V.ids[V.idx + 1]) { ink.loadMarks(V.ids[V.idx + 1]); R.getDoc(V.ids[V.idx + 1]).catch(() => {}); }   // open the next song now
}

// ---------- drawing pages ----------
function makeSlot() {
  const el = document.createElement('div'); el.className = 'slot';
  const paper = document.createElement('div'); paper.className = 'paper';
  const inkC = document.createElement('canvas'); inkC.className = 'ink';
  el.append(paper);
  return { el, paper, ink: inkC, sid: null, page: 0, w: 0, h: 0, key: '' };
}

function attach(slot, e, id, page) {
  e.canvas.style.cssText = '';
  slot.half = null; slot.hi = false; slot.paper.classList.remove('halfp');
  slot.sid = id; slot.page = page; slot.w = e.cssW; slot.h = e.cssH; slot.key = e.key; slot.crop = e.crop;
  slot.paper.style.width = e.cssW + 'px'; slot.paper.style.height = e.cssH + 'px';
  slot.paper.replaceChildren(e.canvas, slot.ink);
  ink.drawInk(slot.ink, id, page, e.cssW, e.cssH, e.crop);
}
function placeholder(slot, g, id, page) {
  const w = Math.round(Math.min(g.bw, g.bh * 0.773)), h = Math.round(w / 0.773);
  slot.sid = id; slot.page = page; slot.w = 0; slot.key = ''; slot.paper.classList.remove('halfp');
  slot.paper.style.width = w + 'px'; slot.paper.style.height = h + 'px';
  slot.paper.innerHTML = '<div class="spin"></div>';
  setTimeout(() => { const sp = slot.paper.querySelector('.spin'); if (sp) sp.textContent = 'Loading…'; }, 250);
  // Still not there after 2 s: offer an instant reload (the watchdog is also working on it).
  setTimeout(() => {
    const sp = slot.paper.querySelector('.spin'); if (!sp || slot.sid !== id || slot.page !== page) return;
    slot.paper.innerHTML = '<button class="retry">Taking longer than usual.<br><b>Tap to reload</b></button>';
    slot.paper.querySelector('.retry').addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); R.restartEngine('tap to reload'); show(); });
  }, 2000);
}
// A page that couldn't be drawn: start the engine fresh and try once more by itself; if that fails too,
// show a big Tap to try again (never a silent blank page).
let autoRetryKey = '';
function failed(slot, gen, err) {
  if (gen !== V.gen || !V.open) return;
  const kind = R.errorKind(err), id = sid();
  if (kind === 'password') {
    slot.paper.innerHTML = '<button class="retry">This PDF is password-protected.<br><b>Tap to enter the password</b></button>';
    slot.paper.querySelector('.retry').addEventListener('pointerdown', async e => {
      e.stopPropagation(); e.preventDefault();
      if (await V.askPassword?.(id)) { R.forgetDoc(id); show(); }
    });
    return;
  }
  if (kind === 'invalid') {
    slot.paper.innerHTML = '<div class="retry">This file can’t be opened as a PDF.<br><small>It may be damaged. Export or download it again, then add it again.</small></div>';
    return;
  }
  const key = `${sid()}|${V.page}|${V.half}`;
  if (autoRetryKey !== key) { autoRetryKey = key; R.restartEngine('page failed'); setTimeout(() => { if (V.open) show(); }, 200); return; }
  slot.paper.innerHTML = '<button class="retry">Couldn’t draw this page.<br><b>Tap to try again</b></button>';
  slot.paper.querySelector('.retry').addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); autoRetryKey = ''; R.restartEngine('tap to retry'); show(); });
}

function show() {
  if (!V.open) return;
  const gen = ++V.gen;
  const g = geom(), s = score(), id = sid(), d = dpr();
  const n = s.pageCount || 1;
  V.page = Math.max(1, Math.min(V.page, n));
  try { localStorage.setItem('ns-resume', JSON.stringify({ ids: V.ids, idx: V.idx, page: V.page, name: V.name, at: Date.now() })); } catch {}
  const zk = `${id}|${V.page}|${V.half}|${g.two}`;   // a new page (or layout) starts unzoomed
  if (zk !== Z.key) { Z.key = zk; if (Z.z !== 1) setZoom(1, 0, 0); }
  if (V.half) { const t = halfOn() && halfTarget(); if (t) return showHalf(gen, g, d, t); V.half = false; }
  const pages = g.two ? [V.page, V.page + 1 <= n ? V.page + 1 : 0] : [V.page];

  stage.classList.toggle('two', g.two);
  while (V.slots.length < pages.length) { const sl = makeSlot(); V.slots.push(sl); zoomer.append(sl.el); }
  while (V.slots.length > pages.length) V.slots.pop().el.remove();

  const req = [], keep = [];
  const add = (rid, p) => req.push({ id: rid, p, bw: g.bw, bh: g.bh, dpr: d });
  pages.forEach(p => p && add(id, p));
  pages.forEach(p => p && keep.push(R.keyOf(id, p, g.bw, g.bh, d)));
  // Prefetch: the next two pages and the previous turn.
  const st = pages.length;
  for (let i = 1; i <= 2; i++) if (V.page + st - 1 + i <= n) add(id, V.page + st - 1 + i);
  for (let i = 1; i <= st; i++) if (V.page - i >= 1) add(id, V.page - i);
  // Near the end of a song in a setlist, get the next song's first page(s) ready.
  const nextId = V.ids[V.idx + 1];
  if (nextId && V.page + st * 2 > n) { add(nextId, 1); if (st === 2) add(nextId, 2); }
  const prevId = V.ids[V.idx - 1], pn = S.scores.get(prevId)?.pageCount;
  if (prevId && pn && V.page === 1) { const ls = lastStart(pn); add(prevId, ls); if (st === 2 && ls + 1 <= pn) add(prevId, ls + 1); }

  // Anything already rendered goes on screen right now, before asking for the rest.
  pages.forEach((p, i) => {
    const sl = V.slots[i];
    if (!p) { sl.sid = null; sl.page = 0; sl.paper.replaceChildren(); sl.paper.style.width = '0px'; return; }
    const e = R.peek(R.keyOf(id, p, g.bw, g.bh, d));
    if (e) attach(sl, e, id, p); else if (sl.sid !== id || sl.page !== p || !sl.w) placeholder(sl, g, id, p);
  });
  const proms = R.want(req, keep);
  let k = 0;
  pages.forEach((p, i) => {
    if (!p) return;
    const pr = proms[k++];
    const sl = V.slots[i];
    if (sl.key === R.keyOf(id, p, g.bw, g.bh, d)) return;
    pr.then(e => { if (gen === V.gen && V.open) attach(sl, e, id, p); }).catch(err => { if (err?.message !== 'dropped') failed(sl, gen, err); });
  });
  updateChrome(pages.filter(Boolean));
}

// Half-page turn: one paper, top half = next page (or next song), bottom half = this page.
function showHalf(gen, g, d, tgt) {
  const id = sid(), n = score().pageCount || 1;
  stage.classList.remove('two');
  while (V.slots.length < 1) { const sl = makeSlot(); V.slots.push(sl); zoomer.append(sl.el); }
  while (V.slots.length > 1) V.slots.pop().el.remove();
  const sl = V.slots[0];
  const r = (rid, p) => ({ id: rid, p, bw: g.bw, bh: g.bh, dpr: d });
  const req = [r(id, V.page), r(tgt.id, tgt.p)];
  const tn = S.scores.get(tgt.id).pageCount || 1;
  if (tgt.p + 1 <= tn) req.push(r(tgt.id, tgt.p + 1));
  else if (tgt.id === id && V.ids[V.idx + 1]) req.push(r(V.ids[V.idx + 1], 1));
  if (V.page > 1) req.push(r(id, V.page - 1));
  const kc = R.keyOf(id, V.page, g.bw, g.bh, d), kt = R.keyOf(tgt.id, tgt.p, g.bw, g.bh, d);
  const ec = R.peek(kc), et = R.peek(kt);
  if (ec && et) attachHalf(sl, ec, et, tgt);
  const proms = R.want(req, [kc, kt]);
  if (!(ec && et)) {
    placeholder(sl, g, id, V.page);
    Promise.all([proms[0], proms[1]]).then(([a, b]) => { if (gen === V.gen && V.open && V.half) attachHalf(sl, a, b, tgt); }).catch(err => { if (err?.message !== 'dropped') failed(sl, gen, err); });
  }
  updateChrome([V.page], tgt);
}
// Each page sits exactly where it sits when shown on its own (pages can differ in size and trimming), so
// nothing moves when the turn completes: top = the next page in its own full-page spot, cut off at the line;
// bottom = this page in its own spot. The split is stored as a fraction of this page's height.
function attachHalf(sl, ec, et, tgt) {
  const id = sid();
  const BW = sl.el.clientWidth, BH = sl.el.clientHeight;            // the whole music area
  const cX = Math.round((BW - ec.cssW) / 2), cY = Math.round((BH - ec.cssH) / 2);   // this page, shown alone
  const tX = Math.round((BW - et.cssW) / 2), tY = Math.round((BH - et.cssH) / 2);   // next page, shown alone
  const sc = score(), page = V.page;
  const lo = cY + ec.cssH * 0.1, hi = cY + ec.cssH * 0.9;
  let split = Math.round(cY + ec.cssH * (sc.splits?.[page] ?? 0.5));
  sl.sid = null; sl.page = 0; sl.w = 0; sl.key = 'half';   // no drawing on a split page
  sl.half = null;
  sl.paper.classList.add('halfp');
  sl.paper.style.width = BW + 'px'; sl.paper.style.height = BH + 'px';
  const box = (cls, top, h) => { const b = document.createElement('div'); b.className = 'hw ' + cls; b.style.top = top + 'px'; b.style.height = h + 'px'; return b; };
  const place = (c, w, h, left, top) => { c.style.cssText = `width:${w}px;height:${h}px;left:${left}px;top:${top}px`; return c; };
  const top = box('top', 0, split), bot = box('bot', split, BH - split);
  const inkT = document.createElement('canvas'), inkB = document.createElement('canvas');
  inkT.className = inkB.className = 'ink';
  top.append(place(et.canvas, et.cssW, et.cssH, tX, tY), place(inkT, et.cssW, et.cssH, tX, tY));
  bot.append(place(ec.canvas, ec.cssW, ec.cssH, cX, cY - split), place(inkB, ec.cssW, ec.cssH, cX, cY - split));
  // The orange line can be dragged; where it sits is remembered for this page of this score.
  const handle = document.createElement('div');
  handle.className = 'hsplit'; handle.style.top = split + 'px';
  const setSplit = y => {
    split = Math.round(Math.max(lo, Math.min(hi, y)));
    top.style.height = split + 'px'; bot.style.top = split + 'px'; bot.style.height = (BH - split) + 'px';
    ec.canvas.style.top = inkB.style.top = (cY - split) + 'px';
    handle.style.top = split + 'px';
  };
  sl.half = {
    lineY: () => sl.paper.getBoundingClientRect().top + split * Z.z,
    drag: clientY => setSplit((clientY - sl.paper.getBoundingClientRect().top) / Z.z),
    on: v => handle.classList.toggle('drag', v),
    save: () => { (sc.splits ||= {})[page] = Math.round((split - cY) / ec.cssH * 1000) / 1000; db.put('scores', sc); },
  };
  sl.paper.replaceChildren(top, bot, handle);
  ink.loadMarks(tgt.id).then(() => ink.drawInk(inkT, tgt.id, tgt.p, et.cssW, et.cssH, et.crop));
  ink.drawInk(inkB, id, V.page, ec.cssW, ec.cssH, ec.crop);
}

function refreshInk() { for (const sl of V.slots) if (sl.w) ink.drawInk(sl.ink, sl.sid, sl.page, sl.w, sl.h, sl.crop); }

function updateChrome(pages, half) {
  const s = score(), n = s.pageCount || 1;
  buildStrip();
  strip.querySelectorAll('.vthumb').forEach(b => b.classList.toggle('cur', pages.includes(+b.dataset.p)));
  $('#vTitle').textContent = s.title;
  const bits = [];
  if (s.composer) bits.push(s.composer);
  if (V.ids.length > 1) bits.push(`Song ${V.idx + 1} of ${V.ids.length}${V.name ? ' · ' + V.name : ''}`);
  $('#vSub').textContent = bits.join(' · ');
  $('#vSongs').hidden = V.ids.length < 2;
  $('#vPage').textContent = half ? (half.id === sid() ? `Page ${pages[0]} → ${half.p} of ${n}` : `Page ${pages[0]} of ${n} → next song`)
    : pages.length > 1 ? `Pages ${pages[0]}–${pages[1]} of ${n}` : `Page ${pages[0]} of ${n}`;
  const sl = $('#vSlider'); sl.max = n; sl.value = V.page; sl.disabled = n < 2;
  $('#vNight').classList.toggle('on', !!S.settings.night);
  $('#vTwo').classList.toggle('on', !!S.settings.twoUp);
  $('#vHalf').classList.toggle('on', !!S.settings.halfTurns);
  // What comes next in the setlist: only in the bottom menu bar (nothing may cover the music).
  const nx = S.scores.get(V.ids[V.idx + 1]);
  $('#vNext').textContent = V.ids.length < 2 ? '' : nx ? `Next: ${V.idx + 2}. ${nx.title}` : 'Last song in the set';
}

// ---------- navigation ----------
export function next() {
  const n = score().pageCount || 1;
  if (halfOn()) {
    // Half-page turns: the first press swaps in the top half of what comes next, the second finishes the turn.
    if (!V.half) {
      if (halfTarget()) { V.half = true; show(); showBars(false); return; }
    } else V.half = false;
  }
  if (V.page + step() <= n) { V.page += step(); show(); }
  else if (V.idx < V.ids.length - 1) { V.idx++; V.page = 1; ink.cancel(); loadScore(); }
  else return flash('r');
  if (!V.drawing) showBars(false);
}
export function prev() {
  if (V.half) { V.half = false; show(); return; }
  if (V.page > 1) { V.page = Math.max(1, V.page - step()); show(); }
  else if (V.idx > 0) { V.idx--; V.page = lastStart(score().pageCount || 1); ink.cancel(); loadScore(); }
  else return flash('l');
  if (!V.drawing) showBars(false);
}
function flash(side) {
  const f = $('#edgeFlash'); f.className = side; void f.offsetWidth; f.classList.add('go');
}
function goTo(idx, page = 1) { V.half = false; V.idx = idx; V.page = page; ink.cancel(); loadScore(); }

function showBars(on) {
  clearTimeout(V.barTimer);
  viewer.classList.toggle('bars-off', !on);
  if (on) stripShown();
}

// ---------- page strip (bottom menu bar, PDFs with 3+ pages) ----------
// Small page previews to swipe through and tap to jump. Only there while the menus are open, and the previews
// are drawn one at a time when nothing else is being drawn, so page turns never wait for them.
const strip = $('#vStrip');
const stripThumbs = new Map();   // "id|page" -> small canvas, kept while the reader is open
let stripFor = '', stripObs = null, stripQ = [], stripBusy = false;
function buildStrip() {
  const id = sid(), n = score().pageCount || 0;
  const key = `${id}|${n}`;
  if (stripFor === key) return;
  stripFor = key;
  stripObs?.disconnect(); stripQ = [];
  strip.innerHTML = '';
  strip.hidden = n < 3;
  if (n < 3) return;
  stripObs = new IntersectionObserver(entries => {
    for (const en of entries) if (en.isIntersecting) { stripQ.push(+en.target.dataset.p); stripObs.unobserve(en.target); }
    drawStrip();
  }, { root: strip, rootMargin: '0px 300px' });
  for (let p = 1; p <= n; p++) {
    const b = document.createElement('button');
    b.className = 'vthumb'; b.dataset.p = p;
    b.innerHTML = `<canvas width="156" height="202"></canvas><span>${p}</span>`;
    const c = stripThumbs.get(`${id}|${p}`);
    if (c) paintThumb(b.firstChild, c); else stripObs.observe(b);
    strip.append(b);
  }
}
function paintThumb(target, src) {
  target.width = src.width; target.height = src.height;
  target.getContext('2d').drawImage(src, 0, 0);
}
async function drawStrip() {
  if (stripBusy) return;
  stripBusy = true;
  try {
    while (stripQ.length && V.open && !viewer.classList.contains('bars-off')) {
      // newest requests first (where the strip is now), and skip previews that were flown past
      const id = sid(), p = stripQ.pop(), k = `${id}|${p}`;
      if (stripThumbs.has(k)) continue;
      const item = strip.querySelector(`.vthumb[data-p="${p}"]`);
      if (item && !nearView(item)) { stripObs.observe(item); continue; }
      await R.whenIdle();   // the music always comes first
      if (sid() !== id) break;
      try {
        const c = await Promise.race([R.pageThumb(id, p, 156), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 4000))]);
        stripThumbs.set(k, c);
        const el = strip.querySelector(`.vthumb[data-p="${p}"] canvas`);
        if (el && sid() === id) paintThumb(el, c);
      } catch {}
    }
  } finally { stripBusy = false; }
}
function showStripCurrent() {
  const cur = strip.querySelector('.vthumb.cur');
  if (cur && !strip.hidden) strip.scrollLeft = cur.offsetLeft - strip.clientWidth / 2 + cur.offsetWidth / 2;
}
const nearView = el => { const r = el.getBoundingClientRect(), s = strip.getBoundingClientRect(); return r.right > s.left - 400 && r.left < s.right + 400; };
function stripShown() {
  buildStrip();
  if (strip.hidden) return;
  const cur = strip.querySelector('.vthumb.cur');
  if (cur) strip.scrollLeft = cur.offsetLeft - strip.clientWidth / 2 + cur.offsetWidth / 2;
  drawStrip();
}
strip.addEventListener('click', e => {
  const b = e.target.closest('.vthumb'); if (!b) return;
  V.half = false; V.page = +b.dataset.p; show(); showBars(false);
});

function setDrawing(on) {
  V.drawing = on;
  if (on && V.half) { V.half = false; show(); }
  viewer.classList.toggle('drawing', on);
  $('#drawBar').hidden = !on;
  $('#drawHint').hidden = !on;
  if (!on) ink.toggleStampPicker(false);
  if (on) { showBars(false); ink.updateBar(); if (S.settings.tool === 'stamp') ink.toggleStampPicker(true); }
}

// ---------- input ----------
function slotAt(e) {
  for (const sl of V.slots) {
    if (!sl.w) continue;
    const r = sl.paper.getBoundingClientRect();
    if (e.clientX >= r.left - 30 && e.clientX <= r.right + 30 && e.clientY >= r.top - 30 && e.clientY <= r.bottom + 30) return sl;
  }
  return null;
}

// Dragging the half-page split line. Handled for the whole screen (not just the thin line), following the
// finger anywhere until it lifts, so it works however iPad Safari routes touches.
let splitDrag = null;
function startSplitDrag(e) {
  const h = V.slots[0]?.half;
  if (!V.half || !h || Math.abs(e.clientY - h.lineY()) > 36) return false;
  splitDrag = { id: e.pointerId, h };
  h.on(true);
  try { stage.setPointerCapture(e.pointerId); } catch {}
  return true;
}
const splitMove = e => { if (splitDrag && e.pointerId === splitDrag.id) { e.preventDefault(); splitDrag.h.drag(e.clientY); } };
const splitEnd = e => {
  if (!splitDrag || e.pointerId !== splitDrag.id) return;
  splitDrag.h.on(false); splitDrag.h.save(); splitDrag = null;
};
window.addEventListener('pointermove', splitMove, { passive: false });
window.addEventListener('pointerup', splitEnd);
window.addEventListener('pointercancel', splitEnd);
// iPad Safari sometimes sends only touch events once a gesture starts; follow those too.
window.addEventListener('touchmove', e => { if (splitDrag) { e.preventDefault(); splitDrag.h.drag(e.touches[0].clientY); } }, { passive: false });
window.addEventListener('touchend', e => { if (splitDrag && !e.touches.length) splitEnd({ pointerId: splitDrag.id }); });

// ---------- zoom ----------
function setZoom(z, tx, ty, animate) {
  Z.z = z; Z.tx = tx; Z.ty = ty;
  zoomer.style.transition = animate ? 'transform .2s ease' : '';
  zoomer.style.transform = z === 1 && !tx && !ty ? '' : `translate(${tx}px, ${ty}px) scale(${z})`;
  viewer.classList.toggle('zoomed', z > 1.001);
}
function clampPan() {
  const W = stage.clientWidth, H = stage.clientHeight;
  Z.tx = Math.min(0, Math.max(W - W * Z.z, Z.tx));
  Z.ty = Math.min(0, Math.max(H - H * Z.z, Z.ty));
}
function resetZoom() { setZoom(1, 0, 0, true); sharpen(); }
// Zoomed in, the page is drawn again at the higher resolution so the music stays crisp.
let sharpT;
function sharpen() {
  clearTimeout(sharpT);
  sharpT = setTimeout(() => {
    if (!V.open || V.half) return;
    const q = Math.min(Z.z, 3);
    if (q <= 1.15) { if (V.slots.some(sl => sl.hi)) show(); return; }
    const g = geom(), d = dpr(), gen = V.gen;
    const slots = V.slots.filter(sl => sl.w);
    const list = slots.map(sl => ({ id: sl.sid, p: sl.page, bw: g.bw, bh: g.bh, dpr: Math.round(d * q * 4) / 4, hi: true }));
    const keep = list.map(r => R.keyOf(r.id, r.p, r.bw, r.bh, r.dpr)).concat(slots.map(sl => sl.key));
    R.want(list, keep).forEach((pr, i) => pr.then(e => {
      if (gen !== V.gen || !V.open || Z.z <= 1.15) return;
      attach(slots[i], e, list[i].id, list[i].p); slots[i].hi = true;
    }).catch(() => {}));
  }, 150);
}

// ---------- touches ----------
// Two fingers: pinch to zoom, move to scroll (in Draw mode too: one finger or the Pencil draws).
// Zoomed in: one finger drags the page around; a quick tap still turns the page.
const pts = new Map();
let pinch = null, pan = null, swallow = false, gesture = null, zraf = 0, penTap = null;
// A Pencil stroke (even one that started just off the page) never swipes pages; only a quick Pencil tap navigates.
const gesture_pen = (e, dx, dy) => e.pointerType === 'pen' && Math.hypot(dx, dy) > 14;
const local = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
function startPinch() {
  ink.cancel(); gesture = null; pan = null;
  if (splitDrag) splitEnd({ pointerId: splitDrag.id });
  const [a, b] = [...pts.values()];
  pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx0: (a.x + b.x) / 2, my0: (a.y + b.y) / 2, z0: Z.z, tx0: Z.tx, ty0: Z.ty };
}
function movePinch() {
  const [a, b] = [...pts.values()];
  const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  // A resting hand isn't a pinch: two fingers must clearly spread or slide first (then zoom starts from there).
  if (!pinch.live) {
    if (Math.abs(d - pinch.d0) < 24 && Math.hypot(mx - pinch.mx0, my - pinch.my0) < 24) return;
    pinch.live = true;
    Object.assign(pinch, { d0: d || 1, mx0: mx, my0: my, z0: Z.z, tx0: Z.tx, ty0: Z.ty });
  }
  const z = Math.max(0.8, Math.min(5, pinch.z0 * d / pinch.d0));
  const cx = (pinch.mx0 - pinch.tx0) / pinch.z0, cy = (pinch.my0 - pinch.ty0) / pinch.z0;   // page point under the fingers
  Z.z = z; Z.tx = mx - cx * z; Z.ty = my - cy * z;
  if (!zraf) zraf = requestAnimationFrame(() => { zraf = 0; setZoom(Z.z, Z.tx, Z.ty); });
}
function endPinch() {
  const live = pinch?.live;
  pinch = null;
  if (!live) return;
  cancelAnimationFrame(zraf); zraf = 0;
  if (Z.z < 1.05) return resetZoom();
  clampPan(); setZoom(Z.z, Z.tx, Z.ty, true); sharpen();
}

// ---------- Apple Pencil: palm rejection (like Notes) ----------
// While the Pencil touches the screen, and for 0.6 s after, finger/palm touches are ignored (a resting hand
// can't turn the page or draw). Once the Pencil has been used, big contact areas (a palm) are ignored, and in
// Draw mode only the Pencil draws: fingers zoom and scroll.
let penDown = null, penUpAt = 0, penSeen = !!S.settings.pencilOnly, inkTouch = false, lastPenAt = 0;
const ignored = new Set();
// Never a lock-up: if the Pencil's lift is missed (it happens on iPad), stop waiting 1.5 s after its last movement.
const palmTime = () => { const t = performance.now(); return (penDown !== null && t - lastPenAt < 1500) || t - penUpAt < 600; };
// A fingertip on iPad Safari reports ~40-60 points wide; only a real palm (over 90) right after Pencil use is ignored.
const isPalm = e => penSeen && performance.now() - lastPenAt < 3000 && (e.width > 90 || e.height > 90);
function penStarts() {
  // a hand that landed just before the Pencil: drop whatever it started
  if (inkTouch && ink.busy()) ink.cancel();
  gesture = null; pan = null;
  if (pinch) { pinch = null; clampPan(); setZoom(Z.z, Z.tx, Z.ty); }
  for (const id of pts.keys()) ignored.add(id);
  pts.clear(); swallow = false;
}

stage.addEventListener('pointerdown', e => {
  if (!V.open || e.target.closest?.('.retry')) return;
  if (e.pointerType === 'pen') {
    if (ink.busy() && !inkTouch) ink.finish();   // a stroke whose lift was missed: save it, start fresh
    penDown = e.pointerId; penSeen = true; lastPenAt = performance.now(); penStarts();
    // Remember for good that this iPad has a Pencil: from now on only the Pencil draws in Draw mode (Settings to undo).
    if (S.settings.pencilOnly === undefined) { S.settings.pencilOnly = true; saveSettings(); }
  }
  else if (e.pointerType === 'touch' && (palmTime() || isPalm(e))) { ignored.add(e.pointerId); return; }
  if (e.pointerType === 'touch') pts.set(e.pointerId, local(e));
  if (e.pointerType === 'touch' && pts.size === 2) { startPinch(); return; }
  if (pinch || swallow || pts.size > 2) return;
  if (startSplitDrag(e)) { e.preventDefault(); gesture = null; return; }
  const pencil = e.pointerType === 'pen' && S.settings.pencilDraws;
  const fingerOnlyMoves = V.drawing && e.pointerType === 'touch' && (S.settings.pencilOnly ?? penSeen);   // only the Pencil draws
  if ((V.drawing || pencil) && !fingerOnlyMoves) {
    ink.toggleStampPicker(false);
    const sl = slotAt(e);
    if (sl) {
      inkTouch = e.pointerType === 'touch';
      ink.down(e, sl, !V.drawing); try { stage.setPointerCapture(e.pointerId); } catch {}
      if (!V.drawing) penTap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
      return;
    }
    if (V.drawing) return;
  }
  if (fingerOnlyMoves) {   // in Draw mode a finger can drag a zoomed page around, nothing else
    pan = Z.z > 1.001 ? { id: e.pointerId, x0: e.clientX, y0: e.clientY, tx0: Z.tx, ty0: Z.ty, moved: false } : null;
    gesture = null; return;
  }
  if (!e.isPrimary) { gesture = null; return; }
  gesture = { x: e.clientX, y: e.clientY, id: e.pointerId, t: performance.now(), pen: e.pointerType === 'pen' };
  pan = Z.z > 1.001 ? { id: e.pointerId, x0: e.clientX, y0: e.clientY, tx0: Z.tx, ty0: Z.ty, moved: false } : null;
});
stage.addEventListener('pointermove', e => {
  if (pts.has(e.pointerId)) pts.set(e.pointerId, local(e));
  if (pinch && pts.size >= 2) { movePinch(); return; }
  if (e.pointerType === 'pen') lastPenAt = performance.now();
  if (ink.busy() && ink.activeId() === e.pointerId) { ink.move(e); return; }
  if (pan && e.pointerId === pan.id) {
    const dx = e.clientX - pan.x0, dy = e.clientY - pan.y0;
    if (Math.hypot(dx, dy) > 8) pan.moved = true;
    Z.tx = pan.tx0 + dx; Z.ty = pan.ty0 + dy; clampPan(); setZoom(Z.z, Z.tx, Z.ty);
  }
});
const lift = e => {
  if (e.pointerId === penDown) { penDown = null; penUpAt = performance.now(); }
  if (ignored.delete(e.pointerId)) return true;
  pts.delete(e.pointerId);
  if (pinch) { if (pts.size < 2) { endPinch(); swallow = pts.size > 0; } return true; }
  if (swallow) { if (!pts.size) swallow = false; return true; }
  return false;
};
stage.addEventListener('pointerup', e => {
  if (lift(e)) return;
  // Outside Draw mode, a quick Pencil tap that doesn't move is a tap (menu, page turn), not a dot.
  if (penTap && e.pointerId === penTap.id) {
    const t = penTap; penTap = null;
    if (Math.hypot(e.clientX - t.x, e.clientY - t.y) < 6 && performance.now() - t.t < 350) {
      ink.cancel(); gesture = { x: t.x, y: t.y, id: e.pointerId };
    }
  }
  if (ink.busy() && ink.activeId() === e.pointerId) { ink.up(e); return; }   // any other pointer is never blocked by a stroke
  if (splitDrag) return;
  if (pan && e.pointerId === pan.id && !gesture) { pan = null; return; }
  if (!gesture || e.pointerId !== gesture.id) return;
  const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y; gesture = null;
  if (gesture_pen(e, dx, dy)) return;
  if (pan) { const moved = pan.moved; pan = null; if (moved) return; }
  else if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.2) return dx < 0 ? next() : prev();
  if (Math.hypot(dx, dy) > 14) return;
  const W = stage.clientWidth, H = stage.clientHeight, p = local(e);
  if (p.y < H * 0.14) return showBars(viewer.classList.contains('bars-off'));
  const back = S.settings.backZone === 'half' ? 0.5 : 0.33;
  if (p.x < W * back) prev(); else next();
});
// The Pencil lifted somewhere other than the music (over a menu bar, off the edge): still end its stroke.
window.addEventListener('pointerup', e => {
  if (e.pointerId === penDown) { penDown = null; penUpAt = performance.now(); }
  if (ink.activeId() === e.pointerId) ink.up(e);
});
stage.addEventListener('lostpointercapture', e => { if (ink.activeId() === e.pointerId) ink.up(e); });
stage.addEventListener('pointercancel', e => {
  if (lift(e)) return;
  if (ink.activeId() === e.pointerId) ink.cancel();   // a cancelled palm touch never cancels the Pencil's stroke
  if (gesture?.id === e.pointerId) gesture = null;
  if (pan?.id === e.pointerId) pan = null;
});
// Trackpad/mouse on a computer: pinch (or Ctrl + scroll) zooms, scrolling moves a zoomed page.
stage.addEventListener('wheel', e => {
  if (!V.open) return;
  e.preventDefault();
  const p = local(e);
  if (e.ctrlKey) {
    const z = Math.max(1, Math.min(5, Z.z * Math.exp(-e.deltaY / 200)));
    const cx = (p.x - Z.tx) / Z.z, cy = (p.y - Z.ty) / Z.z;
    Z.z = z; Z.tx = p.x - cx * z; Z.ty = p.y - cy * z;
  } else if (Z.z > 1.001) { Z.tx -= e.deltaX; Z.ty -= e.deltaY; }
  else return;
  clampPan(); setZoom(Z.z, Z.tx, Z.ty); sharpen();
}, { passive: false });
// iPad Safari's own page zoom would fight ours.
['gesturestart', 'gesturechange'].forEach(t => document.addEventListener(t, e => { if (V.open) e.preventDefault(); }));
$('#zoomFit').onclick = () => resetZoom();

stage.addEventListener('contextmenu', e => e.preventDefault());

document.addEventListener('keydown', e => {
  if (!V.open || ui.sheetOpen() || e.target.matches?.('input, textarea')) return;
  const k = e.key;
  if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(k)) { e.preventDefault(); next(); }
  else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(k)) { e.preventDefault(); prev(); }
  else if (k === 'Escape') { if (V.drawing) setDrawing(false); else closeViewer(); }
  else if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === 'z') { e.preventDefault(); document.querySelector(e.shiftKey ? '#redoBtn' : '#undoBtn').click(); }
});

let resizeT;
window.addEventListener('resize', () => { if (!V.open) return; clearTimeout(resizeT); resizeT = setTimeout(show, 80); });

$('#vClose').onclick = () => closeViewer();
$('#vDraw').onclick = () => setDrawing(true);
$('#drawDone').onclick = () => { setDrawing(false); showBars(false); };   // menus hide until you tap the top again
$('#dPrev').onclick = () => prev();
$('#dNext').onclick = () => next();
$('#vNight').onclick = () => { S.settings.night = !S.settings.night; viewer.classList.toggle('night', S.settings.night); saveSettings(); updateChrome(V.slots.filter(s => s.page).map(s => s.page)); };
$('#vHalf').onclick = () => {
  S.settings.halfTurns = !S.settings.halfTurns;
  if (S.settings.halfTurns) S.settings.twoUp = false;
  saveSettings(); V.half = false;
  ui.toast(S.settings.halfTurns ? 'Half-page turns on: the top half changes first, then the rest' : 'Half-page turns off');
  show();
};
$('#vTwo').onclick = () => {
  S.settings.twoUp = !S.settings.twoUp;
  if (S.settings.twoUp) S.settings.halfTurns = false;
  V.half = false; saveSettings();
  if (S.settings.twoUp && stage.clientWidth <= stage.clientHeight) ui.toast('Two pages show when the iPad is sideways');
  show();
};
const slider = $('#vSlider');
// The slider scrubs live: the music follows as you drag (a few times a second; pages you fly past are skipped).
let scrubT = 0;
const scrubTo = () => { scrubT = 0; if (+slider.value !== V.page) { V.half = false; V.page = +slider.value; show(); showStripCurrent(); } };
slider.oninput = () => {
  $('#vPage').textContent = `Page ${slider.value} of ${slider.max}`;
  if (!scrubT) scrubT = setTimeout(scrubTo, 90);
};
slider.onchange = () => { clearTimeout(scrubT); scrubTo(); };
$('#vSongs').onclick = async () => {
  const opts = V.ids.map((id, i) => ({ label: `${i + 1}. ${S.scores.get(id).title}`, value: i, picked: i === V.idx, sub: i === V.idx ? 'Now' : '' }));
  const i = await ui.choose(V.name || 'Songs', opts);
  if (i !== null) { goTo(i); showBars(false); }
};

let quickT;
ink.setupBar({
  refresh: refreshInk,
  // After writing with the Pencil outside Draw mode, Undo/Redo show for a few seconds.
  marked(quick) {
    if (!quick || V.drawing) return;
    viewer.classList.add('quickundo');
    clearTimeout(quickT); quickT = setTimeout(() => viewer.classList.remove('quickundo'), 6000);
  },
  askText: () => ui.ask('Add text', '', 'e.g. Repeat 2x, Solo, Watch drummer', 'Add'),
  async clearPages() {
    const vis = V.slots.filter(sl => sl.w && ink.hasMarks(sl.sid, sl.page));
    if (!vis.length) return ui.toast('No marks on this page');
    if (!(await ui.confirmDlg(vis.length > 1 ? 'Clear marks on both pages?' : 'Clear marks on this page?', 'You can undo this.', 'Clear', true))) return;
    vis.forEach(sl => ink.clearPage(sl.sid, sl.page));
    refreshInk(); ink.updateBar();
  },
});

export const isOpen = () => V.open;
