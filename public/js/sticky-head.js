// Long tables keep their column headings in view: as the page scrolls, the heading row slides down to sit under
// the top bar, until the table's end. (CSS position: sticky can't do it here: tables sit in .table-responsive,
// whose sideways scrolling would hold the heading inside it.)
(() => {
  let frame = 0;
  const place = () => {
    frame = 0;
    const top = document.querySelector('.jt-topbar')?.getBoundingClientRect().bottom ?? 0;
    document.querySelectorAll('.jt-content table > thead').forEach((head) => {
      const table = head.parentElement;
      const box = table.getBoundingClientRect();
      const lastRow = table.tBodies[0]?.rows[table.tBodies[0].rows.length - 1];
      const room = box.height - head.offsetHeight - (lastRow?.offsetHeight ?? 0); // stops above the last row
      const shift = Math.round(Math.min(Math.max(0, top - box.top), Math.max(0, room)));
      const stuck = shift > 0;
      if (stuck || head.classList.contains('jt-head-stuck')) {
        head.classList.toggle('jt-head-stuck', stuck);
        for (const cell of head.querySelectorAll('th, td')) cell.style.transform = stuck ? `translateY(${shift}px)` : '';
      }
    });
  };
  const later = () => { frame ||= requestAnimationFrame(place); };
  addEventListener('scroll', later, { passive: true });
  addEventListener('resize', later);
  addEventListener('input', later); // a filtered list changes the table's height
  addEventListener('beforeprint', () => document.querySelectorAll('.jt-head-stuck').forEach((h) => {
    h.classList.remove('jt-head-stuck');
    h.querySelectorAll('th, td').forEach((c) => { c.style.transform = ''; });
  }));
})();
