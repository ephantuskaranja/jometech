// Offcuts (client meeting 2026-11-29): what is left of a plate goes back into stock piece by piece, numbered,
// valued at area x the plate's cost per sq ft; from a job, that job's material cost goes down. Issued like any
// sheet; each piece shows where it came from and where it went.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { localDay } from '../src/core/dates.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let store, technician, plate, bolt, job, job2, hq;

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const item = (name) => db('items').where({ name }).first();
const num = Number;

before(async () => {
  hq = await db('sites').where({ code: 'HQ' }).first();
  store = await loginAs(app, await makeUser(31, ['storekeeper']));
  technician = await loginAs(app, await makeUser(32, ['technician']));
  await post(store, '/items', { name: 'Test Offcut Plate 3 mm', category: 'Plates', priced_by: 'area', thickness_mm: '3' });
  await post(store, '/items', { name: 'Test Offcut Bolt', category: 'Other', priced_by: 'unit', unit: 'Pc' });
  plate = await item('Test Offcut Plate 3 mm');
  bolt = await item('Test Offcut Bolt');
  // Two 12 x 4 ft sheets at KES 300 per sq ft.
  const res = await post(store, '/inventory/opening', { line_item_id: [plate.id], line_item_name: [plate.name], line_quantity: ['2'], line_price: ['300'], line_length: ['12'], line_width: ['4'], line_size_unit: ['ft'] });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const [customerId] = await db('customers').insert({ number: 'CUS-T831', name: 'Test Offcut Haulier', phone: '+254700000831', category: 'individual' });
  const mk = async (number) => (await db('jobs').insert({ number, site_id: hq.id, customer_id: customerId, status: 'in_progress', materials_allowed_at: db.fn.now(), materials_allowed_reason: 'Test' }))[0];
  job = await db('jobs').where({ id: await mk('JOB-2026-8831') }).first();
  job2 = await db('jobs').where({ id: await mk('JOB-2026-8832') }).first();
});

after(async () => {
  const itemIds = await db('items').where('name', 'like', 'Test Offcut %').pluck('id');
  const offcutIds = await db('offcuts').whereIn('item_id', itemIds).pluck('id');
  await db('audit_log').where({ entity: 'offcut' }).whereIn('entity_id', offcutIds).delete();
  await db('offcuts').whereIn('id', offcutIds).delete();
  const issueIds = await db('material_issues').whereIn('job_id', [job.id, job2.id]).pluck('id');
  await db('audit_log').where({ entity: 'material_issue' }).whereIn('entity_id', issueIds).delete();
  await db('stock_movements').whereIn('item_id', itemIds).delete();
  await db('stock_balances').whereIn('item_id', itemIds).delete();
  await db('material_issues').whereIn('id', issueIds).delete();
  await db('audit_log').where({ entity: 'item' }).whereIn('entity_id', itemIds).delete();
  await db('items').whereIn('id', itemIds).delete();
  await cleanup();
});

const issueTo = async (jobId, balanceId, quantity = 1) => post(store, `/jobs/${jobId}/issue`, {
  issued_on: localDay(), received_by: 'Kamau', line_balance_id: [balanceId], line_label: ['chosen'], line_quantity: [String(quantity)],
});

test('offcuts back from a job: numbered pieces in stock, valued by area, and the job’s cost goes down', async () => {
  const sheet = await db('stock_balances').where({ item_id: plate.id, site_id: hq.id, size_key: '12x4ft' }).first();
  assert.equal((await issueTo(job.id, sheet.id)).status, 302);
  assert.equal(num((await db('material_issue_lines as l').join('material_issues as m', 'm.id', 'l.issue_id').where('m.job_id', job.id).first('l.value')).value), 14400);

  // The job page offers it, to stores.
  assert.match((await store.get(`/jobs/${job.id}`)).text, new RegExp(`/inventory/offcuts/new\\?job=${job.id}`));
  assert.equal((await post(technician, '/inventory/offcuts', { job_id: job.id, item_id: plate.id, length: '4', width: '2', size_unit: 'ft' })).status, 403);
  // Only plates; a size is needed.
  let res = await post(store, '/inventory/offcuts', { job_id: job.id, item_id: bolt.id, length: '4', width: '2', size_unit: 'ft' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Choose a plate/);
  res = await post(store, '/inventory/offcuts', { job_id: job.id, item_id: plate.id, length: '', width: '2', size_unit: 'ft' });
  assert.equal(res.status, 422);

  const before = await item(plate.name);
  res = await post(store, '/inventory/offcuts', { job_id: job.id, item_id: plate.id, length: '4', width: '2', size_unit: 'ft', count: '2', note: 'tailgate cut' });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  assert.equal(res.headers.location, `/jobs/${job.id}`);
  const pieces = await db('offcuts').where({ from_job_id: job.id }).orderBy('id');
  assert.equal(pieces.length, 2);
  for (const o of pieces) {
    assert.match(o.number, /^OFC-\d{4}-\d{4}$/);
    assert.equal(num(o.area_sq_ft), 8);
    assert.equal(num(o.value), 2400, '8 sq ft × KES 300');
    assert.equal(o.status, 'in_stock');
    const b = await db('stock_balances').where({ size_key: o.number }).first();
    assert.equal(num(b.quantity), 1, 'its own stock line');
  }
  const after = await item(plate.name);
  assert.equal(num(after.on_hand_qty), num(before.on_hand_qty) + 16);
  assert.equal(num(after.stock_value), num(before.stock_value) + 4800);

  // The job's materials: 14,400 issued, 4,800 back as offcuts.
  const page = (await store.get(`/jobs/${job.id}`)).text;
  assert.match(page, /Offcuts back to stores: KES 4,800\.00 off the materials/);
  assert.match(page, /KES 9,600\.00/);
});

test('Inventory → Offcuts lists each piece; issuing one marks it used on that job, a return puts it back', async () => {
  const list = (await store.get('/inventory/offcuts').expect(200)).text;
  const [first] = await db('offcuts').where({ from_job_id: job.id }).orderBy('id');
  assert.match(list, new RegExp(first.number));
  assert.match(list, /JOB-2026-8831/);
  assert.match((await store.get('/inventory').expect(200)).text, new RegExp(`offcut 4 × 2 ft · <a[^>]*>${first.number}`));

  const balance = await db('stock_balances').where({ size_key: first.number }).first();
  assert.match((await store.get(`/jobs/${job2.id}/issue`).expect(200)).text, new RegExp(`offcut 4 × 2 ft \\(${first.number}\\)`), 'offered by number in the issue picker');
  assert.equal((await issueTo(job2.id, balance.id)).status, 302);
  let o = await db('offcuts').where({ id: first.id }).first();
  assert.equal(o.status, 'used');
  assert.equal(o.used_job_id, job2.id);
  assert.match((await store.get('/inventory/offcuts?show=used').expect(200)).text, /JOB-2026-8832/);

  const line = await db('material_issue_lines as l').join('material_issues as m', 'm.id', 'l.issue_id').where('m.job_id', job2.id).first('l.id', 'm.id as issue_id');
  assert.equal((await post(store, `/stores/issue/${line.issue_id}/return`, { line_id: [line.id], line_quantity: ['1'] })).status, 302);
  o = await db('offcuts').where({ id: first.id }).first();
  assert.equal(o.status, 'in_stock', 'back in stock');
});

test('offcuts already in the store can be recorded at setup, saying where they are coming from', async () => {
  const fields = { from: 'other', item_id: plate.id, length: '1200', width: '600', size_unit: 'mm', note: 'found at setup' };
  let res = await post(store, '/inventory/offcuts', fields);
  assert.equal(res.status, 422, 'not from a job: where from is needed (client request 2026-12-14)');
  assert.match(res.text, /Say where they are coming from/);
  assert.match(res.text, /found at setup/, 'what was typed stays');
  res = await post(store, '/inventory/offcuts', { ...fields, coming_from: 'Test old body, KBX 123A' });
  assert.equal(res.status, 302);
  const o = await db('offcuts').where({ item_id: plate.id, source: 'recorded' }).first();
  assert.ok(o);
  assert.equal(o.from_job_id, null);
  assert.equal(o.coming_from, 'Test old body, KBX 123A');
  const list = (await store.get('/inventory/offcuts').expect(200)).text;
  assert.match(list, new RegExp(`${o.number}[\\s\\S]*Test old body, KBX 123A`), 'shown where it came from');
  assert.match((await store.get('/inventory/offcuts?q=KBX%20123A').expect(200)).text, new RegExp(o.number), 'and found by it');
  assert.ok(Math.abs(num(o.area_sq_ft) - 7.7500) < 0.01, '1200 × 600 mm is about 7.75 sq ft');
});

test('the reports show where offcuts came from: the job, with any detail; otherwise the words given (client request 2026-12-14)', async () => {
  const manager = await loginAs(app, await makeUser(33, ['manager']));
  const res = await post(store, '/inventory/offcuts', { job_id: job2.id, item_id: plate.id, length: '3', width: '1', size_unit: 'ft', coming_from: 'Test side panel cut' });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const o = await db('offcuts').where({ from_job_id: job2.id }).orderBy('id', 'desc').first();
  assert.equal(o.coming_from, 'Test side panel cut', 'optional from a job, kept when given');
  for (const url of ['/reports/offcuts-bending', '/reports/stock-value']) {
    const page = (await manager.get(url).expect(200)).text;
    assert.match(page, /JOB-2026-8832 · Test side panel cut/, `${url}: the job and the detail`);
    assert.match(page, /Test old body, KBX 123A/, `${url}: not from a job, the words given`);
  }
});

test('Record offcuts: from a job first, picked from the jobs that had plates; otherwise where from (client request 2026-12-14)', async () => {
  const siteB = await db('sites').where({ code: 'SITEB' }).first();
  const customerId = job.customer_id;
  const mk = async (number, fields, plateIssued = true) => {
    const [id] = await db('jobs').insert({ number, site_id: hq.id, customer_id: customerId, status: 'in_progress', ...fields });
    if (plateIssued) {
      const [issueId] = await db('material_issues').insert({ number: `ISS-T${number.slice(-4)}`, job_id: id, site_id: fields.site_id ?? hq.id, issued_on: localDay() });
      await db('material_issue_lines').insert({ issue_id: issueId, item_id: plate.id, quantity: 1, stock_qty: 48, unit_cost: 300, value: 14400 });
    }
    return id;
  };
  const daysAgo = (n) => db.raw('NOW() - INTERVAL ? DAY', [n]);
  const ids = {
    done: await mk('JOB-2026-8833', { status: 'completed', completed_at: daysAgo(10) }),
    doneEarlier: await mk('JOB-2026-8834', { status: 'completed', completed_at: daysAgo(20) }),
    old: await mk('JOB-2026-8835', { status: 'completed', completed_at: daysAgo(40) }),
    noPlate: await mk('JOB-2026-8836', {}, false),
    cancelled: await mk('JOB-2026-8837', { status: 'cancelled' }),
    elsewhere: await mk('JOB-2026-8838', { site_id: siteB.id }),
  };
  try {
    const form = (await store.get('/inventory/offcuts/new').expect(200)).text;
    assert.match(form, /name="from"\s+value="job" checked/, 'From a job comes first, chosen');
    const order = ['JOB-2026-8831', 'JOB-2026-8832', 'JOB-2026-8833', 'JOB-2026-8834'].map((n) => form.indexOf(`${n} · `));
    assert.ok(order.every((i) => i > 0), 'running jobs and those completed in the last 30 days are offered');
    assert.ok(Math.max(order[0], order[1]) < order[2] && order[2] < order[3], 'running first; then the latest completed first');
    assert.match(form, /JOB-2026-8833 · Test Offcut Haulier · Completed/);
    for (const n of ['8835', '8836', '8837', '8838']) assert.doesNotMatch(form, new RegExp(`JOB-2026-${n}`), `JOB-2026-${n} is not offered`);

    const base = { item_id: plate.id, length: '2', width: '1', size_unit: 'ft' };
    let res = await post(store, '/inventory/offcuts', { ...base, from: 'job' });
    assert.equal(res.status, 422);
    assert.match(res.text, /Choose the job they came from/);
    res = await post(store, '/inventory/offcuts', { ...base, from: 'job', job_id: ids.elsewhere });
    assert.match(res.text, /JOB-2026-8838 is at another site/);
    res = await post(store, '/inventory/offcuts', { ...base, from: 'job', job_id: ids.cancelled });
    assert.match(res.text, /JOB-2026-8837 was cancelled/);

    res = await post(store, '/inventory/offcuts', { ...base, from: 'job', job_id: ids.done });
    assert.equal(res.status, 302, res.text.slice(0, 300));
    assert.equal(res.headers.location, `/jobs/${ids.done}`, 'back to the job, whose cost went down');
    assert.ok(await db('offcuts').where({ from_job_id: ids.done }).first());

    // A job picked, then "Not from a job": the job is dropped; where from is needed.
    res = await post(store, '/inventory/offcuts', { ...base, from: 'other', job_id: ids.done });
    assert.equal(res.status, 422);
    assert.match(res.text, /Say where they are coming from/);
    res = await post(store, '/inventory/offcuts', { ...base, from: 'other', job_id: ids.done, coming_from: 'Test scrap rack' });
    assert.equal(res.status, 302);
    const o = await db('offcuts').where({ coming_from: 'Test scrap rack' }).first();
    assert.equal(o.from_job_id, null);
    assert.equal(o.source, 'recorded');

    // From the job page (Offcuts back): the job is set, no choice.
    const fixed = (await store.get(`/inventory/offcuts/new?job=${job.id}`).expect(200)).text;
    assert.match(fixed, /name="fixed_job" value="1"/);
    assert.doesNotMatch(fixed, /name="from"/);
  } finally {
    const jobIds = Object.values(ids);
    const offcutIds = await db('offcuts').whereIn('from_job_id', jobIds).pluck('id');
    await db('audit_log').where({ entity: 'offcut' }).whereIn('entity_id', offcutIds).delete();
    await db('audit_log').where({ entity: 'job' }).whereIn('entity_id', jobIds).delete();
    await db('stock_movements').whereIn('job_id', jobIds).delete();
    await db('stock_balances').whereIn('size_key', await db('offcuts').whereIn('id', offcutIds).pluck('number')).delete();
    await db('offcuts').whereIn('id', offcutIds).delete();
    await db('material_issues').whereIn('job_id', jobIds).delete();
    await db('jobs').whereIn('id', jobIds).delete();
  }
});
