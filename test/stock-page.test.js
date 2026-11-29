// Stock on one page (reworks 2026-11-29): Items and Inventory merged into one menu item with tabs; the
// Settings page says where the target margin is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let store, buyer, admin;
const menuLinks = (html) => [...html.matchAll(/class="jt-nav-link[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
const activeLink = (html) => [...html.matchAll(/class="jt-nav-link active" href="([^"]+)"/g)].map((m) => m[1]);
const tabs = (html) => [...html.matchAll(/<nav class="nav nav-tabs jt-tabs jt-tabs-hinted jt-tabs-many[\s\S]*?<\/nav>/g)]
  .map((m) => [...m[0].matchAll(/<a class="nav-link[^"]*" href="[^"]+"[^>]*><span>([^<]+)/g)].map((x) => x[1].trim()));

before(async () => {
  store = await loginAs(app, await makeUser(91, ['storekeeper']));
  buyer = await loginAs(app, await makeUser(92, ['manager']));
  admin = await loginAs(app, await makeUser(93, ['admin']));
});
after(cleanup);

test('one Stock item in the menu, in place of Items and Inventory', async () => {
  const links = menuLinks((await store.get('/').expect(200)).text);
  assert.ok(links.includes('/inventory'));
  assert.ok(!links.includes('/items'), 'Items is a tab of Stock');
  assert.match((await store.get('/').expect(200)).text, /<span>Stock<\/span>/);
});

test('Stock’s tabs say what each is for, and Stock stays lit on all of them', async () => {
  const page = (await admin.get('/inventory').expect(200)).text;
  assert.deepEqual(tabs(page), [['In stock', 'Items', 'Offcuts', 'Bending', 'Transfers', 'Counts', 'Adjustments']]);
  assert.match(page, /What is on the racks[\s\S]*The catalogue/);
  assert.match(page, /<h1>Stock<\/h1>/);
  assert.doesNotMatch(page, /class="btn btn-outline-secondary" href="\/inventory\/offcuts"/, 'no longer a header button');
  for (const url of ['/items', '/inventory/offcuts', '/inventory/bending', '/inventory/transfers', '/inventory/counts', '/inventory/adjustments', '/items/categories']) {
    const html = (await admin.get(url).expect(200)).text;
    assert.deepEqual(activeLink(html), ['/inventory'], url);
  }
  assert.match((await admin.get('/items').expect(200)).text, /Items: the catalogue/);
});

test('each person sees the tabs their work needs', async () => {
  const page = (await buyer.get('/items').expect(200)).text; // a manager buys and approves; counts stay with stores
  const seen = tabs(page)[0];
  assert.ok(seen.includes('In stock') && seen.includes('Items'));
  const storeTabs = tabs((await store.get('/inventory').expect(200)).text)[0];
  assert.ok(storeTabs.includes('Counts') && storeTabs.includes('Adjustments'));
});

test('Settings says where the target margin is used', async () => {
  const page = (await admin.get('/admin/settings').expect(200)).text;
  assert.match(page, /Where it is used:/);
  assert.match(page, /Pricing guide/);
});
