// "← Back to Payroll PAY-0012": leave a working page (a payroll, an attendance day, a job, proforma, invoice, order,
// request, check-in, count, transfer…) by a link in its content, and the pages after it, through Edit and Save,
// show a bar that takes you back there: the same address (search, day, site), the row you left from brought into
// view (on its page, if the list is paged) and marked for a moment. Opening something from the side menu starts
// afresh and drops the bar; so does ✕, or coming back. Kept per browser tab (sessionStorage).
(() => {
  const KEY = 'jt.return';
  const POINTS = [
    /^\/attendance$/,
    /^\/(payroll|jobs|proformas|invoices|purchase-orders|purchase-requests|check-in|goods-received|qc|enquiries)\/\d+$/,
    /^\/inventory\/(counts|transfers|bending|adjustments)\/\d+$/,
    /^\/stores\/issue\/\d+$/,
  ];
  const isPoint = (path) => POINTS.some((re) => re.test(path));
  const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; } };
  const write = (v) => { try { if (v) sessionStorage.setItem(KEY, JSON.stringify(v)); else sessionStorage.removeItem(KEY); } catch { /* private mode: no bar */ } };
  const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const labelHere = () => tidy(document.querySelector('[data-return-label]')?.dataset.returnLabel || document.querySelector('.jt-content h1')?.textContent || document.title);

  // Leaving a working page by a link in its content: remember it, and the link (to find the row again).
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a[href]');
    if (!a) return;
    if (a.closest('.jt-nav, .jt-brand')) { write(null); return; } // the menu: something new
    if (!isPoint(location.pathname) || !a.closest('.jt-content') || a.closest('.jt-return-bar')) return;
    const to = new URL(a.href, location.href);
    if (to.origin !== location.origin || to.pathname === location.pathname || a.target === '_blank' || a.hasAttribute('download')) return;
    write({ url: location.pathname + location.search, path: location.pathname, label: labelHere(), link: a.getAttribute('href'), scroll: Math.round(scrollY) });
  }, true);

  function bar(saved) {
    const box = document.createElement('div');
    box.className = 'jt-return-bar d-print-none';
    box.setAttribute('role', 'navigation');
    box.setAttribute('aria-label', 'Back to where you were');
    const go = document.createElement('a');
    go.href = saved.url;
    go.innerHTML = '<i class="bi bi-arrow-left" aria-hidden="true"></i><span></span>';
    go.querySelector('span').textContent = `Back to ${saved.label}`;
    go.addEventListener('click', () => write({ ...saved, back: true }));
    const shut = document.createElement('button');
    shut.type = 'button';
    shut.className = 'btn-close';
    shut.setAttribute('aria-label', 'Don’t go back');
    shut.addEventListener('click', () => { write(null); box.remove(); });
    box.append(go, shut);
    document.querySelector('.jt-content')?.prepend(box);
  }

  // Back where you were: the row you left from, on its page, in view; or the same scroll.
  function land(saved) {
    const link = saved.link && [...document.querySelectorAll('.jt-content a[href]')].find((a) => a.getAttribute('href') === saved.link);
    const row = link?.closest('tr, .list-group-item, [data-filter-row]');
    if (row && !row.hidden) {
      row.dispatchEvent(new CustomEvent('jt:show-row', { bubbles: true })); // paginate.js turns to its page
      row.scrollIntoView({ block: 'center' });
      row.classList.add('jt-row-now', 'jt-returned');
      setTimeout(() => row.classList.remove('jt-row-now', 'jt-returned'), 2500);
    } else window.scrollTo(0, saved.scroll ?? 0);
  }

  function start() {
    const saved = read();
    if (!saved) return;
    if (location.pathname === saved.path) { // came back
      write(null);
      if (saved.back) {
        const later = () => setTimeout(() => land(saved), 80); // after Alpine's tabs and the pages are drawn
        if (document.readyState === 'complete') later(); else addEventListener('load', later, { once: true });
      }
      return;
    }
    if (document.querySelector('.jt-content')) bar(saved);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
