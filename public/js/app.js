// Small behaviours shared by every page.

// Press "/" anywhere (outside a text box) to jump to the global search.
// The menu keeps its scroll position from page to page, and the page you're on is always in view
// (Reports and System sit low in a long menu). Stored for this tab only.
(() => {
  const panel = document.querySelector('.jt-side-panel');
  if (!panel) return;
  const KEY = 'jt-menu-scroll';
  try { panel.scrollTop = Number(sessionStorage.getItem(KEY) ?? 0); } catch { /* storage blocked: start at the top */ }
  const active = panel.querySelector('.jt-nav-link.active');
  if (active) {
    const top = active.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    if (top < 0 || top + active.offsetHeight > panel.clientHeight) panel.scrollTop += top - panel.clientHeight / 3;
  }
  window.addEventListener('pagehide', () => { try { sessionStorage.setItem(KEY, String(panel.scrollTop)); } catch { /* ignore */ } });
})();

document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
  const el = document.activeElement;
  if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
  e.preventDefault();
  document.getElementById('global-search')?.focus();
});

// A success/info message closes itself when its time bar runs out (CSS: .jt-toast;
// pointing at it or focusing it pauses the bar). Warnings and errors stay until closed.
document.querySelectorAll('.jt-flash[data-autoclose]').forEach((el) => {
  el.addEventListener('animationend', () => bootstrap.Alert.getOrCreateInstance(el).close(), { once: true });
});

// Dashboard, Needs attention: each kind of problem is a line that opens to its items. The lines left
// open are remembered on this device, so the card looks the same next time.
(() => {
  const lines = document.querySelectorAll('details[data-attn]');
  if (!lines.length) return;
  const KEY = 'jt-attention-open';
  let open = [];
  try { open = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { /* storage blocked: all closed */ }
  lines.forEach((d) => {
    d.open = open.includes(d.dataset.attn);
    d.addEventListener('toggle', () => {
      const now = [...document.querySelectorAll('details[data-attn][open]')].map((x) => x.dataset.attn);
      try { localStorage.setItem(KEY, JSON.stringify(now)); } catch { /* ignore */ }
    });
  });
})();

// ---------- Take the person to the first mistake on a form ----------
// On a phone the field with the problem is often off screen, under the keyboard or far down a
// long form. After the server sends a form back with errors, or a check in the page stops a
// submit, the first field marked wrong scrolls to the middle of the screen and takes the focus.

/** What can actually be seen for a field marked wrong (a Tom Select hides its <select>). */
function visibleFor(el) {
  if (el.getClientRects().length) return el;
  const ts = el.nextElementSibling?.classList.contains('ts-wrapper') ? el.nextElementSibling : null;
  if (ts?.getClientRects().length) return ts;
  return null;
}

function goToFirstError(root = document) {
  const marked = root.querySelectorAll('.is-invalid, [aria-invalid="true"], .jt-error-text');
  let target = null;
  for (const el of marked) { target = visibleFor(el); if (target) break; }
  if (!target) return false;
  const box = target.getBoundingClientRect();
  const inView = box.top >= 70 && box.bottom <= window.innerHeight - 20;
  if (!inView) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const field = target.matches('input, select, textarea, button, [tabindex]') ? target : target.querySelector('input:not([type=hidden]), select, textarea, [tabindex]');
  // A text box would open the keyboard and cover the message: on a phone, focus only after the scroll.
  if (field && !(field.matches('select[data-tom-select]'))) setTimeout(() => field.focus({ preventScroll: true }), inView ? 0 : 350);
  target.classList.remove('jt-error-pulse'); void target.offsetWidth; target.classList.add('jt-error-pulse');
  return true;
}
window.goToFirstError = goToFirstError;

// Once the page (and Alpine, which may show or hide parts of it) has settled.
window.addEventListener('load', () => {
  if (window.location.hash || document.querySelector('[data-own-errors]')) return; // a link to a place on the page wins
  setTimeout(() => goToFirstError(document.querySelector('#main') ?? document), 60);
});

// A check in the page stopped the form (the signature is missing, a quality check has gaps …):
// handlers on the form run first, so by now the form says whether it was stopped.
document.addEventListener('submit', (e) => {
  const form = e.target;
  if (form.hasAttribute('data-own-errors')) return; // the form takes you there itself (quality check)
  setTimeout(() => { if (e.defaultPrevented) goToFirstError(form); }, 30);
});

// The browser's own checks (a required box left empty) scroll to the field but leave it under the
// top bar on a phone: put it in the middle instead. Only the first field per submit.
let invalidShown = 0;
document.addEventListener('invalid', (e) => {
  if (Date.now() - invalidShown < 500) return;
  invalidShown = Date.now();
  const target = visibleFor(e.target);
  if (target) setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
}, true);

// ---------- Phone numbers, checked as they are typed ----------
// Every <input type="tel"> on every form. Same rules as normalizePhone() in src/core/phone.js
// (the server checks again): Kenyan 07…/01… numbers in any spacing, or +country code for others.
// Letters can't be typed; a number that can't be right says so when you leave the box (or as
// soon as it has too many digits); a right one is tidied to 0712 345 678. A form with a wrong
// number doesn't send: it takes you to the number.

function normalizePhone(input) {
  const trimmed = String(input ?? '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (/^0[17]\d{8}$/.test(digits)) return `+254${digits.slice(1)}`;
  if (/^[17]\d{8}$/.test(digits)) return `+254${digits}`;
  if (/^254[17]\d{8}$/.test(digits)) return `+${digits}`;
  if (trimmed.startsWith('+') && /^\d{8,15}$/.test(digits)) return `+${digits}`;
  return null;
}
const phoneDisplay = (e164) => { const m = /^\+254(\d{3})(\d{3})(\d{3})$/.exec(e164); return m ? `0${m[1]} ${m[2]} ${m[3]}` : e164; };
const PHONE_MESSAGE = 'Check the number. Use a format like 0712 345 678 (or +44 … for other countries).';

/** Why this number can't be right, or '' if it is fine (or still being typed and could be). */
function phoneProblem(value, finished) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  if (normalizePhone(v)) return '';
  const digits = v.replace(/\D/g, '');
  const tooLong = v.startsWith('+') ? digits.length > 15 : digits.length > 12;
  const badStart = !v.startsWith('+') && digits.length >= 2 && !/^(0[17]|[17]|2|25|254[17]?)/.test(digits);
  return finished || tooLong || badStart ? PHONE_MESSAGE : '';
}

function showPhoneProblem(el, message) {
  el.setCustomValidity(message);
  let box = el.parentElement.querySelector(`.jt-phone-check[data-for="${el.id || el.name}"]`);
  if (message && !box) {
    box = document.createElement('div');
    box.className = 'invalid-feedback jt-phone-check';
    box.dataset.for = el.id || el.name;
    box.setAttribute('aria-live', 'polite');
    el.insertAdjacentElement('afterend', box);
  }
  // The server's message for this box (sent with the page) gives way once the number is being fixed.
  const serverMsg = el.id ? document.getElementById(`${el.id}-error`) : null;
  if (serverMsg && serverMsg !== box && el.dataset.phoneTouched) serverMsg.hidden = true;
  if (box) { box.textContent = message; box.style.display = message ? 'block' : 'none'; }
  el.classList.toggle('is-invalid', Boolean(message) || Boolean(serverMsg && !serverMsg.hidden));
  if (message) el.setAttribute('aria-invalid', 'true'); else if (el.dataset.phoneTouched) el.removeAttribute('aria-invalid');
}

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || el.type !== 'tel') return;
  el.dataset.phoneTouched = '1';
  const cleaned = el.value.replace(/[^\d\s+\-()]/g, '').replace(/(?!^)\+/g, '');
  if (cleaned !== el.value) {
    const pos = Math.max(0, (el.selectionStart ?? cleaned.length) - (el.value.length - cleaned.length));
    el.value = cleaned;
    el.setSelectionRange(pos, pos);
    el.dispatchEvent(new Event('input', { bubbles: true })); // let Alpine's x-model see the cleaned value
    return;
  }
  showPhoneProblem(el, phoneProblem(el.value, false));
});

document.addEventListener('focusout', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || el.type !== 'tel' || !el.dataset.phoneTouched) return;
  const ok = normalizePhone(el.value);
  if (ok && el.value.trim() !== phoneDisplay(ok)) {
    el.value = phoneDisplay(ok);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  showPhoneProblem(el, phoneProblem(el.value, true));
});

// Before anything else on the page handles the submit: a wrong number stops it here.
document.addEventListener('submit', (e) => {
  const form = e.target;
  const wrong = [...form.querySelectorAll('input[type="tel"]')].filter((el) => !el.disabled && el.getClientRects().length && phoneProblem(el.value, true));
  if (!wrong.length) return;
  e.preventDefault();
  e.stopPropagation();
  for (const el of wrong) { el.dataset.phoneTouched = '1'; showPhoneProblem(el, PHONE_MESSAGE); }
  goToFirstError(form);
}, true);

const csrfToken = () => document.querySelector('meta[name="csrf-token"]')?.content ?? '';
const getJson = (url) => fetch(url, { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : Promise.reject(r)));

/** Same rules as src/core/vehicle-format.js: "kda123a" → "KDA 123A". */
function formatReg(input) {
  const compact = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!compact) return '';
  const m = /^([A-Z]{2,3})(\d{1,4})([A-Z]?)$/.exec(compact);
  return m ? `${m[1]} ${m[2]}${m[3]}` : String(input).toUpperCase().trim().replace(/\s+/g, ' ');
}

/** Same as regLooksUsual() in src/core/vehicle-format.js: KDA 123A, ZF 1234, GKB 123A. */
const regLooksUsual = (reg) => /^(K[A-Z]{2} \d{3}[A-Z]|Z[A-Z] \d{4}|GK[A-Z] \d{3}[A-Z])$/.test(reg);

// ---------- Numbers with thousands separators while typing ----------
// Any <input data-number> shows 3000 as 3,000 as you type (data-number="decimal" also
// allows two decimals: 12,500.50). The server strips the commas again when it reads the form.

/** "1234567.891" → "1,234,567.89" (decimal) or "1,234,567" (whole numbers). */
function groupDigits(value, decimal) {
  const s = String(value).replace(decimal ? /[^\d.]/g : /\D/g, '');
  const [whole, ...rest] = s.split('.');
  const fraction = decimal && s.includes('.') ? `.${rest.join('').slice(0, 2)}` : '';
  return whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',') + fraction;
}

// Capture phase: runs before Alpine's x-model listener, so the model gets the formatted value too.
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || !el.matches('[data-number]')) return;
  const decimal = el.dataset.number === 'decimal';
  const counts = decimal ? /[\d.]/ : /\d/;
  // Keep the cursor after the same digit it was after, though commas come and go.
  const caret = el.selectionStart ?? el.value.length;
  const digitsBefore = [...el.value.slice(0, caret)].filter((c) => counts.test(c)).length;
  const next = groupDigits(el.value, decimal);
  if (next === el.value) return;
  el.value = next;
  let pos = 0;
  for (let seen = 0; pos < next.length && seen < digitsBefore; pos++) if (counts.test(next[pos])) seen++;
  el.setSelectionRange(pos, pos);
}, true);

// Values already in the page (after a form error, or when editing) get their commas too.
// Something that isn't a number (a mistake shown with its error) is left as typed, to be corrected.
document.querySelectorAll('input[data-number]').forEach((el) => {
  if (/^[\d,.\s]+$/.test(el.value)) el.value = groupDigits(el.value, el.dataset.number === 'decimal');
});

/**
 * Phone photos are 3–6 MB: shrink to 1600 px JPEG (about 300 KB) before uploading, so it's quick
 * on a slow workshop connection. Drawing on a canvas also drops the location data.
 * If the browser can't read the file (e.g. HEIC on Android), send it as it is and let the server decide.
 */
async function shrinkPhoto(file, size = 1600) {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return (await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8))) ?? file;
  } catch {
    return file;
  }
}

// Searchable dropdowns: any <select data-tom-select> becomes a Tom Select.
// With data-tom-url="/api/…" the first names load on click, to scroll and choose from, and typing
// searches the server. The endpoint answers ?q=… (empty: the start of the list) with at most
// TOM_PAGE rows of JSON: [{ "value": "12", "label": "Mwangi Transporters" }, …]
const TOM_PAGE = 50;
function initSearchableSelects(root = document) {
  if (!window.TomSelect) return;
  root.querySelectorAll('select[data-tom-select]:not(.tomselected)').forEach((el) => {
    const url = el.dataset.tomUrl;
    const options = {
      maxOptions: TOM_PAGE,
      // The empty first <option> stays in the form (so nothing chosen sends ""), but Tom Select
      // shows its text as a placeholder that clears when you type, not as a chosen item.
      placeholder: el.dataset.placeholder,
      allowEmptyOption: false,
      plugins: el.multiple ? ['remove_button'] : [],
      render: { no_results: () => '<div class="no-results">No matches. Check the spelling.</div>' },
    };
    // data-tom-create="customer": typing a name that isn't found offers "+ Add new customer",
    // which opens the quick-add window (customers/views/quick-add.ejs) and selects the result.
    // data-tom-create-as="bank" opens it with that type of customer chosen ("Add new bank").
    if (el.dataset.tomCreate) {
      const as = el.dataset.tomCreateAs;
      options.create = (input, done) => {
        window.dispatchEvent(new CustomEvent(`jt:quick-add-${el.dataset.tomCreate}`, { detail: { name: input, done, category: as } }));
      };
      options.createOnBlur = false;
      options.render.option_create = (data, escape) => `<div class="create"><i class="bi bi-plus-lg"></i> Add new ${escape(as ?? el.dataset.tomCreate)} “${escape(data.input)}”</div>`;
    }
    // data-tom-free: a name that isn't in the list can be used as typed ("Use “Eunice”"),
    // sent as "name:Eunice" for the server to keep as plain text.
    // data-tom-free-note="not on the staff list" changes the "(not a saved contact)" wording.
    if (el.dataset.tomFree) {
      const note = el.dataset.tomFreeNote || 'not a saved contact';
      // label for lists loaded from a url (labelField 'label'), text for plain <option> lists (Tom Select's default).
      options.create = (input) => { const shown = `${input.trim()} (${note})`; return { value: `name:${input.trim()}`, label: shown, text: shown }; };
      options.createOnBlur = true;
      options.render.option_create = (data, escape) => `<div class="create"><i class="bi bi-person-plus"></i> Use “${escape(data.input)}” (${escape(note)})</div>`;
      options.render.no_results = () => '<div class="no-results">Not found. Keep typing the full name to use it.</div>';
    }
    if (url) {
      const found = new Map(); // what was typed → the values the server answered
      let note; // "Showing the first 50", under a list that has more
      Object.assign(options, {
        valueField: 'value',
        labelField: 'label',
        searchField: ['label'],
        preload: 'focus',
        shouldLoad: () => true,
        load(query, callback) {
          fetch(`${url}?q=${encodeURIComponent(query)}`, { headers: { Accept: 'application/json' } })
            .then((res) => (res.ok ? res.json() : Promise.reject(new Error(res.status))))
            .then((rows) => {
              found.set(query.trim(), new Set(rows.map((r) => String(r.value))));
              note.hidden = rows.length < TOM_PAGE;
              callback(rows);
            })
            .catch(() => callback());
        },
        // The server also matches what the label doesn't show (a phone number, a reg typed without
        // its space), so its answers stay in the list even when the label alone wouldn't match.
        score(query) {
          const byLabel = this.getScoreFunction(query);
          const answered = found.get(query.trim());
          return (item) => byLabel(item) || (answered?.has(String(item.value)) ? 0.01 : 0);
        },
        onInitialize() {
          note = document.createElement('div');
          note.className = 'jt-pick-more';
          note.textContent = `Showing the first ${TOM_PAGE}. Type to find the others.`;
          note.hidden = true;
          this.dropdown.append(note);
        },
      });
    }
    new window.TomSelect(el, options);
  });
}
initSearchableSelects();

/**
 * Item pickers on order, stock and issue lines: a Tom Select built from a list, for rows Alpine adds and removes.
 * Only what is on the list can be chosen (a typo can't slip through as free text).
 *   options()       [{ value, label, sub? }]: read again each time it opens, so an item added on one line shows on all
 *   onChange(value) updates the row
 *   create(name, done)  optional: offers "Add new item “…”"; call done({ value, label }) when saved, or done() if not
 * Use: <select class="form-select" x-init="$nextTick(() => picker($el, row))"></select>
 */
/** The first box after a picker in its line (a line card, or a block marked data-pick-row) that can be typed in. */
function focusNextField(el) {
  const row = el.closest('.jt-po-line, [data-pick-row]');
  if (!row) return;
  const after = [...row.querySelectorAll('input:not([type=hidden]), select, textarea')].find((f) => f !== el && !f.closest('.ts-wrapper')
    && (el.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING) && f.offsetParent !== null && !f.disabled && !f.readOnly);
  if (!after) return;
  after.focus();
  if (after.select && after.tagName === 'INPUT') after.select();
}

function mountPicker(el, { options, value = '', onChange, create = null, placeholder = 'Type to search' }) {
  if (!window.TomSelect || el.tomselect) return;
  const config = {
    options: options(), items: value ? [String(value)] : [],
    valueField: 'value', labelField: 'label', searchField: ['label'],
    maxOptions: 100, placeholder, allowEmptyOption: false,
    render: {
      option: (d, escape) => `<div class="jt-pick-option"><span>${escape(d.label)}</span>${d.sub ? `<small>${escape(d.sub)}</small>` : ''}</div>`,
      item: (d, escape) => `<div>${escape(d.label)}</div>`,
      no_results: () => '<div class="no-results">No matches. Check the spelling.</div>',
    },
    onDropdownOpen() { for (const o of options()) if (!this.options[o.value]) this.addOption(o); },
    onChange: (v) => onChange(v),
    // Chosen (or just added): the cursor goes on to the line's next box, usually the quantity, ready to type over.
    onItemAdd() { setTimeout(() => focusNextField(el), 30); },
  };
  if (create) {
    Object.assign(config, {
      create: (input, callback) => create(input.trim(), (opt) => callback(opt ? { ...opt, value: String(opt.value) } : undefined)),
      createOnBlur: false,
    });
    config.render.option_create = (d, escape) => `<div class="create"><i class="bi bi-plus-lg"></i> Add new item “${escape(d.input)}”</div>`;
  }
  new window.TomSelect(el, config);
}
window.mountPicker = mountPicker;

// ---------- Alpine components used by several pages ----------
// Registered before Alpine starts (this file loads before Alpine's deferred script runs).
document.addEventListener('alpine:init', () => {
  const { Alpine } = window;

  // Top-bar search: suggestions as you type, Enter opens the full results page.
  Alpine.data('globalSearch', () => ({
    q: '', results: [], open: false, active: 0, timer: null,
    find() {
      clearTimeout(this.timer);
      if (this.q.trim().length < 2) { this.results = []; this.open = false; return; }
      this.timer = setTimeout(async () => {
        try {
          this.results = (await getJson(`/api/search?q=${encodeURIComponent(this.q)}`)).results;
          this.active = 0;
          this.open = true;
        } catch { this.open = false; }
      }, 200);
    },
    move(step) { if (this.results.length) this.active = (this.active + step + this.results.length) % this.results.length; },
    go(e) {
      const pick = this.open && this.results[this.active];
      if (pick) { e.preventDefault(); window.location.href = pick.url; }
      // otherwise the form submits to /search
    },
  }));

  // "Existing customer: ABC Transport. Use this?" under a phone field.
  Alpine.data('phoneCheck', (exceptId = null) => ({
    matches: [],
    async check(phone) {
      if (String(phone).replace(/\D/g, '').length < 9) { this.matches = []; return; }
      try {
        const { matches } = await getJson(`/api/customers/check-phone?phone=${encodeURIComponent(phone)}${exceptId ? `&except=${exceptId}` : ''}`);
        this.matches = matches;
      } catch { this.matches = []; }
    },
  }));

  // Vehicle form: tidy the reg, warn about duplicates, load the customer's contacts.
  Alpine.data('vehicleForm', ({ vehicleId = null, contacts = [], contactId = '' } = {}) => ({
    reg: '', duplicate: null, contacts, contactId: String(contactId ?? ''),
    tidyReg(el) { el.value = formatReg(el.value); this.checkDuplicate(); },
    async checkDuplicate() {
      const reg = this.$refs.reg?.value ?? '';
      const chassis = this.$refs.chassis?.value ?? '';
      if (!reg && !chassis) { this.duplicate = null; return; }
      try {
        const params = new URLSearchParams({ reg, chassis, except: vehicleId ?? '' });
        this.duplicate = (await getJson(`/api/vehicles/check?${params}`)).match;
      } catch { this.duplicate = null; }
    },
    async customerChanged(id) {
      this.contactId = '';
      this.contacts = id ? await getJson(`/api/customers/${id}/contacts`).catch(() => []) : [];
    },
  }));

  // Check-in form: chosen vehicle's details, usual contact, odometer warning, item rows.
  Alpine.data('checkinForm', ({ mode = 'existing', vehicle = null, issueTag = false, odometer = '', odometerBroken = false, fuel = '', rows = [], freeName = false } = {}) => ({
    mode, vehicle, issueTag, odometer, odometerBroken, fuel, rows, regOdd: false,
    freeName, // "brought in by" is a typed name, not a saved contact: ask for their phone
    get odometerLow() {
      const last = this.vehicle?.lastVisit?.odometer;
      const now = Number(String(this.odometer).replace(/\D/g, ''));
      return this.mode === 'existing' && !this.odometerBroken && last != null && now > 0 && now < last;
    },
    fmtDate: (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
    tidyReg(el) {
      el.value = formatReg(el.value);
      this.regOdd = el.value !== '' && !regLooksUsual(el.value);
    },
    async vehicleChanged(id) {
      this.vehicle = id ? await getJson(`/api/check-in/vehicles/${id}`).catch(() => null) : null;
      // Fill in who usually brings it, unless someone is already chosen.
      const contact = this.$refs.contact?.tomselect;
      if (this.vehicle?.contact && contact && !contact.getValue()) {
        contact.addOption(this.vehicle.contact);
        contact.setValue(String(this.vehicle.contact.value), true);
      }
    },
    addRow(description = '') {
      this.rows.push({ description, quantity: '1' });
      if (!description) this.$nextTick(() => this.$root.querySelector('.jt-items-row:last-child input')?.focus());
    },
    // A quick pick fills the first empty row, adds one more to an existing row, or adds a row.
    addPreset(name) {
      const same = this.rows.find((r) => r.description.trim().toLowerCase() === name.toLowerCase());
      if (same) { same.quantity = String((Number(same.quantity) || 0) + 1); return; }
      const empty = this.rows.find((r) => !r.description.trim());
      if (empty) empty.description = name;
      else this.addRow(name);
    },
    removeRow(i) {
      this.rows.splice(i, 1);
      if (!this.rows.length) this.rows.push({ description: '', quantity: '1' });
    },
  }));

  // Signature box: draw with a finger, stylus or mouse; sent as a PNG data URL.
  // Strokes are kept so the drawing survives the box being resized (phone rotated).
  // A finished signature locks a moment after the last stroke: the page then scrolls normally over the
  // box (a thumb scrolling past can't add a stray line). "Change" unlocks it, "Undo" takes off the last stroke.
  Alpine.data('signaturePad', ({ lockAfter = 2500 } = {}) => ({
    strokes: [], current: null, empty: true, missing: false, busy: false, ctx: null, locked: false, lockTimer: null, fromImage: false,
    init() {
      this.resize();
      new ResizeObserver(() => this.resize()).observe(this.$refs.canvas);
      this.addTools();
      this.$watch('locked', (v) => this.pad().classList.toggle('is-locked', v));
    },
    pad() { return this.$refs.canvas.parentElement; },
    // Undo / Change buttons inside the box, the same on every page that has a signature box.
    addTools() {
      const tools = document.createElement('div');
      tools.className = 'jt-sign-tools';
      tools.innerHTML = '<button type="button" class="btn btn-sm btn-light" data-act="undo"><i class="bi bi-arrow-counterclockwise"></i>Undo</button>'
        + '<button type="button" class="btn btn-sm btn-light" data-act="change"><i class="bi bi-pencil"></i>Change</button>';
      tools.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'undo') this.undo();
        if (act === 'change') this.unlock();
      });
      const lockNote = document.createElement('div');
      lockNote.className = 'jt-sign-locked';
      lockNote.innerHTML = '<i class="bi bi-lock"></i>Signed. Tap <strong>Change</strong> to sign again';
      this.pad().append(tools, lockNote);
      const sync = () => {
        tools.querySelector('[data-act="undo"]').hidden = this.empty || this.locked;
        tools.querySelector('[data-act="change"]').hidden = !this.locked;
      };
      this.$watch('empty', sync); this.$watch('locked', sync); sync();
    },
    resize() {
      const canvas = this.$refs.canvas;
      const ratio = window.devicePixelRatio || 1;
      // Scrolling on a phone shows and hides the address bar; the box itself doesn't change size then.
      if (canvas.width === Math.round(canvas.offsetWidth * ratio) && canvas.height === Math.round(canvas.offsetHeight * ratio) && this.ctx) return;
      canvas.width = canvas.offsetWidth * ratio;
      canvas.height = canvas.offsetHeight * ratio;
      this.ctx = canvas.getContext('2d');
      this.ctx.scale(ratio, ratio);
      this.redraw();
    },
    point(e) {
      const r = this.$refs.canvas.getBoundingClientRect();
      // Stored as fractions of the box, so a resize keeps the shape.
      return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    },
    start(e) {
      if (this.locked) return; // the page is being scrolled over a finished signature
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      clearTimeout(this.lockTimer);
      this.$refs.canvas.setPointerCapture?.(e.pointerId);
      this.current = [this.point(e)];
      this.strokes.push(this.current);
    },
    move(e) {
      if (!this.current || this.locked) return;
      e.preventDefault();
      this.current.push(this.point(e));
      this.redraw();
    },
    end() {
      if (!this.current) return;
      if (this.current.length === 1) this.current.push(this.current[0]); // a dot
      this.current = null;
      this.empty = false;
      this.missing = false;
      clearTimeout(this.lockTimer);
      this.lockTimer = setTimeout(() => { if (!this.current && !this.empty) this.locked = true; }, lockAfter);
    },
    redraw() {
      const { ctx } = this;
      const w = this.$refs.canvas.offsetWidth, h = this.$refs.canvas.offsetHeight;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#0b1a5c';
      ctx.lineWidth = 2.5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const stroke of this.strokes) {
        ctx.beginPath();
        stroke.forEach(([x, y], i) => {
          const [px, py] = [x * w, y * h];
          if (i === 0) { ctx.moveTo(px, py); return; }
          // Smooth: curve through the midpoints between samples.
          const [lx, ly] = stroke[i - 1];
          ctx.quadraticCurveTo(lx * w, ly * h, (lx * w + px) / 2, (ly * h + py) / 2);
        });
        ctx.stroke();
      }
    },
    undo() {
      clearTimeout(this.lockTimer);
      this.strokes.pop();
      this.empty = !this.strokes.length;
      this.redraw();
    },
    unlock() { clearTimeout(this.lockTimer); this.locked = false; },
    clear() {
      clearTimeout(this.lockTimer);
      this.strokes = [];
      this.empty = true;
      this.locked = false;
      this.redraw();
    },
    // A saved signature (the person's own, from My signature) drawn into the box as an image.
    useImage(url) {
      const img = new Image();
      img.onload = () => {
        this.strokes = [];
        this.redraw();
        const w = this.$refs.canvas.offsetWidth, h = this.$refs.canvas.offsetHeight;
        const scale = Math.min(w / img.width, h / img.height, 1);
        this.ctx.drawImage(img, (w - img.width * scale) / 2, (h - img.height * scale) / 2, img.width * scale, img.height * scale);
        this.empty = false; this.missing = false; this.locked = true; this.fromImage = true;
      };
      img.src = url;
    },
    submit(e) {
      if (this.empty) { e.preventDefault(); this.missing = true; return; }
      this.$refs.output.value = this.$refs.canvas.toDataURL('image/png');
      this.busy = true;
    },
  }));

  // My signature → upload a scan or photo, for someone who can't sign on the screen (client request 2026-12-14).
  // Cleaned here in the browser, so the preview is exactly what is saved: the paper becomes see-through (judged
  // against the paper around each spot, so a shadow across a phone photo doesn't turn into ink), cropped to the
  // ink and made small. It goes to the server as the same PNG the signature pad sends.
  Alpine.data('signatureUpload', () => {
    let picture = null; // the chosen picture (kept outside Alpine: big pixel arrays don't belong in reactive data)
    let base = null;    // { w, h, rgb, light, paper } for the current turn, reused when the slider moves
    return {
      rotation: 0, strength: 50, preview: '', error: '', busy: false, chosen: false,
      async choose(e) {
        const file = e.target.files?.[0];
        Object.assign(this, { error: '', preview: '', rotation: 0, chosen: false });
        picture = null; base = null;
        if (!file) return;
        if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { this.error = 'Choose a photo or scan saved as JPG, PNG or WEBP.'; return; }
        if (file.size > 15 * 1024 * 1024) { this.error = 'That picture is over 15 MB. Take a smaller photo, or scan at a lower setting.'; return; }
        try { picture = await createImageBitmap(file); } catch { this.error = 'That picture couldn’t be opened. Try another, or take a new photo.'; return; }
        this.chosen = true;
        this.prepare();
        this.paint();
      },
      rotate() { this.rotation = (this.rotation + 90) % 360; this.prepare(); this.paint(); },
      // Upright, at most 1400 px across; the lightness of each pixel and of the paper around it.
      prepare() {
        const scale = Math.min(1, 1400 / Math.max(picture.width, picture.height));
        const w0 = Math.round(picture.width * scale), h0 = Math.round(picture.height * scale);
        const turned = this.rotation % 180 !== 0;
        const w = turned ? h0 : w0, h = turned ? w0 : h0;
        const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#fff'; // a see-through PNG counts as white paper
        ctx.fillRect(0, 0, w, h);
        ctx.translate(w / 2, h / 2);
        ctx.rotate((this.rotation * Math.PI) / 180);
        ctx.drawImage(picture, -w0 / 2, -h0 / 2, w0, h0);
        const rgb = ctx.getImageData(0, 0, w, h).data;
        const light = new Float32Array(w * h);
        for (let i = 0; i < light.length; i += 1) light[i] = 0.299 * rgb[i * 4] + 0.587 * rgb[i * 4 + 1] + 0.114 * rgb[i * 4 + 2];
        // The paper: the lighter end (90th percentile) of each 40 px block, blended between blocks.
        const B = 40, bw = Math.ceil(w / B), bh = Math.ceil(h / B);
        const blocks = new Float32Array(bw * bh);
        for (let by = 0; by < bh; by += 1) {
          for (let bx = 0; bx < bw; bx += 1) {
            const vals = [];
            for (let y = by * B; y < Math.min(h, by * B + B); y += 1) for (let x = bx * B; x < Math.min(w, bx * B + B); x += 1) vals.push(light[y * w + x]);
            vals.sort((a, b) => a - b);
            blocks[by * bw + bx] = vals[Math.floor(vals.length * 0.9)];
          }
        }
        const paper = new Float32Array(w * h);
        for (let y = 0; y < h; y += 1) {
          const fy = Math.min(Math.max((y + 0.5) / B - 0.5, 0), bh - 1), y0 = Math.floor(fy), y1 = Math.min(y0 + 1, bh - 1), ty = fy - y0;
          for (let x = 0; x < w; x += 1) {
            const fx = Math.min(Math.max((x + 0.5) / B - 0.5, 0), bw - 1), x0 = Math.floor(fx), x1 = Math.min(x0 + 1, bw - 1), tx = fx - x0;
            const top = blocks[y0 * bw + x0] * (1 - tx) + blocks[y0 * bw + x1] * tx;
            const bottom = blocks[y1 * bw + x0] * (1 - tx) + blocks[y1 * bw + x1] * tx;
            paper[y * w + x] = Math.max(top * (1 - ty) + bottom * ty, 1);
          }
        }
        base = { w, h, rgb, light, paper };
      },
      // Ink = clearly darker than the paper around it; the slider sets how much darker. Then crop and shrink.
      paint() {
        if (!base) return;
        const { w, h, rgb, light, paper } = base;
        const from = 0.3 - this.strength * 0.0025; // slider 0 → only the darkest ink, 100 → faint pencil too
        const out = new ImageData(w, h);
        const rows = new Uint32Array(h), cols = new Uint32Array(w);
        for (let i = 0; i < light.length; i += 1) {
          const dark = (paper[i] - light[i]) / paper[i];
          let a = Math.min(Math.max((dark - from) / 0.2, 0), 1);
          if (a < 0.15) a = 0;
          if (!a) continue;
          const o = i * 4;
          out.data[o] = rgb[o] * 0.6; out.data[o + 1] = rgb[o + 1] * 0.6; out.data[o + 2] = rgb[o + 2] * 0.6; // ink a little darker than in the photo
          out.data[o + 3] = Math.round(a * 255);
          if (a > 0.5) { rows[Math.floor(i / w)] += 1; cols[i % w] += 1; }
        }
        // Crop to the ink: rows and columns with at least 2 inked pixels (a speck of dust doesn't count), plus a margin.
        const first = (counts) => counts.findIndex((n) => n >= 2);
        const last = (counts) => counts.length - 1 - [...counts].reverse().findIndex((n) => n >= 2);
        const top = first(rows), left = first(cols);
        if (top < 0 || left < 0) { this.preview = ''; this.error = 'No signature found in that picture. Move the slider to the right, or take a clearer photo.'; return; }
        this.error = '';
        const pad = 12;
        const x0 = Math.max(left - pad, 0), y0 = Math.max(top - pad, 0);
        const cw = Math.min(last(cols) + pad, w - 1) - x0 + 1, ch = Math.min(last(rows) + pad, h - 1) - y0 + 1;
        const full = Object.assign(document.createElement('canvas'), { width: w, height: h });
        full.getContext('2d').putImageData(out, 0, 0);
        // At most 900 × 300 (what prints need); smaller still if the file would be too big to send.
        for (let max = 900; max >= 300; max -= 150) {
          const scale = Math.min(1, max / cw, (max / 3) / ch);
          const small = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(cw * scale)), height: Math.max(1, Math.round(ch * scale)) });
          const sctx = small.getContext('2d');
          sctx.imageSmoothingQuality = 'high';
          sctx.drawImage(full, x0, y0, cw, ch, 0, 0, small.width, small.height);
          this.preview = small.toDataURL('image/png');
          if (this.preview.length < 380_000) return;
        }
      },
      submit(e) {
        if (!this.preview) { e.preventDefault(); this.error ||= 'Choose a photo or scan of your signature first.'; return; }
        this.busy = true;
      },
    };
  });

  // Enquiry form (enquiries/views/form.ejs). "Who called": an existing customer first (sheet row 54),
  // whose name and phone fill in (and stay editable), or a new caller typed in.
  Alpine.data('enquiryForm', ({ mode = 'existing', hasCustomer = false, vehicles = [], workType = '', kind = '' } = {}) => ({
    mode, hasCustomer, vehicles, workType, kind, match: null,
    filled: { name: '', phone: '' }, // what was last filled in for a customer, so it can be replaced but typing never is
    init() {
      if (this.hasCustomer) this.filled = { name: this.$refs.name.value, phone: this.$refs.phone.value };
    },
    fill(key, value) {
      const el = this.$refs[key];
      if (el.value.trim() && el.value !== this.filled[key]) return; // typed by hand: keep it
      el.value = value;
      this.filled[key] = value;
    },
    modeChanged() {
      this.match = null;
      if (this.mode === 'new') this.$refs.customer.tomselect?.clear(); // fires change → customerChanged('')
      else this.$nextTick(() => this.$refs.customer.tomselect?.focus());
    },
    async customerChanged(id) {
      this.hasCustomer = Boolean(id);
      this.match = null;
      if (!id) { this.vehicles = []; this.fill('name', ''); this.fill('phone', ''); return; }
      const caller = await getJson(`/api/enquiries/caller?customer_id=${id}`).catch(() => null);
      this.vehicles = caller?.vehicles ?? [];
      if (caller) { this.fill('name', caller.name); this.fill('phone', caller.phone); }
    },
    async checkPhone(phone) {
      if (this.hasCustomer || phone.replace(/\D/g, '').length < 9) { this.match = null; return; }
      const { matches } = await getJson(`/api/customers/check-phone?phone=${encodeURIComponent(phone)}`).catch(() => ({ matches: [] }));
      this.match = matches[0] ?? null;
    },
    useMatch() {
      const ts = this.$refs.customer.tomselect;
      this.mode = 'existing';
      ts.addOption({ value: this.match.id, label: `${this.match.name} (${this.match.number})` });
      ts.setValue(this.match.id); // fires change → customerChanged
    },
  }));

  // Proforma form (proformas/views/form.ejs): line rows with a running total (VAT included),
  // the customer's vehicles, and "start from another proforma".
  Alpine.data('proformaForm', ({ rows = [], vehicles = [], hasCustomer = false, vatRate = 16, enquiryId = '' } = {}) => {
    let next = 0;
    const num = (v) => Number(String(v ?? '').replace(/[,\s]/g, '')) || 0;
    // Prices from the server (a copy, a draft) show as 800,000 like typed ones.
    const grouped = (v) => (/^\d+(\.\d+)?$/.test(String(v)) ? num(v).toLocaleString('en-KE', { maximumFractionDigits: 2 }) : v);
    const row = (r = {}) => ({ key: next++, quantity: '1', unit: 'Unit', description: '', ...r, unit_price: grouped(r.unit_price ?? '') });
    return {
      rows: rows.map(row), vehicles, hasCustomer,
      amount: (r) => Math.round(num(r.quantity === '' ? 1 : r.quantity) * num(r.unit_price) * 100) / 100,
      get total() { return Math.round(this.rows.reduce((sum, r) => sum + this.amount(r), 0) * 100) / 100; },
      get vat() { return Math.round((this.total * vatRate / (100 + vatRate)) * 100) / 100; },
      money: (n) => (n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      addRow() {
        this.rows.push(row());
        this.$nextTick(() => this.$root.querySelector('.jt-lines-row:last-child textarea')?.focus());
      },
      removeRow(i) {
        this.rows.splice(i, 1);
        if (!this.rows.length) this.rows.push(row());
      },
      async customerChanged(id) {
        this.hasCustomer = Boolean(id);
        this.vehicles = id ? await getJson(`/api/proformas/vehicles?customer_id=${id}`).catch(() => []) : [];
      },
      // Reloads the form with that proforma's lines and notes; keeps the customer and enquiry chosen here.
      copyFrom(el) {
        const id = el.value;
        if (!id) return;
        if (this.rows.some((r) => r.description.trim()) && !window.confirm('Replace the lines you have typed with the copied ones?')) {
          el.tomselect?.clear(true);
          return;
        }
        const params = new URLSearchParams({ copy: id });
        const customer = this.$refs.customer?.value;
        if (customer) params.set('customer_id', customer);
        if (enquiryId) params.set('enquiry', enquiryId);
        window.location.href = `/proformas/new?${params}`;
      },
    };
  });

  // Job form (jobs/views/form.ejs): work rows and the customer's vehicles.
  Alpine.data('jobForm', ({ rows = [], vehicles = [], hasCustomer = false, notHere = false } = {}) => {
    let next = 0;
    const row = (r = {}) => ({ key: next++, quantity: '1', unit: 'Unit', description: '', ...r });
    return {
      rows: rows.map(row), vehicles, hasCustomer, notHere,
      addRow() {
        this.rows.push(row());
        this.$nextTick(() => this.$root.querySelector('.jt-lines-row:last-child textarea')?.focus());
      },
      removeRow(i) {
        this.rows.splice(i, 1);
        if (!this.rows.length) this.rows.push(row());
      },
      async customerChanged(id) {
        this.hasCustomer = Boolean(id);
        this.vehicles = id ? await getJson(`/api/jobs/vehicles?customer_id=${id}`).catch(() => []) : [];
      },
      // Back from adding a vehicle in another tab ("Not here yet"): the new one joins the list.
      async refreshVehicles() {
        const id = this.$root.querySelector('[name=customer_id]')?.value;
        if (!this.notHere || !id) return;
        const keep = this.$root.querySelector('[name=vehicle_id]')?.value;
        this.vehicles = await getJson(`/api/jobs/vehicles?customer_id=${id}`).catch(() => this.vehicles);
        this.$nextTick(() => { const sel = this.$root.querySelector('[name=vehicle_id]'); if (sel && keep) sel.value = keep; });
      },
    };
  });

  // Job type form (job-types/views/form.ejs): a list of steps to add to, remove from and reorder.
  Alpine.data('jobTypeForm', ({ rows = [], qcStep = '', signoffStep = '' } = {}) => {
    let next = 0;
    const row = (name = '') => ({ key: next++, name });
    return {
      rows: rows.map(row),
      qcStep, // the step a passed quality check ticks off (a step name, or '' for none)
      signoffStep, // the step the customer's sign-off ticks off
      get stepNames() { return this.rows.map((r) => r.name.replace(/\s+/g, ' ').trim()).filter(Boolean); },
      addRow(after) {
        this.rows.splice(after + 1, 0, row());
        this.$nextTick(() => this.$root.querySelectorAll('.jt-step-row input')[after + 1]?.focus());
      },
      removeRow(i) {
        this.rows.splice(i, 1);
        if (!this.rows.length) this.rows.push(row());
      },
      move(i, by) {
        const [item] = this.rows.splice(i, 1);
        this.rows.splice(i + by, 0, item);
      },
    };
  });

  // System → Quality checklist (qc/views/checklist.ejs): sections of items, sent as JSON on save.
  Alpine.data('qcChecklist', ({ sections = [] } = {}) => {
    let next = 0;
    const item = (text = '') => ({ key: next++, text });
    const section = (s = {}) => ({ key: next++, name: s.name ?? '', rework_step: s.rework_step ?? '', items: (s.items?.length ? s.items : ['']).map(item) });
    const move = (list, i, by) => { const [x] = list.splice(i, 1); list.splice(i + by, 0, x); };
    return {
      sections: sections.map(section),
      addSection() { this.sections.push(section()); },
      removeSection(i) {
        const s = this.sections[i];
        if (s.items.some((x) => x.text.trim()) && !confirm(`Remove “${s.name || 'this section'}” and its items?`)) return;
        this.sections.splice(i, 1);
      },
      moveSection(i, by) { move(this.sections, i, by); },
      addItem(s, after) { s.items.splice(after + 1, 0, item()); },
      removeItem(s, i) { s.items.splice(i, 1); if (!s.items.length) s.items.push(item()); },
      moveItem(s, i, by) { move(s.items, i, by); },
      pack() {
        this.$refs.data.value = JSON.stringify(this.sections.map((s) => ({ name: s.name, rework_step: s.rework_step, items: s.items.map((x) => x.text) })));
      },
    };
  });

  // A quality check (qc/views/show.ejs). Each row takes the colour of its answer. Finish with gaps
  // (unanswered, or failed with nothing said or nowhere chosen to put it right) doesn't send:
  // it marks them and takes you to the first.
  Alpine.data('qcInspection', (total) => ({
    total, answered: 0, failed: 0, flagged: 0,
    rows() { return [...this.$root.querySelectorAll('.jt-qc-item')]; },
    answer(row) { return row.querySelector('input.btn-check:checked')?.value ?? ''; },
    gap(row) {
      const r = this.answer(row);
      if (!r) return 'answer';
      if (r !== 'fail') return null;
      if (!row.querySelector('.jt-qc-note').value.trim()) return 'note';
      return row.querySelector('.jt-qc-redo select').value ? null : 'redo';
    },
    field(row, gap) {
      return { note: row.querySelector('.jt-qc-note'), redo: row.querySelector('.jt-qc-redo select') }[gap] ?? row.querySelector('input.btn-check');
    },
    count() {
      let answered = 0, failed = 0, flagged = 0;
      for (const row of this.rows()) {
        const r = this.answer(row);
        const note = row.querySelector('.jt-qc-note');
        row.classList.remove('is-pass', 'is-fail', 'is-na');
        if (r) { answered++; row.classList.add(`is-${r}`); }
        if (r === 'fail') failed++;
        note.placeholder = r === 'fail' ? 'What is wrong? (needed for a failure)' : 'Note (optional)';
        if (row.classList.contains('is-flagged') && !this.gap(row)) {
          row.classList.remove('is-flagged');
          row.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
        }
        if (row.classList.contains('is-flagged')) flagged++;
      }
      Object.assign(this, { answered, failed, flagged });
    },
    fill(section, value) {
      // Remember the section as it was, so "Undo all" puts back exactly what "All pass" changed.
      section.jtBefore = this.sectionRows(section).map((row) => [row, this.answer(row)]);
      section.querySelectorAll('.jt-qc-item').forEach((row) => { if (!this.answer(row)) row.querySelector(`input.btn-check[value=${value}]`).checked = true; });
      this.count();
    },
    sectionRows(section) { return [...section.querySelectorAll('.jt-qc-item')]; },
    sectionAnswered(section) { void this.answered; return this.sectionRows(section).some((row) => this.answer(row)); },
    // Undo all, for one section (e.g. Hydraulics, Finishing): right after "All pass" / "All N/A" it puts the
    // answers back as they were; otherwise it clears every answer in the section, after asking.
    undoSection(section, name) {
      const before = section.jtBefore;
      if (before) {
        for (const [row, was] of before) {
          row.querySelectorAll('input.btn-check').forEach((input) => { input.checked = input.value === was; });
        }
        delete section.jtBefore;
      } else {
        if (!confirm(`Clear every answer in ${name}? Notes stay; you answer the items again.`)) return;
        this.sectionRows(section).forEach((row) => row.querySelectorAll('input.btn-check').forEach((input) => { input.checked = false; }));
      }
      this.count();
    },
    goTo(row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      this.field(row, this.gap(row)).focus({ preventScroll: true });
      row.classList.remove('is-target'); void row.offsetWidth; row.classList.add('is-target');
    },
    nextGap() { const row = this.rows().find((r) => this.gap(r)); if (row) this.goTo(row); },
    check(e) {
      if (e.submitter?.value !== '1') return;
      const open = this.rows().filter((r) => this.gap(r));
      if (!open.length) return;
      e.preventDefault();
      for (const row of open) {
        row.classList.add('is-flagged');
        const gap = this.gap(row);
        if (gap !== 'answer') this.field(row, gap).classList.add('is-invalid');
      }
      this.count();
      this.goTo(open[0]);
    },
    init() {
      this.count();
      const first = this.$root.querySelector('.jt-qc-item.is-flagged');
      if (first) setTimeout(() => this.goTo(first), 50);
    },
  }));

  // Pricing advice on a proforma (costing/views/pricing-guide.ejs): what similar past jobs cost and
  // the price for the target margin. Inside the proforma form it reads the form's live total.
  Alpine.data('pricingGuide', ({ type = '', fixedTotal = null, vatRate = 16 } = {}) => ({
    type: String(type), q: '', data: null, loading: false, failed: false, timer: null,
    money: (n) => Number(n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    init() { this.load(); },
    later() { clearTimeout(this.timer); this.timer = setTimeout(() => this.load(), 400); },
    async load() {
      this.loading = true; this.failed = false;
      try {
        this.data = await getJson(`/api/pricing-guide?${new URLSearchParams({ type: this.type, q: this.q })}`);
      } catch { this.failed = true; } finally { this.loading = false; }
    },
    // This proforma's price, with VAT: fixed on the proforma page, the form's running total while editing.
    get price() { return fixedTotal ?? (typeof this.total === 'number' ? this.total : 0); },
    get expectedMargin() {
      if (!this.data?.count || !this.price) return null;
      const exVat = this.price / (1 + vatRate / 100);
      return Math.round(((exVat - this.data.avgCost) / exVat) * 1000) / 10;
    },
  }));

  // Item page (items/views/show.ejs): what a plate of any size comes to. The server does the sums.
  Alpine.data('sheetCalc', ({ url }) => ({
    length: '', width: '', unit: 'ft', pieces: '1', result: null, timer: null,
    fixed: (n) => n.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    work() {
      clearTimeout(this.timer);
      this.timer = setTimeout(async () => {
        const params = new URLSearchParams({ length: this.length, width: this.width, unit: this.unit, pieces: this.pieces });
        this.result = await getJson(`${url}?${params}`).catch(() => null);
      }, 200);
    },
  }));

  // Purchase order form (purchasing/views/form.ejs): find an item by typing its name; plates ask for a size.
  // The sums here are only for showing; the server works out what is saved.
  // Adjust stock: each line takes stock off or adds it. Plates being taken off pick a size that is on the racks here.
  Alpine.data('adjustmentForm', ({ rows = [], items = [], here = [] } = {}) => {
    let next = 0;
    const num = (v) => Number(String(v ?? '').replace(/[,\s]/g, '')) || 0;
    const row = (r = {}) => ({ key: next++, dir: 'off', item_id: '', item_name: '', quantity: '', length: '', width: '', size_unit: 'ft', cost: '', ...r });
    return {
      rows: rows.map(row), items, here,
      itemOf(r) { return this.items.find((i) => String(i.id) === String(r.item_id)) ?? null; },
      isArea(r) { return this.itemOf(r)?.priced_by === 'area'; },
      unitOf(r) { return this.itemOf(r)?.unit ?? ''; },
      picker(el, r) {
        mountPicker(el, {
          options: () => this.items.map((i) => ({ value: String(i.id), label: i.name })),
          value: r.item_id,
          onChange: (v) => { r.item_id = v; r.item_name = this.itemOf(r)?.name ?? ''; },
        });
      },
      sizeOf(r) { return this.isArea(r) && num(r.length) && num(r.width) ? `${num(r.length)}x${num(r.width)}${r.size_unit}` : ''; },
      sizesHere(r) { return this.here.filter((b) => String(b.item_id) === String(r.item_id) && b.size_key); },
      haveHere(r, key) { return this.here.find((b) => String(b.item_id) === String(r.item_id) && b.size_key === key)?.quantity ?? 0; },
      useSize(r, b) { Object.assign(r, { length: String(b.length), width: String(b.width), size_unit: b.size_unit }); },
      needsCost(r) { return r.dir === 'on' && Boolean(this.itemOf(r)) && this.itemOf(r).avg_cost === null; },
      stockQty(r) {
        if (!this.isArea(r)) return num(r.quantity);
        return num(r.length) * num(r.width) / (r.size_unit === 'mm' ? 304.8 * 304.8 : 1) * num(r.quantity);
      },
      value(r) {
        const item = this.itemOf(r);
        const cost = item?.avg_cost ?? num(r.cost);
        if (!item || !cost) return 0;
        return Math.round(this.stockQty(r) * cost * (r.dir === 'off' ? -1 : 1) * 100) / 100;
      },
      get total() { return this.rows.reduce((sum, r) => sum + this.value(r), 0); },
      money: (n) => (n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      qty: (n) => Number(n).toLocaleString('en-KE', { maximumFractionDigits: 3 }),
      addRow() { this.rows.push(row()); },
      removeRow(i) {
        this.rows.splice(i, 1);
        if (!this.rows.length) this.rows.push(row());
      },
    };
  });

  // Stock count: "Found something not on the sheet?" (an item, with its size for a plate).
  // A trip of one of our vehicles (trips/views/form.ejs): a row per place it went to.
  Alpine.data('tripForm', ({ rows = [], site = '' } = {}) => {
    let next = 0;
    const row = (r = {}) => ({ key: next++, place: '', reason: 'supplies', note: '', ...r, site_id: r.site_id || site });
    return {
      rows: (rows.length ? rows : [{}]).map(row),
      addRow() { this.rows.push(row({ site_id: this.rows.at(-1)?.site_id || site })); this.$nextTick(() => document.getElementById(`stop-place-${this.rows.at(-1).key}`)?.focus()); },
      removeRow(i) { this.rows.splice(i, 1); },
    };
  });

  Alpine.data('countAddLine', ({ items = [] } = {}) => ({
    items, item_id: '',
    get item() { return this.items.find((i) => String(i.id) === String(this.item_id)) ?? null; },
    get isArea() { return this.item?.priced_by === 'area'; },
    get countedLabel() { return this.isArea ? 'Counted (pieces)' : `Counted${this.item ? ` (${this.item.unit})` : ''}`; },
    picker(el) {
      mountPicker(el, { options: () => this.items.map((i) => ({ value: String(i.id), label: i.name })), onChange: (v) => { this.item_id = v; } });
    },
  }));

  // Gate → Goods at the gate: a supplier's truck is logged against its open order (what is still to come shows, no prices), or as no order.
  Alpine.data('gateDelivery', ({ orders = [], value = '' } = {}) => ({
    orders, order_id: value,
    get order() { return this.orders.find((o) => String(o.id) === String(this.order_id)) ?? null; },
    get noOrder() { return this.order_id === 'none'; },
    picker(el) {
      mountPicker(el, {
        value: this.order_id, placeholder: 'Type the order number or supplier',
        options: () => [
          ...this.orders.map((o) => ({ value: String(o.id), label: `${o.number} · ${o.supplier_name}`, sub: `${o.lines.length} item${o.lines.length === 1 ? '' : 's'} still to come` })),
          { value: 'none', label: 'No order', sub: 'Not on the list: type who it is from' },
        ],
        onChange: (v) => { this.order_id = v; },
      });
    },
  }));

  // System → Backups: download and delete ask for the password again in one small window.
  Alpine.data('backupActions', () => ({
    action: { url: '', which: '', title: '', button: '', danger: false },
    modal: null,
    ask(action) {
      this.action = { danger: false, ...action };
      this.$refs.password.value = '';
      this.modal ??= window.bootstrap.Modal.getOrCreateInstance(this.$refs.modal);
      this.modal.show();
      this.$refs.modal.addEventListener('shown.bs.modal', () => this.$refs.password.focus(), { once: true });
    },
    // A download leaves this page open: close the window and forget the password once the form has gone.
    done() { setTimeout(() => { this.$refs.password.value = ''; this.modal?.hide(); }, 50); },
  }));

  Alpine.data('purchaseOrderForm', ({ rows = [], items = [], orderDate = '', forJob = '', tplNote = '', tplNoun = 'request' } = {}) => {
    let next = 0;
    const num = (v) => Number(String(v ?? '').replace(/[,\s]/g, '')) || 0;
    const row = (r = {}) => ({ key: next++, item_id: '', item_name: '', quantity: '', length: '', width: '', size_unit: 'ft', for: '', price: '', ...r });
    const blankLine = (r) => !r.item_id && !r.item_name && !String(r.quantity ?? '').trim();
    return {
      rows: rows.map(row), items, orderDate,
      // Templates on a purchase request: each adds its lines × how many builds; several per request.
      tplId: '', tplTimes: 1, tplError: '', tplNote, busy: false,
      templates() { return [...new Set(this.rows.map((r) => r.tpl).filter(Boolean))]; },
      async addTemplate() {
        this.tplError = '';
        const times = Number(this.tplTimes);
        if (!this.tplId) return;
        if (!Number.isInteger(times) || times < 1 || times > 50) { this.tplError = 'How many? A whole number from 1 to 50.'; return; }
        if (this.rows.some((r) => String(r.tplId) === String(this.tplId))) {
          this.tplError = `That template is already on the ${tplNoun}. Remove it first to change how many.`;
          return;
        }
        this.busy = true;
        try {
          const res = await fetch(`/api/material-lists/${encodeURIComponent(this.tplId)}?times=${times}`, { headers: { accept: 'application/json' } });
          const t = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(t.error ?? 'Couldn’t load that template. Try again.');
          this.rows = this.rows.filter((r) => !blankLine(r));
          t.rows.forEach((r) => this.rows.push(row({ ...r, for: forJob || t.label, tpl: t.label, tplId: t.id })));
          if (!this.rows.length) this.rows.push(row());
          this.tplNote = t.skipped ? `${t.skipped} item${t.skipped === 1 ? ' is' : 's are'} no longer in use and left out of ${t.name}.` : '';
          this.tplId = '';
          this.tplTimes = 1;
          this.syncNotes();
        } catch (err) {
          this.tplError = err.message;
        } finally {
          this.busy = false;
        }
      },
      // A template chosen but never added: its items would not reach the request, so Save waits until it is added or cleared.
      unaddedTemplate(e) {
        if (!this.tplId) return;
        e.preventDefault();
        this.tplError = `You chose a template but didn’t add it. Tap Add to the ${tplNoun}, or choose “Choose a template” to leave it out.`;
        document.getElementById('tpl-pick')?.focus();
      },
      removeTemplate(label) {
        this.rows = this.rows.filter((r) => r.tpl !== label);
        if (!this.rows.length) this.rows.push(row());
        this.tplNote = '';
        this.syncNotes();
      },
      // A request's notes say which templates it was made from, unless someone has written their own.
      syncNotes() {
        if (tplNoun === 'order') return; // An order's notes are printed for the supplier.
        const el = this.$root?.querySelector('[name=notes]') ?? document.querySelector('form [name=notes]');
        if (!el || (el.value.trim() && !/^From templates?:/.test(el.value))) return;
        const t = this.templates();
        el.value = t.length ? `From template${t.length > 1 ? 's' : ''}: ${t.join(', ')}` : '';
      },
      itemOf(r) { return this.items.find((i) => String(i.id) === String(r.item_id)) ?? null; },
      isArea(r) { return this.itemOf(r)?.priced_by === 'area'; },
      unitOf(r) { return this.itemOf(r)?.unit ?? ''; },
      lastPrice(r) { return this.itemOf(r)?.current_price ?? null; },
      // The item box: pick from the list; data-can-add on the select offers "Add new item".
      picker(el, r) {
        mountPicker(el, {
          options: () => this.items.map((i) => ({ value: String(i.id), label: i.name })),
          value: r.item_id,
          onChange: (v) => { r.item_id = v; r.item_name = this.itemOf(r)?.name ?? ''; },
          create: 'canAdd' in el.dataset ? (name, done) => this.addItem(r, name, done) : null,
        });
      },
      area(r) {
        const each = num(r.length) * num(r.width) / (r.size_unit === 'mm' ? 304.8 * 304.8 : 1);
        return each * num(r.quantity);
      },
      amount(r) {
        if (!r.item_id) return 0;
        const billed = this.isArea(r) ? this.area(r) : num(r.quantity);
        return Math.round(billed * num(r.price) * 100) / 100;
      },
      get total() { return this.rows.reduce((sum, r) => sum + this.amount(r), 0); },
      money: (n) => (n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      useLast(r) { r.price = String(this.lastPrice(r)); },
      addRow() { this.rows.push(row()); },
      removeRow(i) {
        this.rows.splice(i, 1);
        if (!this.rows.length) this.rows.push(row());
      },
      addItem(r, name, picked) {
        window.dispatchEvent(new CustomEvent('jt:quick-add-item', { detail: { name, done: (item) => {
          if (!item) return picked?.(); // closed without saving
          this.items.push(item);
          r.item_name = item.name;
          r.item_id = String(item.id);
          picked?.({ value: item.id, label: item.name });
        } } }));
      },
    };
  });

  // Approving a purchase request (purchasing/views/request-approve.ejs): one supplier for every item, changed
  // only where an item has its own, then a review of what goes to whom before it is sent.
  Alpine.data('approveRequest', ({ rows = [], main = null, open = [] } = {}) => {
    const NO_SUPPLIER = 'Choose the supplier';
    const chosen = (el) => (el.value ? { value: el.value, label: el.tomselect?.options[el.value]?.label ?? el.selectedOptions[0]?.textContent ?? '' } : null);
    return {
      rows: rows.map((r) => ({ ...r, changing: false, quantity: groupDigits(r.quantity, true), price: groupDigits(r.price, true) })),
      main, open, separate: {}, reviewing: false, mainError: '',
      num: (v) => Number(String(v ?? '').replace(/[,\s]/g, '')) || 0,
      money: (n) => (n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      about: (r) => [r.size, r.for && `For ${r.for}`].filter(Boolean).join(' · '),
      supplierOf(r) { return r.own ?? this.main; },
      setMain(el) {
        this.main = chosen(el);
        this.mainError = '';
        this.rows.forEach((r) => { if (r.problem === NO_SUPPLIER) r.problem = ''; });
      },
      // The box for one item's own supplier, made when "Change" is tapped.
      picker(el) { initSearchableSelects(el); el.querySelector('select')?.tomselect?.focus(); },
      setOwn(r, el) {
        const s = chosen(el);
        if (s) this.choose(r, s);
      },
      choose(r, s) {
        r.own = s.value === this.main?.value ? null : { value: s.value, label: s.label };
        r.changing = false;
        if (r.problem === NO_SUPPLIER) r.problem = '';
      },
      toggle(r) { r.left = !r.left; this.mainError = ''; },
      lastText(r) { return r.last ? `Last bought from ${r.last.label}${r.last.price === null ? '' : ` at KES ${this.money(r.last.price)}`}` : ''; },
      canUseLast(r) { return Boolean(r.last) && (this.supplierOf(r)?.value !== r.last.value || (r.last.price !== null && !r.price)); },
      useLast(r) {
        this.choose(r, r.last);
        if (r.last.price !== null && !r.price) r.price = groupDigits(r.last.price, true);
      },
      amount(r) { return Math.round(this.num(r.quantity) * r.each * this.num(r.price) * 100) / 100; },
      total(list) { return list.reduce((sum, r) => sum + (r.left ? 0 : this.amount(r)), 0); },
      /** One per supplier: its items, its approved order not sent yet (open), and that order if they are added to it (join). */
      get groups() {
        const out = new Map();
        for (const r of this.rows) {
          const s = r.left ? null : this.supplierOf(r);
          if (!s) continue;
          if (!out.has(s.value)) {
            const order = this.open.filter((o) => o.supplier === s.value).at(-1) ?? null;
            out.set(s.value, { id: s.value, label: s.label, rows: [], open: order, join: this.separate[s.value] ? null : order });
          }
          out.get(s.value).rows.push(r);
        }
        return [...out.values()];
      },
      get approveLabel() {
        const all = this.groups;
        const made = all.filter((g) => !g.join).length;
        if (!made) return all.length === 1 ? `Approve and add to ${all[0].join.number}` : `Approve and add to ${all.length} orders`;
        if (made < all.length) return `Approve for ${all.length} suppliers`;
        return `Approve and make ${made === 1 ? 'the order' : `${made} orders`}`;
      },
      /** The first tap opens the review, if every item has a supplier and a quantity; the second sends it. */
      review(e) {
        if (this.reviewing) return;
        e.preventDefault();
        const kept = this.rows.filter((r) => !r.left);
        for (const r of kept) {
          if (!this.num(r.quantity)) r.problem = 'Check the quantity';
          else if (r.area && !Number.isInteger(this.num(r.quantity))) r.problem = 'Plates are ordered in whole pieces';
          else if (!this.supplierOf(r)) r.problem = NO_SUPPLIER;
          else if (!/switched off/.test(r.problem)) r.problem = '';
        }
        if (!kept.length) this.mainError = 'Every item is left out. Decline the request instead, and say why.';
        else this.mainError = !this.main && kept.some((r) => r.problem === NO_SUPPLIER) ? 'Choose who to buy from' : '';
        if (this.mainError || kept.some((r) => r.problem)) {
          const form = this.$root;
          this.$nextTick(() => [...form.querySelectorAll('.jt-error-text')].find((el) => el.offsetParent)?.scrollIntoView({ block: 'center' }));
          return;
        }
        this.reviewing = true;
        window.scrollTo({ top: 0 });
      },
    };
  });

  // Quick add windows on the purchase order: post the fields, show any errors, hand back what was made.
  const quickAdd = ({ url, fields, focus }) => () => ({
    ...fields(), errors: {}, busy: false, done: null, modal: null,
    open({ name, done }) {
      Object.assign(this, fields(), { name, errors: {}, done });
      this.modal ??= window.bootstrap.Modal.getOrCreateInstance(this.$el);
      this.modal.show();
      setTimeout(() => this.$el.querySelector(focus)?.focus(), 300);
    },
    async save() {
      this.busy = true;
      try {
        const body = Object.fromEntries(Object.keys(fields()).map((k) => [k, this[k]]));
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrfToken() },
          body: JSON.stringify(body),
        });
        const json = await res.json();
        if (!res.ok) { this.errors = json.errors ?? { name: 'Could not save. Try again.' }; return; }
        const done = this.done;
        this.done = null;
        this.modal.hide();
        done?.(json);
      } catch {
        this.errors = { name: 'No connection. Check the network and try again.' };
      } finally {
        this.busy = false;
      }
    },
    cancelled() {
      // Closed without saving: the dropdown that asked (Tom Select) waits to be told.
      const done = this.done;
      this.done = null;
      done?.();
    },
  });
  Alpine.data('quickAddSupplier', quickAdd({ url: '/api/suppliers', focus: '#qas-phone', fields: () => ({ name: '', phone: '' }) }));
  Alpine.data('quickAddItem', quickAdd({ url: '/api/items', focus: '#qai-category', fields: () => ({ name: '', category: '', priced_by: 'unit', unit: 'Pc', thickness_mm: '' }) }));

  // Receiving goods (stock/views/receive.ejs): running totals, and transport shared by value.
  // The sums here are only for showing; the server works out what is saved.
  // More than is left on a line: the extra is shown apart, and waits for a manager unless one approves it here.
  Alpine.data('receiveForm', ({ rows = [], transport = '', approve = false } = {}) => {
    const num = (v) => Number(String(v ?? '').replace(/[,\s]/g, '')) || 0;
    return {
      rows, transport, approve,
      extra(r) { return Math.max(0, Math.round((num(r.quantity) - r.left) * 1000) / 1000); },
      get anyExtra() { return this.rows.some((r) => this.extra(r) > 0); },
      extraCost(r) { return Math.round(this.extra(r) * (r.area ?? 1) * num(r.price) * 100) / 100; },
      get extraTotal() { return this.rows.reduce((sum, r) => sum + this.extraCost(r), 0); },
      stockQty(r) { return (this.approve ? num(r.quantity) : num(r.quantity) - this.extra(r)) * (r.area ?? 1); },
      goods(r) { return Math.round(this.stockQty(r) * num(r.price) * 100) / 100; },
      get goodsTotal() { return this.rows.reduce((sum, r) => sum + this.goods(r), 0); },
      get transportNum() { return num(this.transport); },
      share(r) { return this.goodsTotal ? Math.round((this.transportNum * this.goods(r) / this.goodsTotal) * 100) / 100 : 0; },
      money: (n) => (n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      clearAll() { this.rows.forEach((r) => { r.quantity = ''; }); },
    };
  });

  // Issuing materials (issues/views/form.ejs): find what is in stock here by typing.
  // The sums here are only for showing; the server works out what is saved.
  // A file upload form (attendance/views/import.ejs): sent with fetch so the CSRF token can go in a header
  // (the server reads the body as a file, after the token is checked). The answer says where to go next.
  Alpine.data('uploadForm', () => ({
    busy: false, error: '',
    async send(form) {
      this.busy = true;
      this.error = '';
      try {
        const token = document.querySelector('meta[name="csrf-token"]')?.content ?? '';
        const res = await fetch(form.action, { method: 'POST', body: new FormData(form), headers: { 'x-csrf-token': token, Accept: 'application/json' } });
        const json = await res.json();
        window.location.href = json.go;
      } catch {
        this.busy = false;
        this.error = 'The file couldn’t be sent. Check the connection and try again.';
      }
    },
  }));

  // A payslip to WhatsApp (payroll/views/show.ejs). On a phone: the share sheet, with the PDF attached.
  // Elsewhere a page can't attach a file to WhatsApp: it saves the PDF and opens the person's chat.
  Alpine.data('shareSlip', ({ url, name, phone = '' }) => ({
    note: '',
    async send() {
      try {
        const blob = await (await fetch(url)).blob();
        const file = new File([blob], name, { type: 'application/pdf' });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file], title: name });
          return;
        }
      } catch (err) {
        if (err.name === 'AbortError') return; // they closed the share sheet
      }
      window.location.href = url;
      const digits = phone.replace(/\D/g, '');
      if (digits) window.open(`https://wa.me/${digits}`, '_blank', 'noopener');
      this.note = 'PDF saved: attach it in WhatsApp';
    },
  }));

  Alpine.data('issueForm', ({ rows = [], stock = [] } = {}) => {
    let next = 0;
    const num = (v) => Number(String(v ?? '').replace(/[,\s]/g, '')) || 0;
    const row = (r = {}) => ({ key: next++, balance_id: '', label: '', quantity: '', ...r });
    return {
      rows: rows.map(row), stock,
      stockOf(r) { return this.stock.find((s) => String(s.id) === String(r.balance_id)) ?? null; },
      // What is in stock here, by any words of the name in any order ("4 plate" finds "Plate 4 mm, 8 × 4 ft").
      picker(el, r) {
        mountPicker(el, {
          options: () => this.stock.map((s) => ({ value: String(s.id), label: s.label, sub: `${s.available} ${s.unit}` })),
          value: r.balance_id,
          onChange: (v) => { r.balance_id = v; r.label = this.stockOf(r)?.label ?? ''; },
          placeholder: 'Type to search, e.g. plate 4',
        });
      },
      tooMany(r) { const s = this.stockOf(r); return Boolean(s) && num(r.quantity) > s.available; },
      cost(r) {
        const s = this.stockOf(r);
        return s ? Math.round(num(r.quantity) * (s.area ?? 1) * s.avg_cost * 100) / 100 : 0;
      },
      get total() { return this.rows.reduce((sum, r) => sum + this.cost(r), 0); },
      money: (n) => (n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      addRow() { this.rows.push(row()); },
      removeRow(i) {
        this.rows.splice(i, 1);
        if (!this.rows.length) this.rows.push(row());
      },
    };
  });

  // A masked personal detail (partials/masked.ejs): Show asks the server for it (which records
  // the look in the history), and it hides itself again after 20 seconds.
  Alpine.data('hiddenDetail', (url) => ({
    shown: null, timer: null,
    async toggle() {
      if (this.shown) return this.hide();
      const res = await fetch(url, { method: 'POST', headers: { Accept: 'application/json', 'x-csrf-token': csrfToken() } }).catch(() => null);
      if (!res?.ok) return;
      this.shown = (await res.json()).value;
      this.timer = setTimeout(() => this.hide(), 20_000);
    },
    hide() { clearTimeout(this.timer); this.shown = null; },
  }));

  // Visitor sign-in (visitors/views/form.ejs): a known phone number fills in the rest.
  Alpine.data('visitorForm', ({ purpose = '' } = {}) => ({
    purpose, returning: '',
    async lookup(phone) {
      if (phone.replace(/\D/g, '').length < 9) return;
      const last = await getJson(`/api/visitors/last?phone=${encodeURIComponent(phone)}`).catch(() => null);
      if (!last) { this.returning = ''; return; }
      // Fill only empty boxes: never overwrite what the guard already typed.
      for (const key of ['name', 'company', 'vehicle_reg']) {
        const el = this.$refs[key];
        if (el && !el.value && last[key]) el.value = last[key];
      }
      // The ID number itself never comes back (privacy): left blank, the one on file is kept.
      const id = this.$refs.id_no;
      if (id) id.placeholder = last.id_end ? `On file: ****${last.id_end}. Leave blank to keep it` : '';
      // Who they saw last time, if still on the staff list and the guard hasn't changed it from "Reception".
      const host = this.$refs.host?.tomselect;
      if (host && last.host && host.getValue() === 'Reception' && host.options[last.host]) host.setValue(last.host, true);
      if (!this.purpose && last.purpose) this.purpose = last.purpose;
      const when = new Date(last.arrived_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
      this.returning = `Welcome back: ${last.name} last visited on ${when}. Check the details are still right.`;
    },
    tidyReg(el) { el.value = formatReg(el.value); },
  }));

  // Check-in photos (checkins/views/photos.ejs): each photo is shrunk, then uploaded on its own,
  // one at a time, so a dropped connection loses one photo and it can be tried again.
  Alpine.data('checkinPhotos', ({ url, max, photos = [], noun = 'A check-in' }) => ({
    url, max, photos, noun, queue: [], message: '', busy: false,
    get room() { return this.max - this.photos.length - this.queue.length; },
    add(files) {
      this.message = '';
      const chosen = [...files];
      const fits = chosen.slice(0, Math.max(this.room, 0));
      if (fits.length < chosen.length) this.message = `${this.noun} can have up to ${this.max} photos, so ${chosen.length - fits.length} weren’t added.`;
      for (const file of fits) this.queue.push({ key: `${Date.now()}-${Math.random()}`, file, preview: URL.createObjectURL(file), error: '' });
      this.pump();
    },
    async pump() {
      if (this.busy) return;
      this.busy = true;
      try {
        for (let u; (u = this.queue.find((x) => !x.error));) await this.send(u);
      } finally {
        this.busy = false;
      }
    },
    async send(u) {
      try {
        const body = new FormData();
        body.append('photo', await shrinkPhoto(u.file), 'photo.jpg');
        const res = await fetch(this.url, { method: 'POST', body, headers: { Accept: 'application/json', 'x-csrf-token': csrfToken() } });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error ?? 'Not saved. Reload the page and try again.');
        this.photos.push(json);
        this.drop(u);
      } catch (err) {
        u.error = err instanceof TypeError ? 'No connection.' : err.message; // fetch throws TypeError when offline
      }
    },
    retry(u) {
      u.error = '';
      this.pump();
    },
    drop(u) {
      URL.revokeObjectURL(u.preview);
      this.queue = this.queue.filter((x) => x !== u);
    },
    async remove(p) {
      if (!confirm('Delete this photo?')) return;
      this.message = '';
      const res = await fetch(`${this.url}/${p.id}/delete`, { method: 'POST', headers: { Accept: 'application/json', 'x-csrf-token': csrfToken() } }).catch(() => null);
      const json = await res?.json().catch(() => ({}));
      if (res?.ok) this.photos = this.photos.filter((x) => x.id !== p.id);
      else this.message = json?.error ?? 'The photo wasn’t deleted. Check the connection and try again.';
    },
  }));

  // Quick add customer window: opened from a searchable customer dropdown.
  Alpine.data('quickAddCustomer', () => ({
    name: '', phone: '', category: 'individual', errors: {}, busy: false, matches: [], done: null, modal: null,
    open({ name, done, category }) {
      Object.assign(this, { name, phone: '', category: category ?? 'individual', errors: {}, matches: [], done });
      this.modal ??= window.bootstrap.Modal.getOrCreateInstance(this.$el);
      this.modal.show();
      setTimeout(() => this.$refs.phone?.focus(), 300);
    },
    async checkPhone() {
      if (this.phone.replace(/\D/g, '').length < 9) { this.matches = []; return; }
      this.matches = (await getJson(`/api/customers/check-phone?phone=${encodeURIComponent(this.phone)}`).catch(() => ({ matches: [] }))).matches;
    },
    use(match) { this.finish({ value: match.id, label: `${match.name} (${match.number})` }); },
    async save() {
      this.busy = true;
      try {
        const res = await fetch('/api/customers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrfToken() },
          body: JSON.stringify({ name: this.name, phone: this.phone, category: this.category }),
        });
        const body = await res.json();
        if (!res.ok) { this.errors = body.errors ?? { name: 'Could not save. Try again.' }; return; }
        this.finish(body);
      } catch {
        this.errors = { name: 'No connection. Check the network and try again.' };
      } finally {
        this.busy = false;
      }
    },
    finish(option) {
      const done = this.done;
      this.done = null;
      this.modal.hide();
      done?.(option);
    },
    cancelled() { this.done?.(); this.done = null; }, // closing the window without saving
  }));

  // Recording a payment (invoices/views/payments.ejs): more than is still owed asks first,
  // showing how much becomes the customer's credit, and needs a reason. due = { owed, against } or null.
  Alpine.data('paymentExcess', (due) => ({
    due, confirming: false, excess: 0,
    money: (n) => Number(n ?? 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    check(event) {
      if (!this.due) return;
      const amount = Number(String(this.$refs.amount.value).replace(/,/g, ''));
      this.excess = Math.round((amount - this.due.owed) * 100) / 100;
      if (!(this.excess > 0)) { this.confirming = false; return; }
      if (!this.confirming || !this.$refs.reason.value.trim()) {
        event.preventDefault();
        this.confirming = true;
        this.$nextTick(() => this.$refs.reason.focus());
      }
    },
  }));
});

// Copy buttons: <button data-copy="text to copy">
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(btn.dataset.copy);
    const original = btn.innerHTML;
    btn.innerHTML = '<i class="bi bi-check2"></i>Copied';
    setTimeout(() => { btn.innerHTML = original; }, 1500);
  } catch {
    /* clipboard blocked: the text is still on screen to copy by hand */
  }
});

// ---------- Installable app (manifest.webmanifest + /sw.js) ----------
// Registers the service worker, then offers "Install the app" (menu, and a banner until it is
// installed or closed) when the browser allows it. iPhones have no install prompt: the banner says
// how to add it from Safari's Share menu instead.
(() => {
  const swUrl = document.currentScript?.dataset.sw;
  if ('serviceWorker' in navigator && swUrl) {
    window.addEventListener('load', () => navigator.serviceWorker.register(swUrl, { scope: '/' }).catch(() => { /* the app works without it */ }));
  }
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (standalone) return; // already installed and opened from the home screen

  const KEY = 'jt-install-dismissed';
  const dismissed = () => { try { return Number(localStorage.getItem(KEY) ?? 0) > Date.now() - 14 * 864e5; } catch { return false; } };
  const banner = document.querySelector('[data-install-banner]');
  const menuItem = document.querySelector('[data-install-app]');
  let prompt = null;

  const show = (text) => {
    if (menuItem && prompt) menuItem.hidden = false;
    if (!banner || dismissed()) return;
    if (text) banner.querySelector('[data-install-text]').textContent = text;
    banner.querySelector('[data-install-app-button]').hidden = !prompt;
    banner.hidden = false;
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // offered by our own button instead of the browser's mini bar
    prompt = e;
    show();
  });
  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-install-dismiss]')) {
      try { localStorage.setItem(KEY, String(Date.now())); } catch { /* ignore */ }
      banner.hidden = true;
      return;
    }
    if (!e.target.closest('[data-install-app-button]') || !prompt) return;
    prompt.prompt();
    const { outcome } = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
    if (outcome === 'accepted') { banner && (banner.hidden = true); menuItem && (menuItem.hidden = true); }
    prompt = null;
  });
  window.addEventListener('appinstalled', () => { if (banner) banner.hidden = true; if (menuItem) menuItem.hidden = true; });

  // iPhone / iPad Safari: no prompt to show, so say how.
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) show('In Safari, tap the Share button, then “Add to Home Screen”.');
})();

// Reports: printing opens every section that was closed (the summary's detail).
window.addEventListener('beforeprint', () => {
  document.querySelectorAll('details.jt-report-section:not([open])').forEach((d) => { d.open = true; d.dataset.printOpened = '1'; });
});
window.addEventListener('afterprint', () => {
  document.querySelectorAll('details.jt-report-section[data-print-opened]').forEach((d) => { d.open = false; delete d.dataset.printOpened; });
});
