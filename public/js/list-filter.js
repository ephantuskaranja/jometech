// A search box on a list page that narrows the rows already on it, as you type (lists short enough to be on one
// page: sites, roles, categories…). <input data-list-filter> inside a .card filters that card's rows: tbody > tr,
// the items of a flush list group, or anything marked data-filter-row. Every word must match, in any order;
// case and accents don't matter. [data-filter-count] shows "N found"; [data-filter-none] shows when nothing does.
(() => {
  const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
  const rowsOf = (scope) => scope.querySelectorAll('[data-filter-row], tbody > tr:not([data-filter-keep]), .list-group-flush > .list-group-item');
  document.addEventListener('input', (e) => {
    const box = e.target.closest?.('input[data-list-filter]');
    if (!box) return;
    const scope = (box.dataset.listFilter && document.querySelector(box.dataset.listFilter)) || box.closest('.card') || document.body;
    const words = norm(box.value).trim().split(' ').filter(Boolean);
    let shown = 0;
    rowsOf(scope).forEach((row) => {
      const ok = words.every((w) => norm(row.textContent).includes(w));
      row.hidden = !ok;
      if (ok) shown += 1;
    });
    const count = scope.querySelector('[data-filter-count]');
    if (count) {
      count.dataset.filterCount ||= count.textContent;
      count.textContent = words.length ? `${shown} found` : count.dataset.filterCount;
    }
    const none = scope.querySelector('[data-filter-none]');
    if (none) none.hidden = !(words.length && !shown);
    // Tables keep their headings only while something is left under them.
    scope.querySelectorAll('table').forEach((t) => {
      t.hidden = Boolean(words.length) && ![...t.tBodies].some((b) => [...b.rows].some((r) => !r.hidden));
      t.dispatchEvent(new CustomEvent('jt:filtered')); // paginate.js: pages of what's left
    });
  });
})();
