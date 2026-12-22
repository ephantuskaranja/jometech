// Live search on the lists searched on the server (jobs, customers, invoices…): as you type, the list under the
// box is fetched again and swapped in, without reloading the page. Any GET form in the page content with a
// <input type="search" name="q"> takes part (data-live="off" opts out). Short lists already on the page filter
// in the browser instead (list-filter.js).
//
// Care taken: waits for a pause in typing (no request per key); a newer search cancels the one still on its way,
// so an old answer never replaces a newer one; the search box itself is never replaced, so focus, the cursor and
// letters typed meanwhile stay; the address bar follows (replaceState: Back isn't filled with every letter);
// anything unexpected (login ended, a different page came back, no connection) falls back to a normal page load.
// While typing, the request says so (X-Live-Search), so Search doesn't jump to a lone match before you finish.
(() => {
  const WAIT = 300;
  const boxOf = (form) => form.querySelector('input[type="search"][name="q"]');
  const live = (form) => form?.method?.toLowerCase() === 'get' && form.dataset.live !== 'off' && form.closest('.jt-content') && boxOf(form);
  let timer = 0;
  let pending = null;

  const urlOf = (form) => {
    const url = new URL(form.getAttribute('action') || location.pathname, location.href);
    const params = new URLSearchParams(new FormData(form));
    params.delete('page'); // a new search starts at its first page
    for (const [k, v] of [...params]) if (v === '' && k !== 'q') params.delete(k);
    if (params.get('q') === '') params.delete('q');
    url.search = params.toString();
    return url;
  };

  // The element on the fetched page standing where `el` stands on this one: the same steps down from the root.
  const pathTo = (el, root) => { const steps = []; for (; el !== root; el = el.parentElement) steps.unshift([...el.parentElement.children].indexOf(el)); return steps; };
  const follow = (root, steps) => steps.reduce((el, i) => el?.children[i] ?? null, root);

  // Replace everything in `scope` but the search box: at each level from the box up, the siblings around it.
  function swap(box, scope, next, nextBox) {
    for (let mine = box, theirs = nextBox; mine !== scope; mine = mine.parentElement, theirs = theirs.parentElement) {
      const parent = mine.parentElement;
      const before = []; const after = [];
      let seen = false;
      for (const n of [...theirs.parentElement.childNodes]) { if (n === theirs) seen = true; else (seen ? after : before).push(n); }
      for (const n of [...parent.childNodes]) if (n !== mine) n.remove();
      mine.before(...before);
      mine.after(...after);
      if (mine !== box) for (const a of theirs.attributes) if (a.name !== 'id') mine.setAttribute(a.name, a.value);
    }
    if (next !== scope) for (const a of next.attributes) scope.setAttribute(a.name, a.value);
  }

  async function run(form, { typing = false } = {}) {
    clearTimeout(timer);
    pending?.abort();
    const box = boxOf(form);
    const scope = box.closest('.card') ?? box.closest('.jt-content');
    const url = urlOf(form);
    const ctrl = new AbortController();
    let landed = url;
    pending = ctrl;
    scope.setAttribute('aria-busy', 'true');
    try {
      const res = await fetch(url, { signal: ctrl.signal, credentials: 'same-origin', headers: { Accept: 'text/html', ...(typing ? { 'X-Live-Search': '1' } : {}) } });
      landed = res.url || url;
      if (!res.ok || new URL(landed).pathname !== url.pathname) throw new Error('not this page'); // e.g. the login page, or Enter on one match
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      if (ctrl !== pending) return; // a newer search took over
      const root = document.querySelector('.jt-content');
      const steps = pathTo(scope, root);
      const next = follow(doc.querySelector('.jt-content'), steps);
      const nextBox = next && follow(next, pathTo(box, scope));
      if (!nextBox || nextBox.name !== 'q' || next.className !== scope.className) throw new Error('page changed');
      swap(box, scope, next, nextBox);
      history.replaceState(history.state, '', url);
      document.dispatchEvent(new CustomEvent('jt:content', { detail: { root: scope } })); // paging, sticky headings
    } catch (err) {
      if (err.name === 'AbortError') return;
      location.assign(landed);
    } finally {
      if (ctrl === pending) { scope.removeAttribute('aria-busy'); pending = null; }
    }
  }

  document.addEventListener('input', (e) => {
    const box = e.target;
    if (!(box instanceof HTMLInputElement) || box.name !== 'q' || box.type !== 'search' || e.isComposing) return;
    if (!live(box.form)) return;
    clearTimeout(timer);
    timer = setTimeout(() => run(box.form, { typing: true }), WAIT);
  });
  // Enter searches at once, still without a reload.
  document.addEventListener('submit', (e) => {
    if (!live(e.target) || e.submitter?.name || e.submitter?.hasAttribute('formaction')) return;
    e.preventDefault();
    run(e.target);
  });
})();
