// Long tables keep their column headings in view under the top bar while the page scrolls.
// Where a table fits its card (most screens), the browser holds the headings itself (position: sticky): smooth,
// and they cover the rows passing under them. For that, its .table-responsive stops being a scroll box
// (jt-fits): sideways scrolling isn't needed when it fits. A table too wide for the screen keeps its sideways
// scrolling; there the headings are slid down as the page scrolls instead.
(() => {
  const scrolls = (el) => /auto|scroll|hidden|clip/.test(getComputedStyle(el).overflowX + getComputedStyle(el).overflowY);
  let frame = 0;

  function sort() {
    document.querySelectorAll('.jt-content table > thead').forEach((head) => {
      const table = head.parentElement;
      const wrap = table.closest('.table-responsive');
      if (wrap) wrap.classList.toggle('jt-fits', table.offsetWidth <= wrap.clientWidth + 1);
      let native = true;
      for (let el = table.parentElement; el && el !== document.body; el = el.parentElement) if (scrolls(el)) { native = false; break; }
      table.classList.toggle('jt-sticky', native);
      if (native) clear(head);
    });
  }

  function clear(head) {
    if (!head.classList.contains('jt-head-stuck')) return;
    head.classList.remove('jt-head-stuck');
    head.querySelectorAll('th, td').forEach((c) => { c.style.transform = ''; });
  }

  function slide() {
    frame = 0;
    const top = document.querySelector('.jt-topbar')?.getBoundingClientRect().bottom ?? 0;
    document.querySelectorAll('.jt-content table:not(.jt-sticky) > thead').forEach((head) => {
      const table = head.parentElement;
      const box = table.getBoundingClientRect();
      const lastRow = table.tBodies[0]?.rows[table.tBodies[0].rows.length - 1];
      const room = box.height - head.offsetHeight - (lastRow?.offsetHeight ?? 0); // stops above the last row
      const shift = Math.round(Math.min(Math.max(0, top - box.top), Math.max(0, room)));
      if (shift > 0) {
        head.classList.add('jt-head-stuck');
        for (const cell of head.querySelectorAll('th, td')) cell.style.transform = `translateY(${shift}px)`;
      } else clear(head);
    });
  }

  const later = () => { frame ||= requestAnimationFrame(slide); };
  const start = () => { sort(); slide(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
  addEventListener('load', start);
  document.addEventListener('jt:content', start); // a list swapped in by live-search.js
  addEventListener('scroll', later, { passive: true });
  addEventListener('resize', () => { sort(); later(); });
  addEventListener('input', later); // a filtered list changes the table's height
  addEventListener('beforeprint', () => document.querySelectorAll('.jt-head-stuck').forEach(clear));
})();
