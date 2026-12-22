// Pages for long tables (reworks 2026-11-29): every list table (.jt-table) shows 5 rows at a time, with
// Previous / Next, the page numbers and a "Rows per page" choice (5, 10, 25, 50, All) remembered on this device.
// Left alone: tables people type into (inputs), tables with more than one body, and those marked
// data-paginate="off". Printing shows every row (d-print-table-row). A list search (list-filter.js) hides the rows
// that don't match (hidden): pages are then made of the matching rows only.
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

  function setup(table) {
    if (table.dataset.paginate === 'off' || table.tBodies.length !== 1 || table.querySelector('input, select, textarea')) return;
    const rows = [...table.tBodies[0].rows];
    if (rows.length <= SIZES[0]) return; // nothing to page
    const wrap = table.closest('.table-responsive') ?? table;
    const bar = el('nav', { class: 'jt-pager d-print-none', 'aria-label': 'Table pages' });
    wrap.after(bar);
    const state = { page: 1 };

    function render() {
      const size = saved();
      const live = rows.filter((r) => !r.hidden); // what a search left
      bar.hidden = !live.length;
      const pages = size ? Math.max(1, Math.ceil(live.length / size)) : 1;
      state.page = Math.min(state.page, pages);
      const from = size ? (state.page - 1) * size : 0;
      const to = size ? Math.min(from + size, live.length) : live.length;
      live.forEach((r, i) => {
        const show = i >= from && i < to;
        r.classList.toggle('d-none', !show);
        r.classList.toggle('d-print-table-row', !show);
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
    render();
  }

  const start = () => document.querySelectorAll('table.jt-table').forEach(setup);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
