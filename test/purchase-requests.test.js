import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { localDay } from '../src/core/dates.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let store, manager, supervisor, supervisor2, technician, plate4, bolt, paint, mabati, kamau;

before(async () => {
  store = await loginAs(app, await makeUser(55, ['storekeeper']));
  manager = await loginAs(app, await makeUser(56, ['manager']));
  supervisor = await loginAs(app, await makeUser(57, ['supervisor']));
  supervisor2 = await loginAs(app, await makeUser(58, ['supervisor']));
  technician = await loginAs(app, await makeUser(59, ['technician']));
  await post(store, '/items', { name: 'Test PR Plate 4 mm', category: 'Plates', priced_by: 'area', thickness_mm: '4' });
  await post(store, '/items', { name: 'Test PR U-bolt', category: 'Other', priced_by: 'unit', unit: 'Pc' });
  plate4 = await db('items').where({ name: 'Test PR Plate 4 mm' }).first();
  bolt = await db('items').where({ name: 'Test PR U-bolt' }).first();
  await post(store, '/items', { name: 'Test PR Paint', category: 'Other', priced_by: 'unit', unit: 'Litre' });
  paint = await db('items').where({ name: 'Test PR Paint' }).first();
  for (const name of ['Test PR Mabati', 'Test PR Kamau']) await post(store, '/suppliers', { name });
  mabati = await db('suppliers').where({ name: 'Test PR Mabati' }).first();
  kamau = await db('suppliers').where({ name: 'Test PR Kamau' }).first();
});

after(async () => {
  const userIds = await db('users').where('phone', 'like', '+25470000%').pluck('id');
  const requestIds = await db('purchase_requests').whereIn('requested_by', userIds).pluck('id');
  await db('audit_log').where({ entity: 'purchase_request' }).whereIn('entity_id', requestIds).delete();
  await db('purchase_requests').whereIn('id', requestIds).delete();
  const orderIds = await db('purchase_orders').whereIn('supplier_id', [mabati.id, kamau.id]).pluck('id');
  await db('audit_log').where({ entity: 'purchase_order' }).whereIn('entity_id', orderIds).delete();
  await db('purchase_orders').whereIn('id', orderIds).delete();
  await db('audit_log').where({ entity: 'supplier' }).whereIn('entity_id', [mabati.id, kamau.id]).delete();
  await db('suppliers').whereIn('id', [mabati.id, kamau.id]).delete();
  const itemIds = [plate4.id, bolt.id, paint.id];
  await db('audit_log').where({ entity: 'item' }).whereIn('entity_id', itemIds).delete();
  await db('items').whereIn('id', itemIds).delete();
  await cleanup();
});

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const idOf = (location) => Number(location.split('/')[2]);
const line = (item, extra = {}) => ({ item_id: item.id, item_name: item.name, quantity: '', length: '', width: '', size_unit: 'ft', for: '', ...extra });
const lines = (...rows) => Object.fromEntries(['item_id', 'item_name', 'quantity', 'length', 'width', 'size_unit', 'for'].map((k) => [`line_${k}`, rows.map((r) => r[k])]));
const get = (id) => db('purchase_requests').where({ id }).first();

async function ask(agent, ...rows) {
  const res = await post(agent, '/purchase-requests', { needed_by: '', notes: '', ...lines(...rows) });
  assert.equal(res.status, 302, res.text);
  return idOf(res.headers.location);
}

const linesOf = (id) => db('purchase_request_lines').where({ request_id: id }).orderBy('sort_order');
const orderOf = (id) => db('purchase_orders').where({ id }).first();
const orderLines = (id) => db('purchase_order_lines').where({ order_id: id }).orderBy('sort_order');

/** Approves as the page sends it: `main` for every item, except where `changes` (by place in the list) says otherwise. */
async function approve(id, main, changes = {}, { join = [], by = manager } = {}) {
  const waiting = (await linesOf(id)).filter((l) => !l.order_id && !l.left_out);
  const rows = waiting.map((l, i) => ({ id: l.id, supplier: main?.id ?? '', quantity: Number(l.quantity), price: '', left: '0', ...changes[i] }));
  return post(by, `/purchase-requests/${id}/approve`, {
    supplier_id: main?.id ?? '', join,
    ...Object.fromEntries(['id', 'supplier', 'quantity', 'price', 'left'].map((k) => [`line_${k}`, rows.map((r) => r[k])])),
  });
}

test('who can ask, and who can see requests', async () => {
  await supervisor.get('/purchase-requests').expect(200);
  await supervisor.get('/purchase-requests/new').expect(200);
  await store.get('/purchase-requests/new').expect(200);
  await technician.get('/purchase-requests').expect(403);
  const page = await supervisor.get('/').expect(200);
  assert.match(page.text, /class="jt-nav-link[^"]*" href="\/purchasing"/, 'the menu has Purchasing');
  assert.match(page.text, /Ask for materials/, 'a quick button on the dashboard');
});

test('a request needs materials, and a needed-by date that hasn’t passed', async () => {
  let res = await post(supervisor, '/purchase-requests', { needed_by: '', ...lines(line({ id: '', name: '' })) });
  assert.equal(res.status, 422);
  assert.match(res.text, /Add at least one item/);
  res = await post(supervisor, '/purchase-requests', { needed_by: '2020-01-01', ...lines(line(bolt, { quantity: '2' })) });
  assert.equal(res.status, 422);
  assert.match(res.text, /That date has passed/);
  res = await post(supervisor, '/purchase-requests', lines(line(plate4, { quantity: '6' })));
  assert.equal(res.status, 422);
  assert.match(res.text, /length and width/);
});

test('a supervisor asks; it waits for a manager, who may decline it', async () => {
  const first = await ask(supervisor, line(plate4, { quantity: '6', length: '8', width: '4', for: 'Trailer' }), line(bolt, { quantity: '12' }));
  let r = await get(first);
  assert.equal(r.status, 'pending');
  assert.match(r.number, /^PR-\d{4}-\d{4,}$/);
  const saved = await db('purchase_request_lines').where({ request_id: first }).orderBy('sort_order');
  assert.equal(saved.length, 2);
  assert.equal(Number(saved[0].area_sq_ft), 32);
  assert.equal(saved[0].for_text, 'Trailer');

  // No prices on a request.
  const page = await supervisor.get(`/purchase-requests/${first}`).expect(200);
  assert.match(page.text, /Waiting for a manager to choose the supplier and approve/);
  assert.doesNotMatch(page.text, /name="line_price"/);
  assert.doesNotMatch((await supervisor.get('/purchase-requests/new')).text, /name="line_price"/);

  // The manager sees it on the dashboard.
  assert.match((await manager.get('/').expect(200)).text, new RegExp(`${r.number}`));

  await supervisor.get(`/purchase-requests/${first}/approve`).expect(403);
  assert.equal((await approve(first, mabati, {}, { by: supervisor })).status, 403);
  assert.equal((await approve(first, mabati, {}, { by: store })).status, 403, 'stores order, a manager approves');

  const second = await ask(supervisor, line(bolt, { quantity: '4' }));
  await post(manager, `/purchase-requests/${second}/decline`, { reason: '' });
  assert.equal((await get(second)).status, 'pending', 'declining needs a reason');
  await post(manager, `/purchase-requests/${second}/decline`, { reason: 'Use the ones in stock' });
  r = await get(second);
  assert.equal(r.status, 'declined');
  assert.equal(r.reason, 'Use the ones in stock');
});

test('only whoever asked, or stores, can change or cancel a request', async () => {
  const id = await ask(supervisor, line(bolt, { quantity: '1' }));
  await supervisor2.get(`/purchase-requests/${id}/edit`).expect(403);
  assert.equal((await post(supervisor2, `/purchase-requests/${id}/cancel`, { reason: 'Not mine' })).status, 403);

  const res = await post(supervisor, `/purchase-requests/${id}`, { needed_by: localDay(), notes: 'Urgent', ...lines(line(bolt, { quantity: '3' })) });
  assert.equal(res.status, 302, res.text);
  assert.equal(Number((await db('purchase_request_lines').where({ request_id: id }).first()).quantity), 3);

  await post(store, `/purchase-requests/${id}/cancel`, { reason: 'Found some in the other store' });
  assert.equal((await get(id)).status, 'cancelled');
});

test('a manager’s own request goes straight on to choosing the supplier', async () => {
  const res = await post(manager, '/purchase-requests', { needed_by: '', notes: '', ...lines(line(bolt, { quantity: '2' })) });
  const id = idOf(res.headers.location);
  assert.equal(res.headers.location, `/purchase-requests/${id}/approve`);
  assert.equal((await get(id)).status, 'pending');
  const page = (await manager.get(res.headers.location).expect(200)).text;
  assert.match(page, /Every item below takes this supplier/);
  await post(manager, `/purchase-requests/${id}/cancel`, { reason: 'Only a test' });
});

let first; // Mabati: plates and paint; Kamau: U-bolts
test('approving makes one approved order per supplier, with the manager’s quantities and prices', async () => {
  first = await ask(supervisor, line(plate4, { quantity: '6', length: '8', width: '4', for: 'Trailer' }), line(bolt, { quantity: '12' }), line(paint, { quantity: '4' }));
  const res = await approve(first, mabati, { 0: { price: '1,000' }, 1: { supplier: kamau.id, quantity: '8' } });
  assert.equal(res.status, 302, res.text);

  const [plates, bolts, litres] = await linesOf(first);
  assert.equal(plates.order_id, litres.order_id, 'same supplier, same order');
  assert.notEqual(plates.order_id, bolts.order_id);
  const toMabati = await orderOf(plates.order_id);
  const toKamau = await orderOf(bolts.order_id);
  assert.deepEqual([toMabati.supplier_id, toMabati.status, Number(toMabati.total)], [mabati.id, 'approved', 192_000], '6 × 32 sq ft × 1,000');
  assert.deepEqual([toKamau.supplier_id, toKamau.status, toKamau.total], [kamau.id, 'approved', null]);
  assert.ok(toMabati.approved_by);
  assert.equal(Number((await orderLines(toKamau.id))[0].quantity), 8, 'the manager ordered fewer');
  assert.equal((await get(first)).status, 'ordered');

  // Whoever asked sees where each item is, without the suppliers; stores see the request on the order, and what to send.
  const page = (await supervisor.get(`/purchase-requests/${first}`).expect(200)).text;
  assert.match(page, new RegExp(`${toMabati.number}[\\s\\S]*${toKamau.number}`));
  assert.doesNotMatch(page, /Test PR Mabati/);
  assert.match(page, /Test PR U-bolt 12 → 8/, 'the history says what was changed');
  assert.match((await store.get(`/purchase-orders/${toMabati.id}`).expect(200)).text, /Asked for in/);
  assert.match((await store.get('/').expect(200)).text, new RegExp(`approved orders? to send[\\s\\S]*${toMabati.number}`));
  assert.match((await store.get('/purchase-requests?show=ordered').expect(200)).text, new RegExp(`${toMabati.number}, ${toKamau.number}`));

  // Approved once only, and no longer theirs to change.
  assert.equal((await approve(first, mabati)).status, 409);
  await supervisor.get(`/purchase-requests/${first}/edit`).expect(409);
});

test('nothing is approved until every item has a supplier and a right quantity', async () => {
  const id = await ask(supervisor, line(plate4, { quantity: '2', length: '8', width: '4' }), line(bolt, { quantity: '3' }));
  let res = await approve(id, null);
  assert.equal(res.status, 422);
  assert.match(res.text, /Choose the supplier/);
  res = await approve(id, mabati, { 0: { quantity: '1.5' } });
  assert.equal(res.status, 422);
  assert.match(res.text, /whole pieces/);
  for (const bad of [{ quantity: '0' }, { quantity: 'x' }, { price: '-5' }, { price: '1.234' }]) assert.equal((await approve(id, mabati, { 1: bad })).status, 422, JSON.stringify(bad));
  res = await approve(id, mabati, { 0: { left: '1' }, 1: { left: '1' } });
  assert.equal(res.status, 409);
  assert.match(res.text, /Decline the request instead/);

  // The page keeps what was typed, and remembers who an item was last bought from.
  res = await approve(id, mabati, { 0: { quantity: '1.5' }, 1: { supplier: kamau.id, price: '350' } });
  assert.match(res.text, /350/);
  assert.match(res.text, /Test PR Kamau/);
  assert.equal((await get(id)).status, 'pending');
  assert.equal((await linesOf(id)).filter((l) => l.order_id).length, 0);

  // Changed by whoever asked while the manager was choosing.
  const before = await linesOf(id);
  await post(supervisor, `/purchase-requests/${id}`, { needed_by: '', notes: '', ...lines(line(bolt, { quantity: '9' })) });
  res = await post(manager, `/purchase-requests/${id}/approve`, {
    supplier_id: mabati.id, line_id: before.map((l) => l.id), line_supplier: [mabati.id, mabati.id], line_quantity: ['2', '3'], line_price: ['', ''], line_left: ['0', '0'],
  });
  assert.equal(res.status, 409);
  assert.match(res.text, /was changed while you were choosing/);
  await post(supervisor, `/purchase-requests/${id}/cancel`, { reason: 'Only a test' });
});

test('items join the supplier’s order while it is not sent yet; the same item adds to its line', async () => {
  const order = await db('purchase_orders').where({ supplier_id: mabati.id, status: 'approved' }).first();
  const id = await ask(supervisor2, line(paint, { quantity: '3' }), line(bolt, { quantity: '5' }));
  const page = (await manager.get(`/purchase-requests/${id}/approve`).expect(200)).text;
  assert.match(page, new RegExp(order.number), 'the page knows of the order not sent yet');
  assert.match(page, /Test PR Kamau \(SUP-/, 'who the U-bolts were last bought from');

  const res = await approve(id, mabati, {}, { join: [order.id] });
  assert.equal(res.status, 302, res.text);
  const got = await orderLines(order.id);
  assert.deepEqual(got.map((l) => [l.item_id, Number(l.quantity)]), [[plate4.id, 6], [paint.id, 7], [bolt.id, 5]]);
  assert.equal(Number((await orderOf(order.id)).total), 192_000);
  const both = (await store.get(`/purchase-orders/${order.id}`).expect(200)).text;
  assert.ok([await get(first), await get(id)].every((r) => both.includes(r.number)), 'the order lists both requests');

  // A separate order when asked for (no join), and a new one once the first is sent, even if the page still said join.
  const apart = await ask(supervisor, line(paint, { quantity: '1' }));
  await approve(apart, mabati);
  assert.notEqual((await linesOf(apart))[0].order_id, order.id);
  await post(store, `/purchase-orders/${order.id}/send`);
  const later = await ask(supervisor, line(paint, { quantity: '2' }));
  await approve(later, mabati, {}, { join: [order.id] });
  const newer = (await linesOf(later))[0].order_id;
  assert.notEqual(newer, order.id);
  assert.equal((await orderLines(order.id)).length, 3, 'the order with the supplier is untouched');

  // Another supplier's order can't be joined by mistake.
  const other = await ask(supervisor, line(bolt, { quantity: '1' }));
  await approve(other, kamau, {}, { join: [newer] });
  assert.equal((await orderOf((await linesOf(other))[0].order_id)).supplier_id, kamau.id);
});

test('a cancelled order sends only its own items back for a supplier', async () => {
  const id = await ask(supervisor, line(plate4, { quantity: '1', length: '8', width: '4' }), line(bolt, { quantity: '2' }), line(paint, { quantity: '1' }));
  await approve(id, mabati, { 1: { supplier: kamau.id }, 2: { left: '1' } });
  const [plates, bolts, left] = await linesOf(id);
  assert.ok(left.left_out && !left.order_id);
  assert.match((await supervisor.get(`/purchase-requests/${id}`)).text, /Left out/);

  await post(store, `/purchase-orders/${bolts.order_id}/cancel`, { reason: 'Supplier has none' });
  assert.equal((await get(id)).status, 'pending');
  const after = await linesOf(id);
  assert.deepEqual(after.map((l) => l.order_id), [plates.order_id, null, null]);
  const page = (await manager.get(`/purchase-requests/${id}`).expect(200)).text;
  assert.match(page, /Part ordered/);
  await supervisor.get(`/purchase-requests/${id}/edit`).expect(409);

  // Only the U-bolts are chosen for again; or the rest is declined, and what is ordered stays.
  const again = (await manager.get(`/purchase-requests/${id}/approve`).expect(200)).text;
  assert.doesNotMatch(again, /Test PR Plate 4 mm/);
  await post(manager, `/purchase-requests/${id}/decline`, { reason: 'Enough in stock' });
  const r = await get(id);
  assert.deepEqual([r.status, r.reason], ['ordered', 'Enough in stock']);
  assert.ok((await linesOf(id))[1].left_out);

  // Cancelling the other order too brings the request back with that item only.
  await post(store, `/purchase-orders/${plates.order_id}/cancel`, { reason: 'Not needed now' });
  assert.equal((await get(id)).status, 'pending');
  assert.equal((await approve(id, kamau)).status, 302);
  assert.equal((await orderLines((await linesOf(id))[0].order_id)).length, 1);
});
