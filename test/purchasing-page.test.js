// Purchasing on one page (client meeting 2026-11-29): one menu item, tabs Requests · Orders · Received · Suppliers,
// each saying what it is for. Each person sees the tabs their work needs; a guard keeps Goods received.
import { test, before, after } from 'node:test';
import { PURCHASE_REQUESTS } from '../src/core/access.js';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let store, supervisor, gate, admin;
const menuLinks = (html) => [...html.matchAll(/class="jt-nav-link[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
const activeLink = (html) => [...html.matchAll(/class="jt-nav-link active" href="([^"]+)"/g)].map((m) => m[1]);
const tabs = (html) => [...html.matchAll(/<nav class="nav nav-tabs jt-tabs jt-tabs-hinted[\s\S]*?<\/nav>/g)].map((m) => [...m[0].matchAll(/<span>([^<]+)<\/span>/g)].map((x) => x[1]));

before(async () => {
  store = await loginAs(app, await makeUser(61, ['storekeeper']));
  supervisor = await loginAs(app, await makeUser(62, ['supervisor']));
  gate = await loginAs(app, await makeUser(63, ['gate']));
  admin = await loginAs(app, await makeUser(64, ['admin']));
});
after(cleanup);

test('one Purchasing item in the menu, in place of Purchase requests, Purchase orders and Goods received', async () => {
  const links = menuLinks((await store.get('/').expect(200)).text);
  assert.ok(links.includes('/purchasing'));
  for (const old of ['/purchase-requests', '/purchase-orders', '/goods-received', '/goods-received/gate', '/suppliers']) assert.ok(!links.includes(old), old);
  assert.ok(!menuLinks((await admin.get('/').expect(200)).text).includes('/goods-received/gate'), 'admins reach the gate screen from Orders → At the gate and the dashboard');
});

test('Purchasing opens the first tab each person sees; the tabs say what they are for', async () => {
  assert.equal((await store.get('/purchasing').expect(302)).headers.location, PURCHASE_REQUESTS ? '/purchase-requests' : '/purchase-orders');
  const page = (await store.get('/purchase-orders').expect(200)).text;
  assert.deepEqual(tabs(page), [[...(PURCHASE_REQUESTS ? ['Requests'] : []), 'Orders', 'Received', 'Suppliers']]);
  assert.match(page, /Drafts and orders to suppliers[\s\S]*Taken into stock[\s\S]*Who we buy from/);
  assert.equal(/What the workshop needs/.test(page), PURCHASE_REQUESTS, 'Requests only while switched on');
  assert.match(page, /<h1>Purchasing<\/h1>/);
  assert.match(page, /href="\/purchase-orders\/new"/, 'the tab’s own button in the header');
  assert.deepEqual(activeLink(page), ['/purchasing']);
  for (const url of ['/purchase-requests', '/goods-received', '/suppliers']) {
    const html = (await admin.get(url).expect(200)).text;
    assert.deepEqual(activeLink(html), ['/purchasing'], url);
    assert.equal(tabs(html).length, 1, url);
  }
  // Received is goods received notes only; At the gate is a filter on Orders (reworks 2026-12-01).
  assert.doesNotMatch((await admin.get('/goods-received').expect(200)).text, /href="\/goods-received\/gate"/);
  const atGate = (await admin.get('/purchase-orders?show=gate').expect(200)).text;
  assert.match(atGate, /aria-current="page">At the gate/);
  // One "Received" only: the tab (goods received notes), not an Orders filter as well.
  assert.deepEqual([...atGate.matchAll(/href="\/purchase-orders\?show=(\w+)"/g)].map((m) => m[1]), ['open', 'sent', 'gate', 'all']);
  assert.match((await admin.get('/purchase-orders?show=received').expect(200)).text, /aria-current="page">Not sent yet/, 'an old link opens the default filter');
  assert.match(atGate, /href="\/goods-received\/gate">Open the gate screen/, 'an admin also works the gate');
  const gateScreen = (await admin.get('/goods-received/gate').expect(200)).text;
  assert.deepEqual(tabs(gateScreen), [], 'the gate screen has no Purchasing tabs');
  assert.match(gateScreen, /href="\/purchase-orders\?show=gate"/);
});

test('a supervisor drafts orders: Purchasing is just Orders (Requests too when switched on)', async () => {
  const first = PURCHASE_REQUESTS ? '/purchase-requests' : '/purchase-orders';
  assert.equal((await supervisor.get('/purchasing').expect(302)).headers.location, first);
  const page = (await supervisor.get(first).expect(200)).text;
  assert.deepEqual(tabs(page), PURCHASE_REQUESTS ? [['Requests', 'Orders']] : []);
});

test('the gate keeps Goods received (its At the gate tab), not Purchasing', async () => {
  const html = (await gate.get('/').expect(200)).text;
  assert.ok(menuLinks(html).includes('/goods-received/gate'));
  assert.ok(!menuLinks(html).includes('/purchasing'));
  await gate.get('/purchasing').expect(403);
  const page = (await gate.get('/goods-received/gate').expect(200)).text;
  assert.deepEqual(activeLink(page), ['/goods-received/gate']);
  assert.deepEqual(tabs(page), []);
});

test('Suppliers is a Purchasing tab, not a menu item; a supplier’s page lights Purchasing', async () => {
  const page = (await store.get('/suppliers').expect(200)).text;
  assert.match(page, /aria-current="page"><span>Suppliers<\/span>/);
  assert.deepEqual(activeLink(page), ['/purchasing']);
  assert.deepEqual(activeLink((await store.get('/suppliers/new').expect(200)).text), ['/purchasing']);
  await supervisor.get('/suppliers').expect(403);
});
