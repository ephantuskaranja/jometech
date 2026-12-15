import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let manager;
before(async () => { manager = await loginAs(app, await makeUser(91, ['manager'])); });
after(async () => { await cleanup(); await db.destroy(); });

const script = readFileSync(new URL('../public/js/submit-lock.js', import.meta.url), 'utf8');

/** The script on a pretend page: send(form) is one tap; says whether the form went. */
function page() {
  const first = [], last = [], other = {}, timers = [];
  const window = { addEventListener: (type, fn, capture) => { if (type === 'submit') (capture ? first : last).push(fn); else other[type] = fn; } };
  const document = { createElement: () => ({ setAttribute() {}, remove() {} }) };
  vm.runInNewContext(script, { window, document, setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {} });
  const send = (form, { stopped = false } = {}) => {
    let halted = false;
    const e = { target: form, submitter: form.elements[0], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { halted = true; } };
    first.forEach((fn) => fn(e));
    if (stopped) e.preventDefault();
    if (!halted) last.forEach((fn) => fn(e));
    return !e.defaultPrevented;
  };
  const tick = (ms) => timers.splice(0).forEach((t) => (t.ms <= ms ? t.fn() : timers.push(t)));
  return { send, tick, back: () => other.pageshow({ persisted: true }) };
}
const form = (attrs = { method: 'post' }) => ({
  target: '', getAttribute: (k) => attrs[k] ?? null, hasAttribute: (k) => k in attrs,
  elements: [{ type: 'submit', tagName: 'BUTTON', disabled: false, querySelector: () => null, prepend() {}, classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {} }],
});

test('a form that saves goes once; its button is locked only after the browser has read the form', () => {
  const p = page(); const f = form();
  assert.equal(p.send(f), true);
  assert.equal(f.elements[0].disabled, false, 'the button’s own value is still sent');
  p.tick(0);
  assert.equal(f.elements[0].disabled, true);
  assert.equal(p.send(f), false);
  p.back();
  assert.equal(f.elements[0].disabled, false);
  assert.equal(p.send(f), true, 'the Back button unlocks it');
});

test('filters, and a form the page stopped, are not locked; a download unlocks by itself', () => {
  const p = page();
  const filter = form({ method: 'get' });
  assert.equal(p.send(filter), true);
  assert.equal(p.send(filter), true);
  const asked = form();
  assert.equal(p.send(asked, { stopped: true }), false); // "Are you sure?" → Cancel
  assert.equal(p.send(asked), true);
  const download = form({ method: 'post', 'data-stays': '' });
  assert.equal(p.send(download), true);
  assert.equal(p.send(download), false);
  p.tick(3000);
  assert.equal(p.send(download), true);
});

test('the lock is on every page, before and after login', async () => {
  assert.match((await request(app).get('/login').expect(200)).text, /\/js\/submit-lock\.js/);
  assert.match((await manager.get('/visitors').expect(200)).text, /\/js\/submit-lock\.js/);
});

test('a page never sends a saving form with form.submit(), which would go round the lock', () => {
  const src = new URL('../src/modules/', import.meta.url);
  for (const file of readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.ejs'))) {
    const text = readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8');
    for (const [tag] of text.matchAll(/<form[^>]*method="post"[\s\S]*?<\/form>/g)) assert.doesNotMatch(tag, /form\.submit\(\)/, file);
  }
});
