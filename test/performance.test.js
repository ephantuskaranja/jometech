import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, cleanup, useEnquiries } from './helpers.js';

// Keeps pages light: each main page may run at most this many database queries
// (for a manager, who sees the most). If a change goes over, make the page do less
// work (one query for several counts, no query inside a loop) before raising a limit.
// The manager's Attendance is every site's day on one list (one accountant for all the sites): each site's day
// is worked out as for a supervisor (18 for one site, 2 of them the week's days still to confirm), about 8 more
// queries for each other site. It grows with the sites, never with the people on them.
const SITES = Number((await db('sites').where({ is_active: true }).count({ n: '*' }).first()).n);
const BUDGET = {
  '/': 39, // 39: extra goods waiting for a manager (one query). 38: visitors cleared automatically last night (one query). 37: four charts, one query each (item 5; 39 → 37 by joining invoices with payments, and stock with bending). 30 → 32 with Needs attention (8 checks; the number cards reuse their totals; 39 → 32); 33: vehicles at the gate (one list feeds the warning and both cards; 35 → 33)
  '/visitors': 10,
  '/jobs': 10,
  '/check-in': 10,
  '/enquiries': 8,
  '/proformas': 8,
  '/invoices': 8,
  '/customers': 8,
  '/inventory': 10,
  '/purchase-orders': 8,
  '/employees': 8,
  '/attendance': 18 + 8 * Math.max(0, SITES - 1),
  // 31: a fixed set of queries, one of them (the jobs that took materials) only when stock was issued in the period.
  '/reports/summary': 31,
};

const app = createApp();
let agent;
let queries = 0;
const countQuery = () => { queries += 1; };

before(async () => {
  await useEnquiries(); // Enquiries are off by default (System → Settings)
  agent = await loginAs(app, await makeUser(39, ['manager']));
  db.on('query', countQuery);
});
after(async () => {
  db.off('query', countQuery);
  await cleanup();
});

for (const [url, limit] of Object.entries(BUDGET)) {
  test(`${url} stays within ${limit} database queries`, async () => {
    await agent.get(url).expect(200); // warm up: first-time lookups aren't the page's cost
    queries = 0;
    await agent.get(url).expect(200);
    assert.ok(queries <= limit, `${url} ran ${queries} queries (limit ${limit})`);
  });
}

test('CSS and JS links carry a version, and versioned files are cached for a year', async () => {
  const page = (await agent.get('/')).text;
  const css = /href="(\/css\/app\.css\?v=[^"]+)"/.exec(page)?.[1];
  assert.ok(css, 'app.css is linked with ?v=');
  assert.match((await agent.get(css)).headers['cache-control'], /max-age=31536000, immutable/);
  assert.equal((await agent.get('/css/app.css')).headers['cache-control'], 'no-cache', 'unversioned: checked each time');
});

test('pages, CSS and JS go out compressed; images are left as they are', async () => {
  const gz = (url) => agent.get(url).set('Accept-Encoding', 'gzip');
  const page = await gz('/jobs').expect(200);
  assert.equal(page.headers['content-encoding'], 'gzip', 'a page');
  assert.match(page.text, /<html/, 'and it still reads as the page');
  assert.equal((await gz('/css/app.css').expect(200)).headers['content-encoding'], 'gzip', 'CSS');
  assert.equal((await gz('/vendor/bootstrap/css/bootstrap.min.css').expect(200)).headers['content-encoding'], 'gzip', 'a library');
  assert.equal((await gz('/img/brand/apple-touch-icon.png').expect(200)).headers['content-encoding'], undefined, 'a PNG is already compressed');
});
