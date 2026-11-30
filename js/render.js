// PDF rendering built for instant page turns:
//  - one shared PDF.js worker (no worker start-up per score)
//  - open documents are kept (last 3), so going back to a score is immediate
//  - a watchdog restarts the engine if it ever gets stuck, so a page can't stay blank
//  - pages render through one priority queue: the page on screen jumps ahead of prefetches,
//    and a prefetch that is in the way gets cancelled and retried later
//  - finished pages stay in a small cache of canvases, so a turn just swaps a canvas in
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import * as db from './db.js';

const BASE = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';

const MAX_DOCS = 3;
const MAX_PAGES = 7;          // rendered pages kept...
const PIXEL_BUDGET = 36e6;    // ...and at most this many pixels in all (~145 MB): iOS limits total canvas memory
const MAX_PIXELS = 6.5e6;     // per page: full sharpness on a 12.9" iPad Pro
const HI_PIXELS = 12e6;       // a zoomed-in page
// Watchdog (owner: only 2-3 s between tunes). A normal page takes 0.1-0.3 s. The page on screen gets 1.5 s, then
// the engine restarts and tries again with more time (a genuinely huge page still gets drawn). Pages drawn ahead
// get longer, but step aside within 0.3 s when the page on screen needs the engine.
const VISIBLE_TIMEOUTS = [1500, 5000, 12000];
const AHEAD_TIMEOUT = 8000;
const YIELD_GRACE = 300;

// ---- the engine: one shared PDF.js worker, restartable ----
// Rock-solid rule: no page may wait forever. Every render has a watchdog; if the worker hangs or dies
// (iOS can kill it under memory pressure), it is thrown away with every open document, a new one starts,
// and the page is tried again.
let worker = null, epoch = 0;
const opts = (data, password) => ({
  data, ...(password ? { password } : {}), worker: (worker ||= new pdfjs.PDFWorker()),
  standardFontDataUrl: BASE + 'standard_fonts/', isEvalSupported: false,
});
export async function openBytes(bytes, password) { return pdfjs.getDocument(opts(bytes, password)).promise; }
// Why a PDF can't be opened: 'password' (locked), 'invalid' (not a PDF / damaged / missing), or 'other'.
export function errorKind(err) {
  const n = err?.name || '';
  if (n === 'PasswordException') return 'password';
  if (/InvalidPDF|MissingPDF|FormatError/.test(n) || /PDF missing|Invalid PDF/i.test(err?.message || '')) return 'invalid';
  return 'other';
}

export function restartEngine(reason) {
  console.warn('PDF engine restart:', reason);
  epoch++;
  for (const p of docs.values()) p.then(d => d.destroy()).catch(() => {});
  docs.clear();
  try { worker?.destroy(); } catch {}
  worker = null;
}

const docs = new Map();
export function getDoc(id) {
  let p = docs.get(id);
  if (p) { docs.delete(id); docs.set(id, p); return p; }
  p = (async () => {
    const f = await db.get('files', id);
    if (!f) throw new Error('PDF missing');
    const s = await db.get('scores', id);
    return openBytes(new Uint8Array(await f.blob.arrayBuffer()), s?.password);
  })();
  p.catch(() => { if (docs.get(id) === p) docs.delete(id); });
  docs.set(id, p);
  while (docs.size > MAX_DOCS) {
    const [k, v] = docs.entries().next().value;
    docs.delete(k);
    v.then(d => d.destroy()).catch(() => {});
  }
  return p;
}
export function forgetDoc(id) {
  const p = docs.get(id);
  if (p) { docs.delete(id); p.then(d => d.destroy()).catch(() => {}); }
  for (const [, e] of cache) if (e.id === id) drop(e);
}

// ---- page cache + queue ----
const cache = new Map();   // key -> entry {key,id,p,bw,bh,dpr,prio,done,canvas,cssW,cssH,promise}
let queue = [];
let running = null;
let pinned = new Set();
let idleWaiters = [];

// Trim white margins: each page is zoomed so its printed area fills the screen (see detectCrop).
let trimOn = true;
export function setTrim(on) { trimOn = !!on; }
export const keyOf = (id, p, bw, bh, dpr) => `${id}|${p}|${bw}|${bh}|${dpr}|${trimOn ? 't' : 'f'}`;
export function peek(key) { const e = cache.get(key); return e && e.done && e.canvas ? e : null; }

function free(canvas) { if (canvas) canvas.width = canvas.height = 0; }
function drop(e) {
  cache.delete(e.key);
  queue = queue.filter(q => q !== e);
  free(e.canvas); e.canvas = null;
  if (!e.done) { e.dropped = true; if (e.task) e.task.cancel(); else if (e !== running) e.rej(new Error('dropped')); }
}

// Forget every rendered page (they are drawn again when needed). Used when the app comes back from the
// background: iOS may have wiped canvases while it was away, and a wiped canvas shows as a blank page.
export function flushPages() { for (const e of [...cache.values()]) if (e.done) drop(e); }

// Ask for exactly this set of pages (in priority order). Anything else still waiting is dropped.
export function want(list, keep) {
  pinned = new Set(keep);
  const wanted = new Set();
  const out = list.map((r, i) => {
    const key = keyOf(r.id, r.p, r.bw, r.bh, r.dpr);
    wanted.add(key);
    let e = cache.get(key);
    if (e) {
      cache.delete(key); cache.set(key, e);   // most recently used
      if (!e.done) {
        if (i === 0 && e.prio > 0 && e === running && !e.hi) e.rearm?.(VISIBLE_TIMEOUTS[Math.min(e.tries, 2)]);
        e.prio = i;
      }
      return e.promise;
    }
    e = { key, id: r.id, p: r.p, bw: r.bw, bh: r.bh, dpr: r.dpr, prio: i, done: false, trim: trimOn, hi: !!r.hi, tries: 0 };
    e.promise = new Promise((res, rej) => { e.res = res; e.rej = rej; });
    e.promise.catch(() => {});
    cache.set(key, e);
    queue.push(e);
    return e.promise;
  });
  for (const e of [...queue]) if (!wanted.has(e.key)) drop(e);
  if (running && !wanted.has(running.key)) { running.dropped = true; running.task?.cancel(); }
  else if (running && running.prio > 0 && queue.some(q => q.prio === 0)) {
    // A page drawn ahead is in the way of the page on screen: ask it to stop. If it can't within 0.3 s (it may be
    // opening a PDF), let it finish on the side and start the page on screen right away, alongside it.
    const r = running;
    r.yielded = true; r.task?.cancel();
    setTimeout(() => { if (running === r) { r.detached = true; r.yielded = false; running = null; pump(); } }, YIELD_GRACE);
  }
  pump();
  return out;
}

function evict(force) {
  const doneEntries = [...cache.values()].filter(e => e.done);   // oldest first
  let count = doneEntries.length, pixels = doneEntries.reduce((n, e) => n + (e.canvas ? e.canvas.width * e.canvas.height : 0), 0);
  for (const e of doneEntries) {
    if (!force && count <= MAX_PAGES && pixels <= PIXEL_BUDGET) break;
    if (pinned.has(e.key)) continue;
    pixels -= e.canvas ? e.canvas.width * e.canvas.height : 0; count--;
    drop(e);
  }
}

// Runs a job against its watchdog; e.abort(err) ends the wait early (used when a page drawn ahead is in the way).
// e.rearm(ms) restarts the countdown (a page drawn ahead that you just turned to gets the short deadline).
const watched = (e, p, ms) => new Promise((res, rej) => {
  const stuck = () => rej(Object.assign(new Error('timeout'), { stuck: true }));
  let t = setTimeout(stuck, ms);
  e.rearm = ms2 => { clearTimeout(t); t = setTimeout(stuck, ms2); };
  e.abort = err => { clearTimeout(t); rej(err); };
  p.then(v => { clearTimeout(t); res(v); }, err => { clearTimeout(t); rej(err); });
});

async function renderJob(e, out) {
  const doc = await getDoc(e.id);
  if (e.dropped) throw new Error('dropped');
  const page = await doc.getPage(Math.min(e.p, doc.numPages));
  const v1 = page.getViewport({ scale: 1 });
  const crop = e.trim ? viewRect(await cropOf(e.id, e.p, page), v1, e.bw, e.bh) : FULL;
  if (e.dropped) throw new Error('dropped');
  const cw = v1.width * (crop[2] - crop[0]), ch = v1.height * (crop[3] - crop[1]);
  const fit = Math.min(e.bw / cw, e.bh / ch);
  let px = fit * e.dpr;
  const cap = e.hi ? HI_PIXELS : MAX_PIXELS;
  if (cw * ch * px * px > cap) px = Math.sqrt(cap / (cw * ch));
  const vp = page.getViewport({ scale: px, offsetX: -crop[0] * v1.width * px, offsetY: -crop[1] * v1.height * px });
  const canvas = out.canvas = document.createElement('canvas');
  canvas.width = Math.floor(cw * px); canvas.height = Math.floor(ch * px);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw Object.assign(new Error('no canvas memory'), { memory: true });   // iOS ran out of canvas memory
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  e.task = page.render({ canvasContext: ctx, viewport: vp });
  await e.task.promise;
  e.task = null;
  return { cssW: Math.round(cw * fit), cssH: Math.round(ch * fit), crop };
}

async function pump() {
  if (running) return;
  queue.sort((a, b) => a.prio - b.prio);
  const e = queue.shift();
  if (!e) { idleWaiters.forEach(f => f()); idleWaiters = []; return; }
  running = e; e.startedAt = performance.now();
  const out = {};
  try {
    const ms = e.prio === 0 ? VISIBLE_TIMEOUTS[Math.min(e.tries, 2)] * (e.hi ? 2 : 1) : AHEAD_TIMEOUT;
    const r = await watched(e, renderJob(e, out), ms);
    if (e.dropped) throw new Error('dropped');
    Object.assign(e, r, { canvas: out.canvas, done: true });
    e.res(e);
  } catch (err) {
    try { e.task?.cancel(); } catch {}
    e.task = null;
    free(out.canvas);
    const mine = cache.get(e.key) === e && !e.dropped;
    if (e.yielded && mine) { e.yielded = false; queue.push(e); }
    else if (mine && (err.stuck || err.memory || /worker|destroyed|transport/i.test(err.message)) && e.tries < VISIBLE_TIMEOUTS.length - 1) {
      // Recover and try again: free memory, and if the engine is stuck or gone, start a fresh one.
      e.tries++;
      evict(true);
      if (!err.memory || e.tries > 1) restartEngine(err.message);
      queue.unshift(e);
    } else { cache.delete(e.key); e.rej(err); }
  }
  if (running === e) running = null;   // a page that was set aside (detached) doesn't hold up the queue
  evict();
  pump();
}

export function whenIdle() {
  if (!running && !queue.length) return Promise.resolve();
  return new Promise(r => idleWaiters.push(r));
}

// A small preview of one page (for the page strip), drawn from the already open document.
export async function pageThumb(id, p, width) {
  const doc = await getDoc(id);
  const page = await doc.getPage(p);
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: width / v1.width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('no canvas memory');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return c;
}

// First-page thumbnail as a JPEG, plus the page count. Opens its own copy of the document
// so it never pushes the scores you are reading out of the cache.
export async function makeThumb(bytes, width = 360, password) {
  const doc = await openBytes(bytes, password);
  try {
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: width / v1.width });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
    c.width = c.height = 0;
    return { blob, pages: doc.numPages };
  } finally { doc.destroy(); }
}

// ---------- margin trimming ----------
// Each page's printed area, as [left, top, right, bottom] fractions of the page, found from a small render.
// A row or column counts as printed only with a real amount of ink on two neighboring lines, so specks and
// scanner dust don't. Saved per score in kv "crop5:<id>", worked out in the background after import.
export const FULL = [0, 0, 1, 1];
const crops = new Map();   // id -> {pages, ready, timer}
function cropsFor(id) {
  let c = crops.get(id);
  if (!c) {
    c = { pages: {} };
    c.ready = db.get('kv', 'crop5:' + id).then(r => { if (r) Object.assign(c.pages, r.v); }).catch(() => {});
    crops.set(id, c);
  }
  return c;
}
function saveCrops(id) {
  const c = crops.get(id);
  clearTimeout(c.timer);
  c.timer = setTimeout(() => db.put('kv', { k: 'crop5:' + id, v: c.pages }), 500);
}
export function forgetCrops(id) { crops.delete(id); db.del('kv', 'crop5:' + id).catch(() => {}); }
async function cropOf(id, n, page) {
  const c = cropsFor(id); await c.ready;
  if (!c.pages[n]) { c.pages[n] = await detectCrop(page); saveCrops(id); }
  return c.pages[n];
}
export async function detectCrop(page) {
  const v1 = page.getViewport({ scale: 1 });
  const W = 640, s = W / v1.width, H = Math.max(1, Math.round(v1.height * s));
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  try { await page.render({ canvasContext: ctx, viewport: page.getViewport({ scale: s }) }).promise; }
  catch { cv.width = cv.height = 0; return FULL; }
  const d = ctx.getImageData(0, 0, W, H).data;
  cv.width = cv.height = 0;
  // Paper brightness: photos and scans are often light gray, not white. Ink = clearly darker than the paper.
  const lum = new Uint8Array(W * H), hist = new Uint32Array(256);
  for (let i = 0, j = 0; j < lum.length; i += 4, j++) { const l = (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) | 0; lum[j] = l; hist[l]++; }
  let acc = 0, paper = 255;
  for (let l = 0; l < 256; l++) { acc += hist[l]; if (acc >= lum.length * 0.8) { paper = l; break; } }
  const thr = Math.min(215, paper - 45);
  const rows = new Uint16Array(H), cols = new Uint16Array(W);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (lum[y * W + x] < thr) { rows[y]++; cols[x]++; }
  // Ink on two neighboring lines (dust is a speck), or one long thin line (a staff line or barline: dust is never long).
  const ink = (a, i, min) => a[i] >= min && ((a[i - 1] ?? 0) >= min || (a[i + 1] ?? 0) >= min || a[i] >= (a === rows ? W : H) * 0.2);
  const first = (a, min) => { for (let i = 0; i < a.length; i++) if (ink(a, i, min)) return i; return -1; };
  const last = (a, min) => { for (let i = a.length - 1; i >= 0; i--) if (ink(a, i, min)) return i; return -1; };
  const rowMin = 4, colMin = 4;   // dust is 1-2 px here; real ink (even small text) reaches 4 on neighboring lines
  const y0 = first(rows, rowMin), y1 = last(rows, rowMin), x0 = first(cols, colMin), x1 = last(cols, colMin);
  if (y0 < 0 || x0 < 0 || x1 - x0 < W * 0.1 || y1 - y0 < H * 0.05) return FULL;   // blank or nearly blank page
  // The "core": rows with a real amount of ink (staves, titles, groups of notes). Sparse rows at the very top or
  // bottom (a lone measure number, a footer) may run off the screen to fill the width; the core never does.
  const coreMin = Math.max(rowMin, Math.round((x1 - x0) * 0.025));
  let c0 = first(rows, coreMin), c1 = last(rows, coreMin);
  if (c0 < 0) { c0 = y0; c1 = y1; }
  const r = v => Math.round(v * 10000) / 10000;
  return [r(x0 / W), r(y0 / H), r((x1 + 1) / W), r((y1 + 1) / H), r(c0 / H), r((c1 + 1) / H)];
}

// Which part of the page to show, given the printed area. Like forScore, width first and as big as possible:
//  1. everything fits at full width: show it all;
//  2. only sparse bits at the edges don't fit: full width, from the top, the music "core" always on screen;
//  3. even the core doesn't fit at full width: as big as the core allows (sparse edge bits may run off).
// The core = staves, titles, groups of notes, plus a little room for low notes. Never smaller than the whole page.
const PAD = 0.015, CORE_MARGIN = 0.012;
function viewRect(c, v1, bw, bh) {
  if (c === FULL || (c[0] === 0 && c[1] === 0 && c[2] === 1 && c[3] === 1)) return FULL;
  const pw = v1.width, ph = v1.height;
  const x0 = Math.max(0, c[0] - PAD), x1 = Math.min(1, c[2] + PAD);
  const top = Math.max(0, c[1] - PAD), bot = Math.min(1, c[3] + PAD);
  const coreTop = Math.max(top, (c[4] ?? c[1]) - CORE_MARGIN), coreBot = Math.min(bot, (c[5] ?? c[3]) + CORE_MARGIN);
  const fitW = bw / (pw * (x1 - x0));
  const fit = Math.min(fitW, bh / (ph * Math.min(bot - top, Math.max(coreBot - coreTop, bh / fitW / ph))));
  const visH = Math.min(bot - top, bh / fit / ph);
  let y0 = top;                                   // start from the top of the page's printing
  if (y0 + visH < coreBot) y0 = coreBot - visH;   // ...but never cut off the bottom of the music
  if (fit <= Math.min(bw / pw, bh / ph) * 1.01) return FULL;   // trimming wouldn't make the music bigger
  return [x0, y0, x1, Math.min(1, y0 + visH)];
}

// Work out every page's crop ahead of time, only while nothing else is rendering.
export async function precomputeCrops(id, bytes, password) {
  const c = cropsFor(id); await c.ready;
  const doc = await openBytes(bytes, password);
  try {
    let changed = false;
    for (let n = 1; n <= doc.numPages; n++) {
      if (c.pages[n]) continue;
      await whenIdle();
      if (!crops.has(id)) return;
      c.pages[n] = await detectCrop(await doc.getPage(n)); changed = true;
      if (n % 20 === 0) saveCrops(id);
    }
    if (changed) saveCrops(id);
  } finally { doc.destroy(); }
}
export async function hasAllCrops(id, pages) { const c = cropsFor(id); await c.ready; for (let n = 1; n <= pages; n++) if (!c.pages[n]) return false; return true; }

// For tests: lets a test kill the worker the way iOS does (silently), to prove the watchdog recovers.
export const _debug = { get worker() { return worker; } };
