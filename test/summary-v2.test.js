// Summary redesign (client meeting 2026-11-29, item 5): period buttons with This year, headline figures
// compared with the period before, the profit block (loaded after the page), sections opened one at a time.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { periodOf, previousOf } from '../src/modules/reports/service.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let manager, supervisor;

before(async () => {
  manager = await loginAs(app, await makeUser(87, ['manager']));
  supervisor = await loginAs(app, await makeUser(88, ['supervisor']));
});
after(cleanup);

test('the period to compare with: one step back, or the days just before', () => {
  const day = '2026-11-26'; // a Thursday
  const prev = (q, today = day) => { const x = previousOf(periodOf(q, today)); return [x.from, x.to]; };
  assert.deepEqual(prev({ period: 'today' }), ['2026-11-25', '2026-11-25']);
  assert.deepEqual(prev({ period: 'week' }), ['2026-11-16', '2026-11-19'], 'the same days of last week');
  assert.deepEqual(prev({ period: 'month' }), ['2026-10-01', '2026-10-26'], 'the same days of last month');
  assert.deepEqual(prev({ period: 'month' }, '2026-03-31'), ['2026-02-01', '2026-02-28'], 'a shorter month stops at its end');
  assert.deepEqual(prev({ period: 'last_month' }), ['2026-09-01', '2026-09-30']);
  assert.deepEqual(prev({ period: 'year' }), ['2025-01-01', '2025-11-26']);
  assert.deepEqual([periodOf({ period: 'year' }, day).from, periodOf({ period: 'year' }, day).to], ['2026-01-01', day]);
  assert.deepEqual(prev({ period: 'custom', from: '2026-11-10', to: '2026-11-19' }), ['2026-10-31', '2026-11-09'], 'ten days before ten days');
});

test('the page: period buttons, headline figures with their change, detail sections closed until opened', async () => {
  const page = (await manager.get('/reports/summary?period=month').expect(200)).text;
  assert.match(page, /class="jt-seg" aria-label="Period"/);
  assert.match(page, /href="\/reports\/summary\?period=year"/);
  assert.match(page, /class="active" aria-current="true">This month</);
  // The same days of last month: a range, or one day on the 1st of the month.
  assert.match(page, /Compared with 1 [A-Z][a-z]+ \d{4}( – |\.)/);
  for (const label of ['Invoiced', 'Payments received', 'Jobs completed', 'Proformas accepted']) assert.match(page, new RegExp(`jt-kpi-label">${label}<`), label);
  assert.match(page, /<details class="card mb-3 jt-report-section">\s*<summary/);
  assert.match(page, /\/reports\/summary\/profit\?period=month/, 'the profit block loads after the page');
});

test('the profit block: for those who see job costs', async () => {
  const block = (await manager.get('/reports/summary/profit?period=year').expect(200)).text;
  assert.match(block, /Profit on completed jobs/);
  assert.match(block, /Profit by kind of work/);
  assert.doesNotMatch(block, /<html/, 'a piece of the page, not a whole page');
  await supervisor.get('/reports/summary/profit?period=year').expect(403);
});
