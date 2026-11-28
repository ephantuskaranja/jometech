// System → Settings (client meeting 2026-11-29): Enquiries are off by default, hidden from everyone,
// admins included; an admin switches them on, and they come back with nothing lost.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, csrfFrom, cleanup, useEnquiries } from './helpers.js';

const app = createApp();
let admin, sales;
before(async () => {
  await useEnquiries(false);
  admin = await loginAs(app, await makeUser(65, ['admin']));
  sales = await loginAs(app, await makeUser(66, ['sales']));
});
after(cleanup);

test('Enquiries are hidden until an admin switches them on in System → Settings', async () => {
  const dash = (await sales.get('/').expect(200)).text;
  assert.doesNotMatch(dash, /<span>Enquiries<\/span>/, 'not in the menu');
  assert.doesNotMatch(dash, /New enquiry/);
  await sales.get('/enquiries').expect(403);
  await admin.get('/enquiries').expect(403); // admins too
  assert.match((await sales.get('/proformas').expect(200)).text, /Proformas/, 'work starts at Proformas');

  const page = (await admin.get('/admin/settings').expect(200)).text;
  assert.match(page, /Use enquiries/);
  assert.match((await admin.get('/admin/pricing').expect(200)).text, /Use enquiries/, 'the old Pricing address still works');
  const csrf = csrfFrom(page);
  await admin.post('/admin/settings').type('form').send({ _csrf: csrf, target_margin: '30', use_enquiries: '1' }).expect(302);
  await sales.get('/enquiries').expect(200);
  assert.match((await sales.get('/').expect(200)).text, /<span>Enquiries<\/span>/);

  await admin.post('/admin/settings').type('form').send({ _csrf: csrf, target_margin: '30' }).expect(302);
  await sales.get('/enquiries').expect(403);
});
