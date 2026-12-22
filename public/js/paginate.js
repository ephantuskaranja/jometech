// Pages for long tables (reworks 2026-11-29): every list table (.jt-table) shows 5 rows at a time, with
// Previous / Next, the page numbers and a "Rows per page" choice (5, 10, 25, 50, All) remembered on this device.
// Left alone: tables people type into (inputs), tables with more than one body, and those marked
// data-paginate="off". Printing shows every row (d-print-table-row). A list search (list-filter.js) hides the rows
// that don't match (hidden): pages are then made of the matching rows only.
// Tables people type into can opt in with data-paginate="on" (Attendance, the payroll slips): rows hidden by the
// page's own tabs or search (x-show: display none) are left out of the pages, a row marked data-page-with-prev
// stays on the same page as the row before it (a payslip and its actions), a 'jt:filtered' event on the table
// re-makes the pages, and a 'jt:show-row' event from a row turns to its page. Rows on other pages are only
// hidden, so a Save still sends them all.
(() => {
  const KEY = 'jt.pageSize';
  const SIZES = [5, 10, 25, 50, 0]; // 0 = all
  const DEFAULT = 5;
  const saved = () => {
    try {
      const raw = localStorage.getItem(KEY);
      return raw !== null && SIZES.includes(Number(raw)) ? Number(raw) : DEFAULT; // nothing saved yet: 5
    } catch { return DEFAULT; }
  };
  const save = (n) => { try { localStorage.setItem(KEY, String(n)); } catch { /* private mode */ } };
  const pagers = [];

  function el(tag, attrs = {}, text = '') {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text) e.textContent = text;
    return e;
  }

  // Page numbers to show: the first, the last, and two either side of the current one, with gaps as "…".
  function pageList(current, total) {
    const wanted = new Set([1, total, current - 1, current, current + 1].filter((p) => p >= 1 && p <= total));
    const out = [];
    let last = 0;
    for (const p of [...wanted].sort((a, b) => a - b)) {
      if (p - last > 1) out.push(null);
      out.push(p);
      last = p;
    }
    return out;
  }

  const done = new WeakSet();
  function setup(table) {
    if (done.has(table)) return;
    done.add(table);
    const optIn = table.dataset.paginate === 'on';
    if (table.dataset.paginate === 'off' || table.tBodies.length !== 1 || (!optIn && table.querySelector('input, select, textarea'))) return;
    const rows = [...table.tBodies[0].rows];
    // Units that page together: a row and the rows after it marked data-page-with-prev.
    const units = [];
    for (const r of rows) { if (r.dataset.pageWithPrev !== undefined && units.length) units.at(-1).push(r); else units.push([r]); }
    if (units.length <= SIZES[0]) return; // nothing to page
    const wrap = table.closest('.table-responsive') ?? table;
    const bar = el('nav', { class: 'jt-pager d-print-none', 'aria-label': 'Table pages' });
    wrap.after(bar);
    const state = { page: 1 };

    function render() {
      const size = saved();
      const live = units.filter((u) => !u[0].hidden && u[0].style.display !== 'none'); // what a search or tab left
      bar.hidden = !live.length;
      const pages = size ? Math.max(1, Math.ceil(live.length / size)) : 1;
      state.page = Math.min(state.page, pages);
      const from = size ? (state.page - 1) * size : 0;
      const to = size ? Math.min(from + size, live.length) : live.length;
      units.forEach((u) => u.forEach((r) => r.classList.remove('d-none', 'd-print-table-row')));
      live.forEach((u, i) => {
        const show = i >= from && i < to;
        u.forEach((r) => {
          r.classList.toggle('d-none', !show);
          r.classList.toggle('d-print-table-row', !show);
        });
      });

      bar.replaceChildren();
      bar.append(el('span', { class: 'jt-pager-count' }, `${from + 1}–${to} of ${live.length}`));

      const label = el('label', { class: 'jt-pager-size' }, 'Rows per page ');
      const select = el('select', { class: 'form-select form-select-sm', 'aria-label': 'Rows per page' });
      for (const n of SIZES) {
        const o = el('option', { value: String(n) }, n ? String(n) : 'All');
        if (n === size) o.selected = true;
        select.append(o);
      }
      select.addEventListener('change', () => { save(Number(select.value)); state.page = 1; pagers.forEach((p) => p()); });
      label.append(select);
      bar.append(label);

      if (pages > 1) {
        const list = el('ul', { class: 'pagination pagination-sm mb-0' });
        const item = (text, page, { disabled = false, active = false, aria } = {}) => {
          const li = el('li', { class: `page-item${disabled ? ' disabled' : ''}${active ? ' active' : ''}` });
          const b = el('button', { type: 'button', class: 'page-link', ...(aria ? { 'aria-label': aria } : {}), ...(active ? { 'aria-current': 'page' } : {}) }, text);
          if (disabled) b.disabled = true;
          else b.addEventListener('click', () => { state.page = page; render(); bar.scrollIntoView({ block: 'nearest' }); });
          li.append(b);
          list.append(li);
        };
        item('‹', state.page - 1, { disabled: state.page === 1, aria: 'Previous page' });
        for (const p of pageList(state.page, pages)) {
          if (p === null) { const li = el('li', { class: 'page-item disabled' }); li.append(el('span', { class: 'page-link' }, '…')); list.append(li); }
          else item(String(p), p, { active: p === state.page, aria: `Page ${p}` });
        }
        item('›', state.page + 1, { disabled: state.page === pages, aria: 'Next page' });
        bar.append(list);
      }
    }
    pagers.push(render);
    table.addEventListener('jt:filtered', () => { state.page = 1; render(); });
    table.addEventListener('jt:show-row', (e) => {
      const size = saved();
      const at = units.filter((u) => !u[0].hidden && u[0].style.display !== 'none').findIndex((u) => u.includes(e.target.closest('tr')));
      if (size && at >= 0) { state.page = Math.floor(at / size) + 1; render(); }
    });
    render();
  }

  const start = () => document.querySelectorAll('table.jt-table').forEach(setup);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
  document.addEventListener('jt:content', start); // a list swapped in by live-search.js
})();
