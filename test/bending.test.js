// Bending runs (client meeting 2026-11-29): sheets out to the bending area and back as bent parts (for a job
// or for stock), offcuts and waste, with the bender's charge. Parts cost = sheets + charge - offcuts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let store, technician, plate, job, hq, sheetBalance, categoryExisted;

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const num = Number;
const runOf = (location) => Number(location.split('/').pop());
const itemNow = () => db('items').where({ id: plate.id }).first();

before(async () => {
  hq = await db('sites').where({ code: 'HQ' }).first();
  categoryExisted = Boolean(await db('item_categories').where({ name: 'Bent parts' }).first('id'));
  store = await loginAs(app, await makeUser(27, ['storekeeper']));
  technician = await loginAs(app, await makeUser(28, ['technician']));
  await post(store, '/items', { name: 'Test Bend Plate 3 mm', category: 'Plates', priced_by: 'area', thickness_mm: '3' });
  plate = await db('items').where({ name: 'Test Bend Plate 3 mm' }).first();
  // Six 12 x 4 ft sheets at KES 300 per sq ft: KES 14,400 each.
  const res = await post(store, '/inventory/opening', { line_item_id: [plate.id], line_item_name: [plate.name], line_quantity: ['6'], line_price: ['300'], line_length: ['12'], line_width: ['4'], line_size_unit: ['ft'] });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  sheetBalance = await db('stock_balances').where({ item_id: plate.id, site_id: hq.id, size_key: '12x4ft' }).first();
  const [customerId] = await db('customers').insert({ number: 'CUS-T827', name: 'Test Bend Haulier', phone: '+254700000827', category: 'individual' });
  const [jobId] = await db('jobs').insert({ number: 'JOB-2026-8827', site_id: hq.id, customer_id: customerId, status: 'in_progress', materials_allowed_at: db.fn.now(), materials_allowed_reason: 'Test' });
  job = await db('jobs').where({ id: jobId }).first();
});

after(async () => {
  const runIds = await db('bending_runs').where({ site_id: hq.id }).whereIn('id', db('bending_run_sheets').where({ item_id: plate.id }).select('run_id')).pluck('id');
  const partItemIds = await db('bending_run_parts').whereIn('run_id', runIds).whereNotNull('item_id').pluck('item_id');
  const itemIds = [plate.id, ...partItemIds];
  const offcutIds = await db('offcuts').whereIn('item_id', itemIds).pluck('id');
  await db('audit_log').where({ entity: 'offcut' }).whereIn('entity_id', offcutIds).delete();
  await db('offcuts').whereIn('id', offcutIds).delete();
  await db('audit_log').where({ entity: 'bending_run' }).whereIn('entity_id', runIds).delete();
  await db('stock_movements').whereIn('item_id', itemIds).delete();
  await db('bending_runs').whereIn('id', runIds).delete(); // sheets and parts go with them
  await db('stock_balances').whereIn('item_id', itemIds).delete();
  await db('audit_log').where({ entity: 'item' }).whereIn('entity_id', itemIds).delete();
  await db('items').whereIn('id', itemIds).delete();
  if (!categoryExisted) await db('item_categories').where({ name: 'Bent parts' }).delete();
  await cleanup();
});

test('sheets go to bending for a job: out of stock, and the job carries their value meanwhile', async () => {
  assert.equal((await post(technician, '/inventory/bending', { purpose: 'job', job_id: job.id, bender: 'X', sheet_balance_id: [sheetBalance.id], sheet_quantity: ['1'] })).status, 403);
  let res = await post(store, '/inventory/bending', { purpose: 'job', job_id: '', bender: 'Mabati Benders', sheet_balance_id: [''], sheet_quantity: [''] });
  assert.equal(res.status, 422);
  assert.match(res.text, /Choose the job it is for/);
  assert.match(res.text, /Choose the sheets going to bending/);

  const before = await itemNow();
  res = await post(store, '/inventory/bending', { purpose: 'job', job_id: job.id, bender: 'Mabati Benders', notes: 'tipper sides', sheet_balance_id: [String(sheetBalance.id), ''], sheet_quantity: ['2', ''] });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const run = await db('bending_runs').where({ id: runOf(res.headers.location) }).first();
  assert.match(run.number, /^BND-\d{4}-\d{4}$/);
  assert.equal(run.status, 'at_bending');
  assert.equal(num(run.sheets_value), 28800);
  assert.equal(num((await db('stock_balances').where({ id: sheetBalance.id }).first()).quantity), 4);
  assert.equal(num((await itemNow()).on_hand_qty), num(before.on_hand_qty) - 96);

  const page = (await store.get(`/jobs/${job.id}`)).text;
  assert.match(page, new RegExp(`${run.number}[\\s\\S]{0,200}at bending: sheets`));
  assert.match(page, /KES 28,800\.00/);
  assert.match((await store.get('/inventory/bending')).text, new RegExp(run.number));
});

test('it comes back: bent parts to the job, offcuts into stock from the run, waste and the bender’s charge', async () => {
  const run = await db('bending_runs').where({ job_id: job.id }).first();
  let res = await post(store, `/inventory/bending/${run.id}/return`, { part_description: [''], part_quantity: [''], part_item_id: [''] });
  assert.equal(res.status, 422);
  assert.match(res.text, /at least one bent part/);

  res = await post(store, `/inventory/bending/${run.id}/return`, {
    part_item_id: ['', ''], part_description: ['Tipper side panel', ''], part_quantity: ['2', ''],
    offcut_item_id: [String(plate.id), ''], offcut_length: ['4', ''], offcut_width: ['2', ''], offcut_unit: ['ft', 'ft'], offcut_count: ['1', ''],
    waste_sq_ft: '10', bending_charge: '3,000',
  });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const back = await db('bending_runs').where({ id: run.id }).first();
  assert.equal(back.status, 'returned');
  assert.equal(num(back.offcuts_value), 2400, '8 sq ft × KES 300');
  assert.equal(num(back.parts_value), 29400, '28,800 + 3,000 − 2,400');
  assert.equal(num(back.waste_sq_ft), 10);
  const offcut = await db('offcuts').where({ bending_run_id: run.id }).first();
  assert.equal(offcut.source, 'bending');
  assert.equal(offcut.from_job_id, null, 'the job is credited through the run, not twice');

  const page = (await store.get(`/jobs/${job.id}`)).text;
  assert.match(page, /back: bent parts/);
  assert.match(page, /KES 29,400\.00/, 'the job carries the bent parts’ cost');
  const runPage = (await store.get(`/inventory/bending/${run.id}`)).text;
  assert.match(runPage, /Tipper side panel/);
  assert.match(runPage, new RegExp(offcut.number));
  assert.match(runPage, /Waste:<\/span> 10 sq ft/);
  assert.match((await store.get('/inventory/offcuts')).text, new RegExp(`/inventory/bending/${run.id}`), 'the offcut shows the run it came from');
});

test('a run for stock: bent parts go into stock under Bent parts, at the run’s cost per piece', async () => {
  let res = await post(store, '/inventory/bending', { purpose: 'stock', bender: 'Own bending area', sheet_balance_id: [String(sheetBalance.id)], sheet_quantity: ['1'] });
  const id = runOf(res.headers.location);
  res = await post(store, `/inventory/bending/${id}/return`, { part_item_id: [''], part_description: ['Test Bent channel 3 mm 6 m'], part_quantity: ['4'], waste_sq_ft: '', bending_charge: '' });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const part = await db('items as i').join('item_categories as c', 'c.id', 'i.category_id').where('i.name', 'Test Bent channel 3 mm 6 m').first('i.*', 'c.name as category');
  assert.equal(part.category, 'Bent parts');
  assert.equal(num(part.on_hand_qty), 4);
  assert.equal(num(part.stock_value), 14400);
  assert.equal(num(part.avg_cost), 3600, 'one sheet’s cost over 4 pieces');
  assert.equal(num((await db('stock_balances').where({ item_id: part.id, site_id: hq.id }).first()).quantity), 4);
});

test('a run sent by mistake is cancelled, with a reason: its sheets come back', async () => {
  const before = num((await db('stock_balances').where({ id: sheetBalance.id }).first()).quantity);
  let res = await post(store, '/inventory/bending', { purpose: 'stock', bender: 'Own bending area', sheet_balance_id: [String(sheetBalance.id)], sheet_quantity: ['1'] });
  const id = runOf(res.headers.location);
  assert.equal(num((await db('stock_balances').where({ id: sheetBalance.id }).first()).quantity), before - 1);
  await post(store, `/inventory/bending/${id}/cancel`, { reason: '' });
  assert.equal((await db('bending_runs').where({ id }).first()).status, 'at_bending', 'a reason is needed');
  await post(store, `/inventory/bending/${id}/cancel`, { reason: 'Wrong plate' });
  assert.equal((await db('bending_runs').where({ id }).first()).status, 'cancelled');
  assert.equal(num((await db('stock_balances').where({ id: sheetBalance.id }).first()).quantity), before);
});

test('reports: Stock value shows offcuts in stock and sheets at bending; Offcuts & bending shows runs, waste and offcuts', async () => {
  const manager = await loginAs(app, await makeUser(29, ['manager']));
  const run = await db('bending_runs').where({ job_id: job.id }).first();
  const offcut = await db('offcuts').where({ bending_run_id: run.id }).first();

  // One more out at bending, for the Stock value report.
  const res = await post(store, '/inventory/bending', { purpose: 'stock', bender: 'Own bending area', sheet_balance_id: [String(sheetBalance.id)], sheet_quantity: ['1'] });
  const out = await db('bending_runs').where({ id: runOf(res.headers.location) }).first();

  const stock = (await manager.get('/reports/stock-value').expect(200)).text;
  assert.match(stock, /Offcuts in stock/);
  assert.match(stock, new RegExp(offcut.number));
  assert.match(stock, /Sheets at bending/);
  assert.match(stock, new RegExp(out.number));
  assert.match(stock, /href="\/reports\/offcuts-bending"/);

  const report = (await manager.get('/reports/offcuts-bending').expect(200)).text;
  assert.match(report, /Offcuts &amp; bending/);
  assert.match(report, new RegExp(run.number));
  assert.match(report, /Waste per job/);
  assert.match(report, /JOB-2026-8827/);
  assert.match(report, /10\.42/, '10 sq ft of 96 sq ft bent');
  await manager.get('/reports/offcuts-bending.xlsx').expect(200);
  await store.get('/reports/offcuts-bending').expect(403);
  assert.match((await manager.get('/inventory/offcuts').expect(200)).text, /href="\/reports\/offcuts-bending"/);
});
