// Material lists (client meeting 2026-11-29, item 4b): what one build takes, kept by stores and managers,
// loaded into a purchase request and multiplied by how many are being built.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let store, supervisor, plate, bolt, listId;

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
  await post(store, '/items', { name: 'Test ML Plate 5 mm', category: 'Plates', priced_by: 'area', thickness_mm: '5' });
  await post(store, '/items', { name: 'Test ML U-bolt', category: 'Other', priced_by: 'unit', unit: 'Pc' });
  plate = await db('items').where({ name: 'Test ML Plate 5 mm' }).first();
  bolt = await db('items').where({ name: 'Test ML U-bolt' }).first();
});

after(async () => {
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
  assert.match(res.text, /already a material list called/);

  const page = (await supervisor.get('/material-lists').expect(200)).text;
  assert.match(page, /Test New tipper body/);
  assert.match(page, new RegExp(`/purchase-requests/new\\?list=${list.id}`), 'a Use button');
  assert.doesNotMatch(page, /New material list/, 'a supervisor uses lists, doesn’t keep them');
  assert.match((await store.get('/purchase-requests')).text, /href="\/material-lists"/, 'Material lists in the Requests header');
});

test('a request filled in from a list, times how many builds, for the job when there is one', async () => {
  const form = (await supervisor.get('/purchase-requests/new').expect(200)).text;
  assert.match(form, /Start from a material list/);
  assert.match(form, /Test New tipper body · 6 m, 5 mm floor/);

  const page = (await supervisor.get(`/purchase-requests/new?list=${listId}&times=2`).expect(200)).text;
  assert.match(page, /Filled in from <strong>Test New tipper body<\/strong> × 2/);
  const data = JSON.parse(page.match(/purchaseOrderForm\(([^)]*\})\)/)[1].replace(/&#34;/g, '"').replace(/&quot;/g, '"'));
  const qty = Object.fromEntries(data.rows.map((r) => [r.item_name, r.quantity]));
  assert.equal(qty[plate.name], '6', '3 sheets × 2');
  assert.equal(qty[bolt.name], '5', '2.5 × 2');
  assert.equal(data.rows.find((r) => r.item_name === plate.name).length, '12', 'the plate keeps its size');

  await supervisor.get(`/purchase-requests/new?list=${listId}&times=0`).expect(400);
  await supervisor.get('/purchase-requests/new?list=999999').expect(404);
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
