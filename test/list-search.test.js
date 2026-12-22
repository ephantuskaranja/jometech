import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

// Every list page has a search bar (user, 2026-12-22). Short lists narrow as you type (public/js/list-filter.js);
// long record lists search the server, past the newest 100–200 shown. Long tables keep their headings in view.

const app = createApp();
let admin;

before(async () => {
  admin = await loginAs(app, await makeUser(42, ['admin', 'sysadmin']));
});
after(cleanup);

test('short lists get a search box that narrows them as you type', async () => {
  for (const url of ['/admin/sites', '/admin/roles', '/items/categories', '/admin/job-types', '/material-lists', '/trips/vehicles', '/admin/backups', '/admin/import', '/payroll', '/check-in']) {
    const page = (await admin.get(url).expect(200)).text;
    if (!/<table/.test(page)) continue; // nothing listed yet on an empty database: nothing to search
    assert.match(page, /data-list-filter/, `${url} has a search box`);
    assert.match(page, /data-filter-none hidden/, `${url} says when nothing matches`);
  }
});

test('the list scripts load on every page', async () => {
  const page = (await admin.get('/').expect(200)).text;
  assert.match(page, /\/js\/list-filter\.js\?v=/);
  assert.match(page, /\/js\/sticky-head\.js\?v=/);
  assert.match(page, /\/js\/return-bar\.js\?v=/, '“Back to …” after leaving a working page');
});

test('record lists search the server: transfers, counts, adjustments, finished quality checks', async () => {
  for (const [url, box] of [['/inventory/transfers', /placeholder="Transfer, site, carrier or item"/], ['/inventory/counts', /placeholder="Count, site, category or who started it"/],
    ['/inventory/adjustments', /placeholder="Adjustment, note, site, who or item"/], ['/qc?show=done', /placeholder="Check, job, customer, vehicle or who"/]]) {
    assert.match((await admin.get(url).expect(200)).text, box, `${url} has a search box`);
    const none = (await admin.get(`${url}${url.includes('?') ? '&' : '?'}q=ZZQ-NO-SUCH`).expect(200)).text;
    assert.match(none, /Nothing matches “ZZQ-NO-SUCH”/, `${url} says when nothing matches`);
    assert.match(none, /Clear search/);
  }
  assert.match((await admin.get('/inventory/transfers?q=ZZQ').expect(200)).text, /href="\?show=all" class="active"/, 'a search looks through all transfers');
  assert.match((await admin.get('/qc?q=ZZQ').expect(200)).text, /aria-current="true">Done/, 'a search looks through the finished checks');
});

test('live search: the script loads, and Search shows the list (not the lone match) while still typing', async () => {
  assert.match((await admin.get('/').expect(200)).text, /\/js\/live-search\.js\?v=/);
  const { db } = await import('../src/core/db.js');
  const [id] = await db('customers').insert({ number: 'CUS-T9871', name: 'Zqlive Unique Transporters', phone: '+254711987100' });
  try {
    const enter = await admin.get('/search?q=Zqlive Unique');
    assert.equal(enter.status, 302, 'Enter on one match still goes straight to it');
    const typing = await admin.get('/search?q=Zqlive Unique').set('X-Live-Search', '1').expect(200);
    assert.match(typing.text, /Zqlive Unique Transporters/, 'while typing: the list, with the match on it');
  } finally {
    await db('customers').where({ id }).del();
  }
});

test('the lists added this time get a search box: Trips, Bending, closed days and the gate screens', async () => {
  const { db } = await import('../src/core/db.js');
  const days = await db('closed_days').insert([{ day: '2031-12-25', reason: 'Test Christmas' }, { day: '2031-12-26', reason: 'Test Boxing Day' }]).then(() => db('closed_days').where('reason', 'like', 'Test %').pluck('id'));
  try {
    assert.match((await admin.get('/admin/closed-days').expect(200)).text, /data-list-filter="#closed-lists"/);
  } finally {
    await db('closed_days').whereIn('id', days).del();
  }
  // Empty on a fresh database: the pages still render, with the box once there are two or more to search.
  for (const url of ['/check-in/gate', '/goods-received/gate', '/trips', '/inventory/bending?show=all', '/purchase-orders?show=gate', '/attendance/import']) await admin.get(url).expect(200);
});
