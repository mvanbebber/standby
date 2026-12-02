# Notes for Claude

## Writing style
- The owner is American: use **American English** everywhere (app text, README, commit messages),
  e.g. color, center, favorite, practice (never "practise").

## No Sheet! (stage sheet music reader, web app / PWA)
- Named "No Sheet!" (Nov 24, 2026; earlier StandBy, then Holy Sheet!). Icon: amber magnifying glass over a tilted sheet of music ("No Sheet, Sherlock") (`icon.svg`,
  PNGs rendered from it). Internal names stay `standby` (repo, IndexedDB `standby`, cache names) so data is never lost.
- No build step: `index.html`, `app.css`, ES modules in `js/` (see README for what each file does).
  PDF.js 4.10.38 legacy build is vendored in `vendor/pdfjs/`.
- Offline: `sw.js` precaches every file. Bump `VERSION` there with every change (and `APP_VERSION` in `js/app.js`,
  shown in Settings › About and under the sidebar with the credit "Developed by Michael Van Bebber" and
  © `COPYRIGHT_YEAR`), and add new files to `FILES`. The app reloads itself on a new version, never while the reader is open.
- Appearance (Nov 25, 2026): Dark (default) and Light (daytime/outdoor), Settings › Appearance, `S.settings.theme`,
  mirrored to localStorage `ns-theme` for the `<head>` script. All UI colors are CSS variables in `app.css`
  (`:root` dark, `:root[data-theme="light"]` light): new colors need both. `#sbShade` keeps a dark strip behind the
  iPad status bar in light mode (its text is white).
- Reader menus (Nov 29, 2026): the top/bottom bars stay hidden until a tap on the top of the page (no Menu pill, not
  shown on open); Draw toolbar is at the TOP (wraps to two rows on narrow screens, Undo/Redo in it); Done hides all menus.
  Half-page turns stay within one PDF (the last page turns to the next song whole).
  In the split view each page is placed exactly where it sits when shown alone (`attachHalf`), so nothing moves when
  the turn completes (owner, Nov 30, 2026).
  Nothing may cover the music unless the owner opened a menu or Draw (Nov 29, 2026): no "Next:" badge (next song is in
  the bottom bar, `#vNext`), no labels on the half-page split line.
  Page strip (Nov 30, 2026): PDFs with 3+ pages get swipeable page previews in the bottom bar (`#vStrip`, tap to jump),
  drawn lazily via `R.pageThumb` only while the menus are open and after `R.whenIdle()`.
  Only `#stage` has touch-action: none (iPad Safari won't scroll anything under a touch-action: none ancestor, so the
  strip would not scroll). The page slider scrubs live (music follows while dragging).
- Apple Pencil (Nov 29, 2026): palm rejection in `viewer.js` (touches ignored while the Pencil is down and 0.6 s after;
  palm-sized touches ignored once the Pencil was used; in Draw mode only the Pencil draws after it was used, fingers
  zoom/scroll). Must never lock up (owner, Nov 30, 2026: after one Pencil stroke nothing responded): a fingertip on iPad
  Safari reports ~40-60 pt wide, so palm = over 90 pt and only within 3 s of Pencil use; a missed Pencil lift stops
  blocking after 1.5 s, the next Pencil touch saves the open stroke (`ink.finish`), a stroke only consumes its own
  pointer's events, and lifts are also caught on window. A Pencil stroke never swipes pages.
  Once a Pencil has been used, `S.settings.pencilOnly` is saved (Settings › Only Apple Pencil draws): in Draw mode
  fingers/palms never draw, even after restarts (owner: resting palm drew lines). Two-finger zoom/scroll needs a clear
  24 px pinch or slide first, so a resting hand doesn't zoom. Stamp sizes S/M/L = 0.02/0.03/0.045 of page width (`STAMP_S`), default Medium,
  own setting `stampSize` (separate from pen `size`).
- PDF engine must never leave a page blank (owner: "most crucial function"): render watchdog (page on screen: 1.5 s, then 5 s, 12 s; measured recovery from a silently killed worker ≈2.3 s; owner has only 2-3 s between tunes;
  a page drawn ahead must give way within 0.3 s) restarts the
  PDF.js worker and retries (`restartEngine`), pixel budget for cached canvases, `flushPages()` when the app returns
  from the background, auto retry then a "Tap to try again" button, and thumbnails/margin work only run while the
  reader is closed. Test with t14-style stress: engine killed mid-render and 150 rapid turns.
- Adding music (Nov 30, 2026): PDFs via Add PDFs; photos (JPG/PNG/HEIC) via the Photos button become PDFs in
  `imagesToPdf()` (several picked together: one multi-page score or separate scores). Password-protected PDFs ask once
  (`unlock()`, password kept in the score record on the device); damaged files show why (`R.errorKind`) instead of retrying.
  Folder button (`#folderInput`, webkitdirectory): every PDF in a folder and its subfolders; re-adding a folder adds only
  new ones. A web app can't search the whole iPad (Apple only allows files the user picks).
- Screen never locks while the app is open (owner, Dec 2, 2026): `js/awake.js` (Wake Lock, re-requested whenever
  released, plus a silent looping `nosleep.mp4` started on the first tap as the iPad backup). Low Power Mode still forces
  a 30 s lock (explained in Settings). If iPadOS closes the app, `ns-resume` (localStorage, written by `show()`, removed
  when the reader is closed on purpose) reopens the same song/page/setlist on the next launch (within 12 h).
- Data lives in IndexedDB (`js/db.js`): scores, files, thumbs, marks, setlists, libraries (one per band), kv.
  Old `folders` are migrated into libraries on load (`js/store.js`).
- Owner's choices (Nov 24, 2026): libraries replace folders (one per band); half-page turns yes; no bookmarks
  inside scores; native iPad app (Capacitor, for AirDrop "Open in") is on hold.
- forScore import (`js/forscore.js`): .4sb Archive/Backup and .4ss setlists, based on the reverse-engineered
  format from github.com/inet-cologne/forscore-cleanup. Only tested with synthetic files so far.
- Hosted on Netlify from this repo (top level, no build) at https://nosheetpro.netlify.app (project "nosheetpro",
  renamed Nov 25, 2026 from standby-stage; a different address means a separate library on the iPad). Each deploy uses Netlify credits.
- Tests must check what's actually visible (screen pixels), not only element positions: on Nov 30, 2026 a CSS rule
  gave the split view's transparent pen-mark layers a white background and both halves showed blank on the owner's iPad.
- Test locally with `python3 -m http.server` and Playwright (Chromium is preinstalled), emulating
  'iPad Pro 11 landscape' and portrait.
