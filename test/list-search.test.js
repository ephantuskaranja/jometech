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
