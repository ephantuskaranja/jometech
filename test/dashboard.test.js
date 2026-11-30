import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup, useEnquiries } from './helpers.js';

const app = createApp();
const as = {};

before(async () => {
  await useEnquiries(); // Enquiries are off by default (System → Settings)
  as.manager = await loginAs(app, await makeUser(15, ['manager']));
  as.storekeeper = await loginAs(app, await makeUser(16, ['storekeeper']));
  as.sales = await loginAs(app, await makeUser(17, ['sales']));
  as.supervisor = await loginAs(app, await makeUser(18, ['supervisor']));
  as.technician = await loginAs(app, await makeUser(19, ['technician']));
  as.gate = await loginAs(app, await makeUser(20, ['gate']));
  as.reception = await loginAs(app, await makeUser(21, ['reception']));
});
after(cleanup);

const page = async (who) => (await as[who].get('/').expect(200)).text;

test('the storekeeper sees stores numbers only: no sales, no build progress', async () => {
  const html = await page('storekeeper');
  assert.match(html, /Low stock/);
  assert.match(html, /Goods to receive/);
  assert.match(html, /href="\/inventory\?show=low"/, 'each number opens its list');
  assert.doesNotMatch(html, /Build progress|skeleton/i);
  assert.doesNotMatch(html, /Unpaid invoices|Open enquiries|Proformas/);
  assert.doesNotMatch(html, /Workshop at|Active jobs/, 'seeing jobs isn’t working in the workshop');
  assert.match(html, /New purchase order/);
  // Sheet row 27: no Customers or Vehicles in the storekeeper's menu.
  assert.doesNotMatch(html, /class="jt-nav-link[^"]*" href="\/(customers|vehicles)"/);
  assert.match(html, /class="jt-nav-link[^"]*" href="\/jobs"/, 'jobs are still there');
});

test('sales still have Customers and Vehicles in the menu; Vehicles opens on All vehicles for them', async () => {
  const html = await page('sales');
  assert.match(html, /class="jt-nav-link[^"]*" href="\/customers"/);
  assert.match(html, /class="jt-nav-link[^"]*" href="\/vehicles"[^>]*>\s*<i[^>]*><\/i><span>Vehicles<\/span>/);
  assert.doesNotMatch(html, /<span>Check-in<\/span>/, 'Check-in and Vehicles are one menu item');
});

test('sales see enquiries and proformas; not invoices, stores or people', async () => {
  const html = await page('sales');
  assert.match(html, /Follow up today/);
  assert.match(html, /Proformas awaiting reply/);
  assert.doesNotMatch(html, /Unpaid invoices|Low stock|Payroll|Staff here/);
});

test('the supervisor sees the workshop, attendance and visitors at their site', async () => {
  const html = await page('supervisor');
  assert.match(html, /Workshop at HQ/);
  assert.match(html, /Overdue/);
  assert.match(html, /Today’s attendance/);
  assert.match(html, /Visitors at HQ/);
  assert.doesNotMatch(html, /Unpaid invoices|Low stock|Payroll to approve/);
});

test('the manager sees every area, with approvals', async () => {
  const html = await page('manager');
  for (const s of ['Workshop at', 'Sales', 'Stores', 'People', 'Unpaid invoices', 'KES', 'Orders to approve', 'Payroll to approve']) assert.match(html, new RegExp(s));
});

test('a technician sees their workshop’s jobs', async () => {
  const html = await page('technician');
  assert.match(html, /Active jobs/);
  assert.doesNotMatch(html, /Sales|Stores|People/);
});

test('the top-bar search box shows only to those who can search (not Gate or Reception)', async () => {
  for (const who of ['manager', 'sales', 'supervisor', 'storekeeper']) assert.match(await page(who), /id="global-search"/, who);
  for (const who of ['gate', 'reception']) assert.doesNotMatch(await page(who), /id="global-search"/, who);
  await as.gate.get('/api/search?q=KAA').expect(403);
});
