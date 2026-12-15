// Closing the app ends the login.
//
// The login cookie has no date, so a browser that is fully closed drops it. But Chrome keeps it when it
// reopens its old tabs ("Continue where you left off"), or when only the installed app's window is closed
// while Chrome still runs. So the pages watch for it themselves:
//   - every open page holds a shared lock and notes the time it was last open;
//   - a page that opens well after that time, with no other page of the app open, means the app was closed
//     in between: it logs out instead of showing.
// The limit on idle time (SESSION_IDLE_HOURS, kept by the server) applies whatever happens here.
//
// Loaded in <head> as a normal (blocking) script, so nothing is drawn before the check.
//   data-mode: "app" (logged in), "login", or "offline" (the service worker's page); data-csrf: for logging out.
(() => {
  const { mode, csrf } = document.currentScript?.dataset ?? {};
  const SEEN = 'jt-last-open';
  const OUT = 'jt-logged-out';
  const TRIED = 'jt-close-tried';
  const LOCK = 'jt-open';
  const GAP_MS = 10_000; // moving between pages, or a reload, is shorter than this (the login page says "10 seconds" too)
  if (!mode || !navigator.locks) return; // plain http or an old browser: only the idle limit applies

  let store;
  try { store = window.localStorage; store.getItem(SEEN); } catch { return; } // storage blocked
  const read = (key) => Number(store.getItem(key)) || 0;
  const write = (key) => { try { store.setItem(key, String(Date.now())); } catch { /* storage full */ } };

  // When this page was asked for, not when it arrived: a slow connection is not a closed app.
  const askedAt = Math.min(performance.timeOrigin, Date.now() - performance.now());

  if (mode === 'login') {
    store.removeItem(SEEN);
    write(OUT);
    // The page after logging in starts from here.
    document.addEventListener('submit', () => write(SEEN));
    window.addEventListener('pagehide', () => write(SEEN));
    return;
  }

  // ---- The app is open: hold the lock and keep the time current ----
  let release = null;
  const hold = () => {
    if (mode !== 'app' || release) return;
    navigator.locks.request(LOCK, { mode: 'shared' }, () => new Promise((done) => { release = done; })).catch(() => { /* page is closing */ });
  };
  const start = () => {
    write(SEEN);
    hold();
    setInterval(() => write(SEEN), 5000);
    document.addEventListener('visibilitychange', () => write(SEEN));
    window.addEventListener('pagehide', () => { write(SEEN); release?.(); release = null; });
    window.addEventListener('pageshow', (e) => { if (e.persisted) { write(SEEN); hold(); } }); // Back button
  };

  const seen = read(SEEN);
  const gone = seen > 0 && askedAt - seen > GAP_MS;
  const beforeLogout = read(OUT) > askedAt; // another tab logged out while this page was loading
  if (mode === 'offline') { if (!gone) start(); return; } // the next page that loads decides
  // wasDiscarded: the browser dropped this tab to save memory (e.g. while the camera was open).
  if ((!gone && !beforeLogout) || document.wasDiscarded) return start();

  const root = document.documentElement;
  root.style.visibility = 'hidden';
  const show = () => { root.style.visibility = ''; start(); };

  (async () => {
    const { held = [] } = await navigator.locks.query();
    if (held.some((l) => l.name === LOCK)) return show(); // open in another tab or window
    // Tried a moment ago and still logged in: show the page rather than go round in circles.
    if (Date.now() - Number(sessionStorage.getItem(TRIED)) < GAP_MS) return show();
    sessionStorage.setItem(TRIED, String(Date.now()));
    await fetch('/logout', { method: 'POST', headers: { 'x-csrf-token': csrf }, redirect: 'manual' }).catch(() => { /* offline */ });
    const here = location.pathname + location.search;
    location.replace(`/login?closed=1${here === '/' ? '' : `&next=${encodeURIComponent(here)}`}`);
  })().catch(show);
})();
