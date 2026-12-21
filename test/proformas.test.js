import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { localDay } from '../src/core/dates.js';
import { config } from '../src/config.js';
import { makeUser, loginAs, csrfFrom, cleanup, useEnquiries } from './helpers.js';

const app = createApp();
let sales, supervisor, customer, other, vehicle;
// No proforma made yet on this database: the first one gets PROFORMA_FIRST_NUMBER.
const fresh = !(await db('number_sequences').where({ seq_key: 'PF' }).first());

before(async () => {
  await useEnquiries(); // Enquiries are off by default (System → Settings)
  sales = await loginAs(app, await makeUser(93, ['sales']));
  supervisor = await loginAs(app, await makeUser(94, ['supervisor']));
  const csrf = csrfFrom((await sales.get('/customers/new')).text);
  await sales.post('/customers').type('form').send({ _csrf: csrf, name: 'Komu Water Services', phone: '0700000801', town: 'Nakuru' });
  await sales.post('/customers').type('form').send({ _csrf: csrf, name: 'Otieno Farms', phone: '0700000802' });
  customer = await db('customers').where({ phone: '+254700000801' }).first();
  other = await db('customers').where({ phone: '+254700000802' }).first();
  await sales.post('/vehicles').type('form').send({ _csrf: csrf, reg_no: 'KZW 801A', customer_id: customer.id, type: 'truck', make: 'Sinotruk' });
  vehicle = await db('vehicles').where({ reg_no: 'KZW 801A' }).first();
});
after(cleanup);

async function post(url, fields) {
  const csrf = csrfFrom((await sales.get('/proformas')).text);
  return sales.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const bowser = {
  line_quantity: ['1', ''], line_unit: ['Unit', 'Unit'],
  line_description: ['Fabrication of 10,000-litre water bowser tank\n- Toolbox\n- Battery cover', ''],
  line_price: ['800,000', ''],
};
const idOf = (location) => Number(location.split('/')[2]);

test('only sales and managers make proformas', async () => {
  await supervisor.get('/proformas').expect(403);
  await sales.get('/proformas').expect(200);
});

test('a proforma needs a customer and at least one priced line; numbers continue the paper ones', async () => {
  let res = await post('/proformas', { customer_id: '', proforma_date: localDay(), line_description: ['Tipper body'], line_price: [''] });
  assert.equal(res.status, 422);
  assert.match(res.text, /Choose the customer/);
  assert.match(res.text, /Line 1: enter the price/);

  res = await post('/proformas', { customer_id: customer.id, vehicle_id: vehicle.id, proforma_date: localDay(), ...bowser });
  assert.equal(res.status, 302, res.text);
  const p = await db('proformas').where({ id: idOf(res.headers.location) }).first();
  assert.match(p.number, /^\d+$/, 'a plain number like 490');
  if (fresh) assert.equal(p.number, String(config.proformaFirstNumber), 'starts at PROFORMA_FIRST_NUMBER');
  assert.equal(p.status, 'draft');
  assert.equal(Number(p.total), 800000);
  const lines = await db('proforma_lines').where({ proforma_id: p.id });
  assert.equal(lines.length, 1, 'the empty row is skipped');

  const page = (await sales.get(`/proformas/${p.id}`)).text;
  assert.match(page, /800,000\.00/);
  assert.match(page, /110,344\.83/, 'VAT inside 800,000 at 16%');
  const print = (await sales.get(`/proformas/${p.id}/print`).expect(200)).text;
  assert.match(print, new RegExp(`Proforma Invoice ${p.number}`));
  assert.match(print, new RegExp(`<title>Proforma ${p.number} - Komu Water Services</title>`), 'the PDF’s file name');
  assert.match(print, /<li>Toolbox<\/li>/, '"- " lines print as bullets');
  assert.match(print, /01100210891001/, 'bank details');
  assert.match(print, /is-draft/);
  assert.doesNotMatch(print, /class="jt-stamp"/, 'a draft prints without the company stamp');
});

test('a draft can be changed; once sent it is locked', async () => {
  const p = await db('proformas').where({ customer_id: customer.id }).first();
  let res = await post(`/proformas/${p.id}`, { customer_id: customer.id, proforma_date: localDay(), ...bowser, line_price: ['850,000', ''] });
  assert.equal(res.status, 302, res.text);
  assert.equal(Number((await db('proformas').where({ id: p.id }).first()).total), 850000);

  await post(`/proformas/${p.id}/send`, {});
  assert.equal((await db('proformas').where({ id: p.id }).first()).status, 'sent');
  res = await post(`/proformas/${p.id}`, { customer_id: customer.id, proforma_date: localDay(), ...bowser });
  assert.equal(res.status, 409);
  await sales.get(`/proformas/${p.id}/edit`).expect(409);
});

test('revising makes 490-R1 from the sent one, which is kept as replaced', async () => {
  const p = await db('proformas').where({ customer_id: customer.id, revision: 0 }).first();
  const res = await post(`/proformas/${p.id}/revise`, {});
  assert.equal(res.status, 302);
  const r1 = await db('proformas').where({ base_no: p.base_no, revision: 1 }).first();
  assert.equal(r1.number, `${p.number}-R1`);
  assert.equal(r1.status, 'draft');
  assert.equal(Number(r1.total), 850000, 'same lines as the one sent');
  assert.equal(res.headers.location, `/proformas/${r1.id}/edit`);
  const old = await db('proformas').where({ id: p.id }).first();
  assert.equal(old.status, 'replaced');
  assert.equal(old.replaced_by, r1.id);
  assert.match((await sales.get(`/proformas/${p.id}`)).text, new RegExp(`replaced by <a href="/proformas/${r1.id}"><strong>${r1.number}`));
  // A replaced one can't be revised again, or accepted
  assert.equal((await post(`/proformas/${p.id}/revise`, {})).status, 409);
  assert.equal((await post(`/proformas/${p.id}/accept`, {})).status, 409);
});

test('copying another proforma brings its lines and notes, for any customer', async () => {
  const source = await db('proformas').where({ customer_id: customer.id, revision: 1 }).first();
  await db('proformas').where({ id: source.id }).update({ notes: 'Delivery 3 weeks from deposit' });
  const form = (await sales.get(`/proformas/new?copy=${source.id}&customer_id=${other.id}`).expect(200)).text;
  assert.match(form, /Copied from proforma/);
  assert.match(form, /10,000-litre water bowser/);
  assert.match(form, /Delivery 3 weeks from deposit/);
  assert.match(form, /Otieno Farms/, 'the customer chosen stays');
  assert.match(form, /id="quick-add-customer"/, 'a new customer can be added without leaving the form');
  const found = await sales.get(`/api/proformas?q=${source.base_no}`).expect(200);
  assert.ok(found.body.some((o) => o.value === source.id));

  const res = await post('/proformas', { customer_id: other.id, proforma_date: localDay(), copied_from: source.number, ...bowser });
  assert.equal(res.status, 302, res.text);
  const copy = await db('proformas').where({ id: idOf(res.headers.location) }).first();
  assert.equal(copy.revision, 0, 'a copy gets its own new number');
  assert.notEqual(copy.base_no, source.base_no);
});

test('from an enquiry: a prospect gets the proforma; they become a customer only when they accept (won)', async () => {
  const csrf = csrfFrom((await sales.get('/enquiries')).text);
  await sales.post('/enquiries').type('form').send({ _csrf: csrf, caller_name: 'Wanjiru Kamau', caller_phone: '0700 000 803', kind: 'fabrication', work_type: 'Tipper', description: '18 m³ tipper body' });
  const enquiry = await db('enquiries').where({ caller_name: 'Wanjiru Kamau' }).first();

  let res = await post(`/enquiries/${enquiry.id}/proforma`, {});
  assert.equal(res.headers.location, `/proformas/new?enquiry=${enquiry.id}`);
  assert.equal((await db('enquiries').where({ id: enquiry.id }).first()).customer_id, null, 'still a prospect');
  assert.equal(await db('customers').where({ phone: '+254700000803' }).first('id'), undefined, 'no customer record yet');
  const form = (await sales.get(res.headers.location)).text;
  assert.match(form, /18 m³ tipper body/, 'starts with what they asked for');
  assert.match(form, /Wanjiru Kamau[\s\S]{0,200}\(prospect\)/, 'addressed to the prospect');

  res = await post('/proformas', { enquiry_id: enquiry.id, customer_id: '', proforma_date: localDay(), vehicle_description: 'New FVZ', line_description: ['18 m³ tipper body'], line_price: ['1,200,000'] });
  assert.equal(res.status, 302, res.text.slice(0, 400));
  const id = idOf(res.headers.location);
  assert.equal((await db('proformas').where({ id }).first()).customer_id, null);
  assert.match((await sales.get(`/proformas/${id}`)).text, /prospect: becomes a customer when they accept/);
  assert.match((await sales.get('/proformas?show=draft')).text, /Wanjiru Kamau <span class="text-body-tertiary small">\(prospect\)/);
  assert.match((await sales.get(`/proformas/${id}/print`)).text, /Wanjiru Kamau/, 'the printout is addressed to them');
  await post(`/proformas/${id}/send`, {});
  assert.equal((await db('enquiries').where({ id: enquiry.id }).first()).status, 'quoted');
  assert.match((await sales.get(`/enquiries/${enquiry.id}`)).text, new RegExp(`/proformas/${id}`));

  // Accepted: now they are a customer (by their phone), and the proforma and enquiry are theirs.
  await post(`/proformas/${id}/accept`, {});
  const p = await db('proformas').where({ id }).first();
  assert.equal(p.status, 'accepted');
  const added = await db('customers').where({ phone: '+254700000803' }).first();
  assert.ok(added, 'added as a customer on accepting');
  assert.equal(added.name, 'Wanjiru Kamau');
  assert.equal(p.customer_id, added.id);
  const won = await db('enquiries').where({ id: enquiry.id }).first();
  assert.equal(won.status, 'won');
  assert.equal(won.customer_id, added.id);
});

test('a prospect who declines never becomes a customer', async () => {
  const csrf = csrfFrom((await sales.get('/enquiries')).text);
  await sales.post('/enquiries').type('form').send({ _csrf: csrf, caller_name: 'Otieno Prospect', caller_phone: '0700 000 804', kind: 'fabrication', work_type: 'Dropside', description: 'Dropside 20 ft' });
  const enquiry = await db('enquiries').where({ caller_name: 'Otieno Prospect' }).first();

  const res = await post('/proformas', { enquiry_id: enquiry.id, customer_id: '', proforma_date: localDay(), line_description: ['Dropside 20 ft'], line_price: ['600000'] });
  const id = idOf(res.headers.location);
  await post(`/proformas/${id}/send`, {});
  await post(`/proformas/${id}/decline`, { reason: 'Went elsewhere' });
  assert.equal((await db('proformas').where({ id }).first()).status, 'declined');
  assert.equal((await db('enquiries').where({ id: enquiry.id }).first()).status, 'lost');
  assert.equal(await db('customers').where({ phone: '+254700000804' }).first('id'), undefined, 'no customer record');
  // Its revision is still for the prospect.
  const rev = await post(`/proformas/${id}/revise`, {});
  assert.equal((await db('proformas').where({ id: idOf(rev.headers.location) }).first()).customer_id, null);
});

test('declined needs a reason and closes the enquiry as lost; revising it reopens the enquiry', async () => {
  const csrf = csrfFrom((await sales.get('/enquiries')).text);
  await sales.post('/enquiries').type('form').send({ _csrf: csrf, customer_id: customer.id, caller_name: 'Komu', kind: 'fabrication', work_type: 'Dropside', description: 'Dropside 20 ft' });
  const enquiry = await db('enquiries').where({ caller_name: 'Komu' }).first();
  let res = await post('/proformas', { enquiry_id: enquiry.id, customer_id: customer.id, proforma_date: localDay(), line_description: ['Dropside 20 ft'], line_price: ['600000'] });
  const id = idOf(res.headers.location);
  await post(`/proformas/${id}/send`, {});

  await post(`/proformas/${id}/decline`, { reason: '' });
  assert.equal((await db('proformas').where({ id }).first()).status, 'sent');
  await post(`/proformas/${id}/decline`, { reason: 'Price too high' });
  assert.equal((await db('proformas').where({ id }).first()).declined_reason, 'Price too high');
  let e = await db('enquiries').where({ id: enquiry.id }).first();
  assert.equal(e.status, 'lost');
  assert.equal(e.lost_reason, 'Price too high');

  res = await post(`/proformas/${id}/revise`, {});
  assert.equal(res.status, 302);
  e = await db('enquiries').where({ id: enquiry.id }).first();
  assert.equal(e.status, 'open', 'live again while the new price is worked out');
});

test('a proforma to a new customer (no enquiry): they are added only when they accept, or matched by phone', async () => {
  // Name and phone are needed.
  let res = await post('/proformas', { customer_mode: 'new', prospect_name: '', prospect_phone: '', proforma_date: localDay(), line_description: ['Tipper body'], line_price: ['900000'] });
  assert.equal(res.status, 422);
  assert.match(res.text, /Type their name/);
  assert.match(res.text, /Type their phone number/);

  res = await post('/proformas', { customer_mode: 'new', prospect_name: 'Kamau Transporters', prospect_phone: '0700 000 805', proforma_date: localDay(),
    line_description: ['18 m³ tipper body on an FVZ'], line_price: ['1,250,000'] });
  assert.equal(res.status, 302, res.text.slice(0, 400));
  const id = idOf(res.headers.location);
  let p = await db('proformas').where({ id }).first();
  assert.equal(p.customer_id, null);
  assert.equal(p.prospect_name, 'Kamau Transporters');
  assert.equal(p.prospect_phone, '+254700000805');
  assert.equal(await db('customers').where({ phone: '+254700000805' }).first('id'), undefined, 'not a customer yet');
  assert.match((await sales.get(`/proformas/${id}`)).text, /Kamau Transporters[\s\S]{0,300}prospect: becomes a customer when they accept/);
  assert.match((await sales.get(`/proformas/${id}/print`)).text, /Kamau Transporters/);
  assert.match((await sales.get(`/proformas/${id}/edit`)).text, /value="Kamau Transporters"/, 'edits as a new customer');

  await post(`/proformas/${id}/send`, {});
  await post(`/proformas/${id}/accept`, {});
  const added = await db('customers').where({ phone: '+254700000805' }).first();
  assert.ok(added, 'added on accepting');
  assert.equal(added.name, 'Kamau Transporters');
  p = await db('proformas').where({ id }).first();
  assert.equal(p.customer_id, added.id);

  // Someone already a customer (same phone) is matched, not added twice.
  res = await post('/proformas', { customer_mode: 'new', prospect_name: 'Kamau T. (again)', prospect_phone: '0700000805', proforma_date: localDay(), line_description: ['Dropside'], line_price: ['500000'] });
  const again = idOf(res.headers.location);
  await post(`/proformas/${again}/send`, {});
  await post(`/proformas/${again}/accept`, {});
  assert.equal(await db('customers').where({ phone: '+254700000805' }).count({ n: '*' }).first().then((r) => Number(r.n)), 1);
  assert.equal((await db('proformas').where({ id: again }).first()).customer_id, added.id);

  // No "Vehicle (if not registered)" box: the lines describe the vehicle.
  assert.doesNotMatch((await sales.get('/proformas/new')).text, /Vehicle \(if not registered\)/);
});

test('"Mark as sent and print" sends it, then opens the stamped copy with the print dialog', async () => {
  let res = await post('/proformas', { customer_id: other.id, proforma_date: localDay(), ...bowser });
  assert.equal(res.status, 302, res.text);
  const id = idOf(res.headers.location);
  assert.match((await sales.get(`/proformas/${id}`)).text, /Mark as sent and print/);
  const draft = (await sales.get(`/proformas/${id}/print?print=1`)).text;
  assert.match(draft, /Mark as sent and print/, 'the draft printout offers it too');
  assert.doesNotMatch(draft, /data-autoprint/, 'a draft never opens the print dialog by itself');

  res = await post(`/proformas/${id}/send`, { then: 'print' });
  assert.equal(res.headers.location, `/proformas/${id}/print?print=1`);
  assert.equal((await db('proformas').where({ id }).first()).status, 'sent');
  const print = (await sales.get(res.headers.location).expect(200)).text;
  assert.match(print, /<body data-autoprint>/);
  assert.match(print, /class="jt-stamp"/, 'the customer’s copy carries the stamp');
  assert.doesNotMatch(print, /is-draft/);
  assert.doesNotMatch((await sales.get(`/proformas/${id}/print`)).text, /data-autoprint/, 'only straight after sending');
});

test('a vehicle can be a tipper', async () => {
  await post('/vehicles', { reg_no: 'KZW 802A', customer_id: other.id, type: 'tipper', make: 'Isuzu' });
  assert.equal((await db('vehicles').where({ reg_no: 'KZW 802A' }).first()).type, 'tipper');
  assert.match((await sales.get('/vehicles/new')).text, /Tipper/);
});
