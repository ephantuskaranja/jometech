// Dashboard charts (client meeting 2026-11-29, item 5): jobs per week on time / late, active jobs by stage,
// invoiced and paid by month, stock value by category. Each shows only to those whose work it is.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { localDay } from '../src/core/dates.js';
import * as charts from '../src/modules/dashboard/charts.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let hq, customerId;
const as = {};
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

before(async () => {
  hq = await db('sites').where({ code: 'HQ' }).first();
  [customerId] = await db('customers').insert({ number: 'CUS-T851', name: 'Test Chart Haulier', phone: '+254700000851', category: 'individual' });
  as.manager = await loginAs(app, await makeUser(81, ['manager']));
  as.supervisor = await loginAs(app, await makeUser(82, ['supervisor']));
  as.storekeeper = await loginAs(app, await makeUser(83, ['storekeeper']));
  as.technician = await loginAs(app, await makeUser(84, ['technician']));
});

after(async () => {
  const jobIds = await db('jobs').where({ customer_id: customerId }).pluck('id');
  await db('job_steps').whereIn('job_id', jobIds).delete();
  await db('jobs').whereIn('id', jobIds).delete();
  await db('customers').where({ id: customerId }).delete();
  await cleanup();
});

test('a tidy top for the axis', () => {
  assert.deepEqual(charts.scale(0), { top: 1, ticks: [1, 0.5, 0] });
  assert.equal(charts.scale(7).top, 10);
  assert.equal(charts.scale(3.1).top, 5);
  assert.equal(charts.scale(18).top, 20);
  assert.equal(charts.scale(240).top, 250);
});

test('jobs completed this week count as on time or late against their promised date', async () => {
  const before = (await charts.jobsByWeek(hq.id)).columns.at(-1).values;
  const today = localDay();
  await db('jobs').insert([
    { number: 'JOB-2026-8851', site_id: hq.id, customer_id: customerId, status: 'completed', completed_at: new Date(), due_on: addDays(today, 2) },
    { number: 'JOB-2026-8852', site_id: hq.id, customer_id: customerId, status: 'completed', completed_at: new Date(), due_on: addDays(today, -3) },
    { number: 'JOB-2026-8853', site_id: hq.id, customer_id: customerId, status: 'completed', completed_at: new Date(), due_on: null },
  ]);
  const chart = await charts.jobsByWeek(hq.id);
  assert.equal(chart.columns.length, 8);
  assert.deepEqual(chart.columns.at(-1).values, [before[0] + 2, before[1] + 1], 'two on time (one with no date), one late');
  assert.ok(chart.top >= chart.columns.at(-1).total);
  assert.match(chart.note, /completed, \d+ late/);
});

test('active jobs by where they are: not started, the next step, all steps done', async () => {
  const [open] = await db('jobs').insert({ number: 'JOB-2026-8854', site_id: hq.id, customer_id: customerId, status: 'open' });
  const [busy] = await db('jobs').insert({ number: 'JOB-2026-8855', site_id: hq.id, customer_id: customerId, status: 'in_progress', started_at: new Date() });
  await db('job_steps').insert([
    { job_id: busy, sort_order: 1, name: 'Test Cut plates', status: 'done' },
    { job_id: busy, sort_order: 2, name: 'Test Chart Welding', status: 'pending' },
  ]);
  const { rows } = await charts.jobsByStage(hq.id);
  assert.ok(rows.some((r) => r.label === 'Not started'), String(open));
  const stage = rows.find((r) => r.label === 'Test Chart Welding') ?? rows.find((r) => r.label === 'Other steps');
  assert.ok(stage, 'the next pending step names the stage');
});

test('money by month and stock by category have the right shape', async () => {
  const money = await charts.moneyByMonth();
  assert.equal(money.columns.length, 6);
  assert.equal(money.columns.at(-1).label, new Date(`${localDay()}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }));
  assert.deepEqual(money.series.map((s) => s.label), ['Invoiced', 'Paid']);
  const stock = await charts.stockByCategory();
  assert.ok(stock.rows.length <= 6);
  assert.match(stock.note, /^Total KES/);
});

test('each chart shows to those whose work it is', async () => {
  const page = async (who) => (await as[who].get('/').expect(200)).text;
  const manager = await page('manager');
  for (const title of ['Jobs completed, last 8 weeks', 'Active jobs by stage', 'Invoiced and paid, last 6 months', 'Stock value by category']) assert.match(manager, new RegExp(title), title);
  assert.match(manager, /class="jt-col is-stacked" href="\/jobs\?show=completed" data-tip="Week of/);

  const supervisor = await page('supervisor');
  assert.match(supervisor, /Jobs completed, last 8 weeks/);
  assert.doesNotMatch(supervisor, /Invoiced and paid|Stock value by category/);

  const store = await page('storekeeper');
  assert.match(store, /Stock value by category/);
  assert.doesNotMatch(store, /Jobs completed, last 8 weeks|Invoiced and paid/);

  const tech = await page('technician'); // works in the workshop: its charts, not money or stock
  assert.match(tech, /Active jobs by stage/);
  assert.doesNotMatch(tech, /Invoiced and paid|Stock value by category/);
});
