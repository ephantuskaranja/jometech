// Templates (material lists; client meeting 2026-11-29, item 4b; renamed 30 Nov): what one build takes, kept by stores and managers,
// loaded into a purchase request and multiplied by how many are being built.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let store, supervisor, manager, plate, bolt, listId;

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const lines = (...rows) => ({
  line_item_id: rows.map((r) => String(r.id)), line_item_name: rows.map((r) => r.name), line_quantity: rows.map((r) => r.qty),
  line_length: rows.map((r) => r.length ?? ''), line_width: rows.map((r) => r.width ?? ''), line_size_unit: rows.map(() => 'ft'),
});

before(async () => {
  store = await loginAs(app, await makeUser(71, ['storekeeper']));
  supervisor = await loginAs(app, await makeUser(72, ['supervisor']));
  manager = await loginAs(app, await makeUser(73, ['manager']));
  await post(store, '/items', { name: 'Test ML Plate 5 mm', category: 'Plates', priced_by: 'area', thickness_mm: '5' });
  await post(store, '/items', { name: 'Test ML U-bolt', category: 'Other', priced_by: 'unit', unit: 'Pc' });
  plate = await db('items').where({ name: 'Test ML Plate 5 mm' }).first();
  bolt = await db('items').where({ name: 'Test ML U-bolt' }).first();
});

after(async () => {
  const userIds = await db('users').whereIn('phone', ['+254700000071', '+254700000072', '+254700000073']).pluck('id');
  const requestIds = await db('purchase_requests').whereIn('requested_by', userIds).pluck('id');
  await db('audit_log').where({ entity: 'purchase_request' }).whereIn('entity_id', requestIds).delete();
  await db('purchase_requests').whereIn('id', requestIds).delete();
  const ids = await db('material_lists').where('name', 'like', 'Test %').pluck('id');
  await db('audit_log').where({ entity: 'material_list' }).whereIn('entity_id', ids).delete();
  await db('material_lists').whereIn('id', ids).delete();
  const itemIds = [plate.id, bolt.id];
  await db('audit_log').where({ entity: 'item' }).whereIn('entity_id', itemIds).delete();
  await db('items').whereIn('id', itemIds).delete();
  await cleanup();
});

test('stores keep material lists: a name and the materials for one build', async () => {
  await supervisor.get('/material-lists/new').expect(403);
  let res = await post(store, '/material-lists', { name: '', description: '', ...lines({ id: '', name: '', qty: '' }) });
  assert.equal(res.status, 422);
  assert.match(res.text, /Give it a name/);
  assert.match(res.text, /Add at least one item/);
  assert.doesNotMatch(res.text, /name="line_for"/, 'no “For” on a list');

  res = await post(store, '/material-lists', {
    name: 'Test New tipper body', description: '6 m, 5 mm floor',
    ...lines({ id: plate.id, name: plate.name, qty: '3', length: '12', width: '4' }, { id: bolt.id, name: bolt.name, qty: '2.5' }),
  });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const list = await db('material_lists').where({ name: 'Test New tipper body' }).first();
  listId = list.id;
  assert.equal((await db('material_list_lines').where({ list_id: list.id })).length, 2);

  res = await post(store, '/material-lists', { name: 'Test New tipper body', ...lines({ id: bolt.id, name: bolt.name, qty: '1' }) });
  assert.equal(res.status, 422);
  assert.match(res.text, /already a template called/);

  const page = (await supervisor.get('/material-lists').expect(200)).text;
  assert.match(page, /Test New tipper body/);
  assert.match(page, new RegExp(`/purchase-requests/new\\?list=${list.id}`), 'a Use button');
  assert.doesNotMatch(page, /New template/, 'a supervisor uses templates, doesn’t keep them');
  assert.match((await store.get('/purchase-requests')).text, /href="\/material-lists"/, 'Templates in the header');
});

test('a request filled in from a list, times how many builds, for the job when there is one', async () => {
  const form = (await supervisor.get('/purchase-requests/new').expect(200)).text;
  assert.match(form, /Start from a template/);
  assert.match(form, /Test New tipper body · 6 m, 5 mm floor/);

  const page = (await supervisor.get(`/purchase-requests/new?list=${listId}&times=2`).expect(200)).text;
  const data = JSON.parse(page.match(/purchaseOrderForm\(([^)]*\})\)/)[1].replace(/&#34;/g, '"').replace(/&quot;/g, '"'));
  const qty = Object.fromEntries(data.rows.map((r) => [r.item_name, r.quantity]));
  assert.equal(qty[plate.name], '6', '3 sheets × 2');
  assert.equal(qty[bolt.name], '5', '2.5 × 2');
  assert.equal(data.rows.find((r) => r.item_name === plate.name).length, '12', 'the plate keeps its size');
  assert.ok(data.rows.every((r) => r.tpl === 'Test New tipper body × 2'), 'tagged with its template, so Remove can take it out');

  await supervisor.get(`/purchase-requests/new?list=${listId}&times=0`).expect(400);
  await supervisor.get('/purchase-requests/new?list=999999').expect(404);
});

test('two templates on one request (2 tippers and a bowser); the order combines the same item into one line', async () => {
  const make = async (name, rows) => {
    await post(store, '/material-lists', { name, description: '', ...lines(...rows) });
    return (await db('material_lists').where({ name }).first()).id;
  };
  const tipper = await make('Test Tipper body', [{ id: plate.id, name: plate.name, qty: '3', length: '8', width: '4' }, { id: bolt.id, name: bolt.name, qty: '4' }]);
  const bowser = await make('Test Water bowser', [{ id: plate.id, name: plate.name, qty: '2', length: '8', width: '4' }]);

  // The page adds a template's lines through this, × how many builds, each line saying what it is for.
  const t = (await supervisor.get(`/api/material-lists/${tipper}?times=2`).expect(200)).body;
  assert.equal(t.label, 'Test Tipper body × 2');
  assert.deepEqual(t.rows.map((r) => [r.item_name, r.quantity]), [[plate.name, '6'], [bolt.name, '8']]);
  await supervisor.get(`/api/material-lists/${tipper}?times=0`).expect(400);
  await supervisor.get('/api/material-lists/999999').expect(404);
  const form = (await supervisor.get('/purchase-requests/new').expect(200)).text;
  assert.match(form, /Start from a template/);
  assert.match(form, /Add to the request/);

  // A manager's own request goes straight on to choosing the supplier: the tipper lines × 2 and the bowser's × 1.
  const res = await post(manager, '/purchase-requests', {
    needed_by: '', notes: 'From templates: Test Tipper body × 2, Test Water bowser × 1',
    line_item_id: [plate.id, bolt.id, plate.id].map(String), line_item_name: [plate.name, bolt.name, plate.name],
    line_quantity: ['6', '8', '2'], line_length: ['8', '', '8'], line_width: ['4', '', '4'], line_size_unit: ['ft', 'ft', 'ft'],
    line_for: ['Test Tipper body × 2', 'Test Tipper body × 2', 'Test Water bowser × 1'],
    line_tpl: ['Test Tipper body × 2', 'Test Tipper body × 2', 'Test Water bowser × 1'], line_tpl_id: [tipper, tipper, bowser].map(String),
  });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const request = await db('purchase_requests').orderBy('id', 'desc').first();
  assert.equal(res.headers.location, `/purchase-requests/${request.id}/approve`);
  const asked = await db('purchase_request_lines').where({ request_id: request.id }).orderBy('sort_order');
  assert.equal(asked.length, 3, 'the request keeps a line per build');

  // On the order: the 8 × 4 ft plate once, 8 pieces, for both builds; the bolts as they were.
  await post(store, '/suppliers', { name: 'Test Templates supplier' });
  const supplier = await db('suppliers').where({ name: 'Test Templates supplier' }).first();
  const approved = await post(manager, `/purchase-requests/${request.id}/approve`, {
    supplier_id: supplier.id, line_id: asked.map((l) => l.id), line_supplier: asked.map(() => supplier.id),
    line_quantity: asked.map((l) => Number(l.quantity)), line_price: ['', '', ''], line_left: ['0', '0', '0'],
  });
  assert.equal(approved.status, 302, approved.text);
  const order = await db('purchase_orders').where({ supplier_id: supplier.id }).first();
  const onOrder = await db('purchase_order_lines').where({ order_id: order.id }).orderBy('sort_order');
  assert.deepEqual(onOrder.map((l) => [l.item_id, Number(l.quantity), l.for_text]),
    [[plate.id, 8, 'Test Tipper body × 2, Test Water bowser × 1'], [bolt.id, 8, 'Test Tipper body × 2']]);
  await db('audit_log').where({ entity: 'purchase_order', entity_id: order.id }).delete();
  await db('purchase_orders').where({ id: order.id }).delete();
  await db('audit_log').where({ entity: 'supplier', entity_id: supplier.id }).delete();
  await db('suppliers').where({ id: supplier.id }).delete();
});

test('changing and deleting a list; requests made from it keep their lines', async () => {
  let res = await post(store, `/material-lists/${listId}`, { name: 'Test New tipper body', description: '', ...lines({ id: bolt.id, name: bolt.name, qty: '4' }) });
  assert.equal(res.status, 302);
  assert.equal((await db('material_list_lines').where({ list_id: listId })).length, 1);
  await post(supervisor, `/material-lists/${listId}/delete`).then((r) => assert.equal(r.status, 403));
  res = await post(store, `/material-lists/${listId}/delete`);
  assert.equal(res.status, 302);
  assert.equal(await db('material_lists').where({ id: listId }).first(), undefined);
});

test('a new order starts from a template too', async () => {
  const form = (await store.get('/purchase-orders/new').expect(200)).text;
  assert.match(form, /Start from a template/);
  assert.match(form, /Add to the order/);
  const tipper = (await db('material_lists').where({ name: 'Test Tipper body' }).first()).id; // made above; listId is deleted by now
  const page = (await store.get(`/purchase-orders/new?list=${tipper}&times=2`).expect(200)).text;
  const data = JSON.parse(page.match(/purchaseOrderForm\(([^)]*\})\)/)[1].replace(/&#34;/g, '"').replace(/&quot;/g, '"'));
  assert.equal(data.tplNoun, 'order');
  assert.equal(Object.fromEntries(data.rows.map((r) => [r.item_name, r.quantity]))[plate.name], '6', '3 sheets × 2');
  assert.ok(data.rows.every((r) => r.for === 'Test Tipper body × 2'));
  assert.doesNotMatch(page, /From template:/, 'the order’s notes are printed for the supplier');
  await store.get(`/purchase-orders/new?list=${tipper}&times=0`).expect(400);
});
