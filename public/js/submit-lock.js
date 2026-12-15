// Every form that saves is sent once. The first tap on its button locks the form and shows a spinner;
// more taps (or Enter) do nothing until the next page opens.
//
// Nothing to add to a form: this covers every <form method="post"> on every page. It leaves alone
//   - searches and filters (GET): asking again does no harm;
//   - forms a page sends itself or stops (a question answered "Cancel", a missing signature): they don't
//     leave the page, so they stay unlocked.
// data-stays: for a form that stays on the page when sent (a download). It unlocks after 3 seconds.
(() => {
  const STAYS_MS = 3000;
  const GIVE_UP_MS = 120_000; // no answer for two minutes: let them try again
  const locked = new Map(); // form → how to unlock it
  const saves = (form) => (form.getAttribute('method') ?? '').toLowerCase() === 'post';

  // First of all handlers: a form already on its way is not sent, nor asked about, again.
  window.addEventListener('submit', (e) => {
    if (!locked.has(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  // Last of all handlers: by now the page has had its say on whether the form goes.
  window.addEventListener('submit', (e) => {
    const form = e.target;
    if (e.defaultPrevented || !saves(form) || form.target === '_blank') return;
    lock(form, e.submitter);
  });

  function lock(form, submitter) {
    const undo = [];
    const timer = setTimeout(() => unlock(form), form.hasAttribute('data-stays') ? STAYS_MS : GIVE_UP_MS);
    locked.set(form, () => { clearTimeout(timer); undo.forEach((f) => f()); });
    // Only after the browser has read the form: a disabled button's own value ("Save and confirm") is not sent.
    setTimeout(() => {
      if (!locked.has(form)) return;
      const buttons = [...form.elements].filter((el) => el.type === 'submit' && !el.disabled);
      for (const b of buttons) { b.disabled = true; undo.push(() => { b.disabled = false; }); }
      const button = submitter ?? buttons[0];
      if (!button || button.tagName !== 'BUTTON' || button.querySelector('.spinner-border')) return; // has its own (log in, log out)
      const spinner = document.createElement('span');
      spinner.className = 'spinner-border spinner-border-sm';
      spinner.setAttribute('aria-hidden', 'true');
      button.prepend(spinner);
      button.classList.add('is-sending'); // app.css: the spinner takes the icon's place
      button.setAttribute('aria-busy', 'true');
      undo.push(() => { spinner.remove(); button.classList.remove('is-sending'); button.removeAttribute('aria-busy'); });
    }, 0);
  }

  function unlock(form) {
    const undo = locked.get(form);
    locked.delete(form);
    undo?.();
  }

  // Back button: the page comes back as it was left, so unlock it.
  window.addEventListener('pageshow', (e) => { if (e.persisted) for (const form of [...locked.keys()]) unlock(form); });
})();
