import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, csrfFrom, cleanup, checkedInVehicle } from './helpers.js';

const app = createApp();
let hqStore, bStore, manager, hqGate, bGate, hq, siteB, plate, bolt;

before(async () => {
  hq = await db('sites').where({ code: 'HQ' }).first();
  siteB = await db('sites').where({ code: 'SITEB' }).first();
  hqStore = await loginAs(app, await makeUser(54, ['storekeeper']));
  bStore = await loginAs(app, await makeUser(59, ['storekeeper'], { siteIds: [siteB.id] }));
  manager = await loginAs(app, await makeUser(60, ['manager']));
  hqGate = await loginAs(app, await makeUser(2, ['gate']));
  bGate = await loginAs(app, await makeUser(3, ['gate'], { siteIds: [siteB.id] }));
  await post(hqStore, '/items', { name: 'Test Trf Plate 6 mm', category: 'Plates', priced_by: 'area', thickness_mm: '6' });
  await post(hqStore, '/items', { name: 'Test Trf Bolt', category: 'Other', priced_by: 'unit', unit: 'Pc' });
  [plate, bolt] = await Promise.all(['Test Trf Plate 6 mm', 'Test Trf Bolt'].map((name) => db('items').where({ name }).first()));
  // At HQ: 10 bolts at 50, 3 sheets of 12 × 4 ft at 400 per sq ft.
  await post(hqStore, '/inventory/opening', {
    line_item_id: [bolt.id, plate.id], line_item_name: [bolt.name, plate.name], line_quantity: ['10', '3'],
    line_length: ['', '12'], line_width: ['', '4'], line_size_unit: ['ft', 'ft'], line_price: ['50', '400'],
  });
});

after(async () => {
  // The trip test's vehicle, its trips and their history.
  const vehicleIds = await db('company_vehicles').where({ reg_no: 'TRF 901T' }).pluck('id');
  const tripIds = await db('trips').whereIn('vehicle_id', vehicleIds).pluck('id');
  await db('audit_log').where({ entity: 'trip' }).whereIn('entity_id', tripIds).delete();
  await db('stock_transfers').whereIn('trip_id', tripIds).update({ trip_id: null });
  await db('trips').whereIn('id', tripIds).delete();
  await db('company_vehicles').whereIn('id', vehicleIds).delete();
  // The customer's vehicles sent to Site B (their check-ins take the moves with them).
  const customerIds = await db('customers').where({ number: 'CUS-T871' }).pluck('id');
  const checkinIds = await db('checkins').whereIn('customer_id', customerIds).pluck('id');
  await db('stock_transfers').whereIn('movement_id', db('vehicle_movements').whereIn('checkin_id', checkinIds).select('id')).update({ movement_id: null });
  await db('audit_log').where({ entity: 'checkin' }).whereIn('entity_id', checkinIds).delete();
  await db('checkins').whereIn('id', checkinIds).delete();
  await db('vehicles').whereIn('customer_id', customerIds).delete();
  await db('customers').whereIn('id', customerIds).delete();
  const itemIds = await db('items').where('name', 'like', 'Test Trf %').pluck('id');
  const trfIds = await db('stock_transfer_lines').whereIn('item_id', itemIds).distinct().pluck('transfer_id');
  const adjIds = await db('stock_adjustment_lines').whereIn('item_id', itemIds).distinct().pluck('adjustment_id');
  await db('audit_log').where({ entity: 'stock_transfer' }).whereIn('entity_id', trfIds).delete();
  await db('audit_log').where({ entity: 'stock_adjustment' }).whereIn('entity_id', adjIds).delete();
  await db('stock_movements').whereIn('item_id', itemIds).update({ reverses_id: null });
  await db('stock_movements').whereIn('item_id', itemIds).delete();
  await db('stock_transfers').whereIn('id', trfIds).update({ adjustment_id: null });
  await db('stock_adjustments').whereIn('id', adjIds).delete();
  await db('stock_transfers').whereIn('id', trfIds).delete();
  await db('stock_balances').whereIn('item_id', itemIds).delete();
  await db('audit_log').where({ entity: 'item' }).whereIn('entity_id', itemIds).delete();
  await db('items').whereIn('id', itemIds).delete();
  await cleanup();
});

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const balanceRow = (site, itemId, sizeKey = '') => db('stock_balances').where({ site_id: site.id, item_id: itemId, size_key: sizeKey }).first();
const balance = async (site, itemId, sizeKey = '') => Number((await balanceRow(site, itemId, sizeKey))?.quantity ?? 0);
const latest = () => db('stock_transfers').where({ from_site_id: hq.id }).orderBy('id', 'desc').first();
const linesOf = (id) => db('stock_transfer_lines').where({ transfer_id: id }).orderBy('id');
/** Both gates: out at HQ, in at Site B. */
async function throughGates(id) {
  await post(hqGate, `/gate/transfers/${id}/out`);
  await post(bGate, `/gate/transfers/${id}/in`, { note: 'Test Driver, KAA 001A' });
}

/** Lines picked from HQ's stock: [[itemId, sizeKey, qty], …]. */
async function send(agent, toSite, picks, extra = {}) {
  const rows = await Promise.all(picks.map(async ([itemId, key, qty]) => ({ id: (await balanceRow(hq, itemId, key))?.id ?? '', qty })));
  return post(agent, '/inventory/transfers', {
    to_site_id: toSite.id, travel: 'other', carried_by: 'Test Driver', ...extra,
    line_balance_id: rows.map((r) => r.id), line_label: rows.map(() => 'x'), line_quantity: rows.map((r) => String(r.qty)),
  });
}

test('sending takes stock off this site at once; the item’s total and value don’t change', async () => {
  const before = await db('items').where({ id: bolt.id }).first();
  const res = await send(hqStore, siteB, [[bolt.id, '', 4], [plate.id, '12x4ft', 2]]);
  assert.equal(res.status, 302, res.text);
  const t = await latest();
  assert.equal(t.status, 'in_transit');
  assert.equal(t.carried_by, 'Test Driver');
  assert.equal(await balance(hq, bolt.id), 6);
  assert.equal(await balance(hq, plate.id, '12x4ft'), 1);
  const after = await db('items').where({ id: bolt.id }).first();
  assert.equal(Number(after.on_hand_qty), Number(before.on_hand_qty), 'in transit still counts');
  assert.equal(Number(after.stock_value), Number(before.stock_value));
  const out = await db('stock_movements').where({ transfer_id: t.id, item_id: bolt.id }).first();
  assert.equal(out.type, 'transfer_out');
  assert.equal(Number(out.quantity), -4);
});

test('can’t send more than is here, half a plate, or to the same site', async () => {
  let res = await send(hqStore, siteB, [[bolt.id, '', 7]]);
  assert.equal(res.status, 422);
  assert.match(res.text, /only 6 here/);
  res = await send(hqStore, siteB, [[plate.id, '12x4ft', 0.5]]);
  assert.match(res.text, /plates go as whole pieces/);
  res = await send(hqStore, hq, [[bolt.id, '', 1]]);
  assert.match(res.text, /Choose the site it is going to/);
});

test('only the receiving site receives; everything arriving lands in its stock', async () => {
  const t = await db('stock_transfers').where({ from_site_id: hq.id, status: 'in_transit' }).orderBy('id').first();
  const lines = await linesOf(t.id);
  const all = Object.fromEntries(lines.map((l) => [`received_${l.id}`, String(Number(l.quantity))]));
  assert.equal((await post(hqStore, `/inventory/transfers/${t.id}/receive`, all)).status, 403, 'the sender can’t receive it');

  // The gates come first: stores can't receive it until it has left HQ's gate and arrived at Site B's.
  await post(bStore, `/inventory/transfers/${t.id}/receive`, all);
  assert.match((await bStore.get(`/inventory/transfers/${t.id}`)).text, /hasn’t been logged in at the gate yet/);
  await post(bGate, `/gate/transfers/${t.id}/in`);
  assert.match((await bGate.get('/goods-received/gate')).text, /hasn’t left the other site’s gate yet/, 'can’t arrive before it leaves');
  assert.match((await hqGate.get('/goods-received/gate')).text, new RegExp(t.number), 'on HQ’s gate list to let out');
  await throughGates(t.id);
  const logged = await db('stock_transfers').where({ id: t.id }).first();
  assert.ok(logged.gate_out_at && logged.gate_in_at);
  assert.equal(logged.gate_in_note, 'Test Driver, KAA 001A');

  assert.match((await bStore.get('/inventory/transfers')).text, new RegExp(t.number), 'on Site B’s “to receive” list');
  const found = (await bStore.get(`/inventory/transfers?q=${t.number}`)).text;
  assert.match(found, /1 found/, 'found by its number');
  assert.match(found, new RegExp(`>${t.number}</a>`));
  const res = await post(bStore, `/inventory/transfers/${t.id}/receive`, all);
  assert.equal(res.status, 302);
  const done = await db('stock_transfers').where({ id: t.id }).first();
  assert.equal(done.status, 'received');
  assert.equal(done.adjustment_id, null);
  assert.equal(await balance(siteB, bolt.id), 4);
  assert.equal(await balance(siteB, plate.id, '12x4ft'), 2);
});

test('fewer arrived: the shortfall becomes a “lost” adjustment at the receiving site, for approval', async () => {
  await send(hqStore, siteB, [[bolt.id, '', 3]]);
  const t = await latest();
  await throughGates(t.id);
  const [line] = await linesOf(t.id);
  let res = await post(bStore, `/inventory/transfers/${t.id}/receive`, { [`received_${line.id}`]: '4' });
  assert.equal((await db('stock_transfers').where({ id: t.id }).first()).status, 'in_transit', 'more than was sent is refused');

  res = await post(bStore, `/inventory/transfers/${t.id}/receive`, { [`received_${line.id}`]: '2', note: 'One fell off' });
  assert.equal(res.status, 302);
  const done = await db('stock_transfers').where({ id: t.id }).first();
  const adj = await db('stock_adjustments').where({ id: done.adjustment_id }).first();
  assert.equal(adj.reason, 'lost');
  assert.equal(adj.status, 'pending');
  assert.equal(adj.site_id, siteB.id);
  assert.match(adj.note, /One fell off/);
  assert.equal(await balance(siteB, bolt.id), 7, 'all 3 land until the loss is approved');

  const onHand = Number((await db('items').where({ id: bolt.id }).first()).on_hand_qty);
  await post(manager, `/inventory/adjustments/${adj.id}/approve`);
  assert.equal(await balance(siteB, bolt.id), 6);
  assert.equal(Number((await db('items').where({ id: bolt.id }).first()).on_hand_qty), onHand - 1);
});

test('the sender can cancel until it leaves the gate; the stock goes back', async () => {
  await send(hqStore, siteB, [[bolt.id, '', 1]]);
  const t = await latest();
  assert.equal(await balance(hq, bolt.id), 2);
  assert.equal((await post(bStore, `/inventory/transfers/${t.id}/cancel`, { reason: 'Not ours to cancel' })).status, 403);
  await post(hqStore, `/inventory/transfers/${t.id}/cancel`, { reason: 'Truck didn’t leave' });
  assert.equal((await db('stock_transfers').where({ id: t.id }).first()).status, 'cancelled');
  assert.equal(await balance(hq, bolt.id), 3);

  await send(hqStore, siteB, [[bolt.id, '', 1]]);
  const gone = await latest();
  await post(hqGate, `/gate/transfers/${gone.id}/out`);
  await post(hqStore, `/inventory/transfers/${gone.id}/cancel`, { reason: 'Too late' });
  assert.equal((await db('stock_transfers').where({ id: gone.id }).first()).status, 'in_transit', 'once out of the gate, it can’t be cancelled');
});

test('sent in our vehicle: the trip is recorded; a second load joins it; cancelling takes the stops back off', async () => {
  const [vehicleId] = await db('company_vehicles').insert({ name: 'Test Trf Pickup', reg_no: 'TRF 901T' });
  const form = (await hqStore.get('/inventory/transfers/new')).text;
  assert.match(form, /How is it going\?/);
  assert.match(form, /Test Trf Pickup · TRF 901T/);

  // Our vehicle needs the vehicle and the driver; with neither choice made, it asks how it is going.
  let res = await send(hqStore, siteB, [[bolt.id, '', 1]], { travel: 'ours', company_vehicle_id: vehicleId, driver_name: '' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Say who is driving/);
  res = await send(hqStore, siteB, [[bolt.id, '', 1]], { travel: '' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Say how it is going/);

  const ours = { travel: 'ours', company_vehicle_id: vehicleId, driver_name: 'name:Test Trf Driver', carried_by: 'ignored' };
  res = await send(hqStore, siteB, [[bolt.id, '', 1]], ours);
  assert.equal(res.status, 302, res.text);
  const first = await latest();
  assert.equal(first.carried_by, 'Test Trf Pickup TRF 901T, Test Trf Driver');
  const trip = await db('trips').where({ id: first.trip_id }).first();
  assert.equal(trip.driver_name, 'Test Trf Driver');
  assert.equal(trip.vehicle_id, vehicleId);
  let stops = await db('trip_stops').where({ trip_id: trip.id }).orderBy('position');
  assert.deepEqual(stops.map((s) => [s.place, s.reason, s.site_id, s.note]), [[siteB.name, 'sites', siteB.id, `Stock transfer ${first.number}`]]);
  assert.match((await manager.get(`/inventory/transfers/${first.id}`)).text, new RegExp(`/trips/${trip.id}"`), 'a link to the trip for those who see trips');
  assert.doesNotMatch((await hqStore.get(`/inventory/transfers/${first.id}`)).text, new RegExp(`/trips/${trip.id}"`), 'stores don’t see trips');

  // A second load in the same vehicle, same driver, same day: one trip, two stops.
  await send(hqStore, siteB, [[bolt.id, '', 1]], ours);
  const second = await latest();
  assert.equal(second.trip_id, trip.id);
  stops = await db('trip_stops').where({ trip_id: trip.id }).orderBy('position');
  assert.deepEqual(stops.map((s) => [s.position, s.note]), [[1, `Stock transfer ${first.number}`], [2, `Stock transfer ${second.number}`]]);

  // Cancelled: its stop comes off; the last one takes the trip with it.
  await post(hqStore, `/inventory/transfers/${first.id}/cancel`, { reason: 'Test: wrong items' });
  stops = await db('trip_stops').where({ trip_id: trip.id }).orderBy('position');
  assert.deepEqual(stops.map((s) => [s.position, s.note]), [[1, `Stock transfer ${second.number}`]]);
  await post(hqStore, `/inventory/transfers/${second.id}/cancel`, { reason: 'Test: not going today' });
  assert.equal(await db('trips').where({ id: trip.id }).first(), undefined, 'a trip with nothing left on it goes');
  assert.equal(await balance(hq, bolt.id), 2, 'both loads are back in stock');
});

test('stock going with a customer’s vehicle sent to the other site: through both gates with it', async () => {
  const [customerId] = await db('customers').insert({ number: 'CUS-T871', name: 'Test Trf Haulier', phone: '+254700000871', category: 'individual' });
  const sendVehicle = async (reg) => {
    const checkinId = (await db('checkins').where({ vehicle_id: await checkedInVehicle(customerId, reg) }).first('id')).id;
    const res = await post(manager, `/check-in/${checkinId}/send`, { to_site_id: siteB.id, driver_name: 'Test Trf Mover', people: '1' });
    assert.equal(res.status, 302, res.text);
    return db('vehicle_movements').where({ checkin_id: checkinId }).first();
  };
  const move = await sendVehicle('KTR 801T');

  const form = (await hqStore.get('/inventory/transfers/new')).text;
  assert.match(form, /With a vehicle being sent/);
  assert.match(form, /KTR 801T \(Test Trf Haulier\) to Site B, driver Test Trf Mover/);
  assert.match((await send(hqStore, siteB, [[bolt.id, '', 1]], { travel: 'vehicle', movement_id: '' })).text, /Choose the vehicle it is going with/);

  // It goes where the vehicle goes, whatever Going to says.
  const res = await send(hqStore, hq, [[bolt.id, '', 1]], { travel: 'vehicle', movement_id: move.id, carried_by: 'ignored' });
  assert.equal(res.status, 302, res.text);
  const t = await latest();
  assert.equal(t.movement_id, move.id);
  assert.equal(t.to_site_id, siteB.id);
  assert.equal(t.carried_by, `With KTR 801T, driver Test Trf Mover (${move.number})`);

  // The guard sees it with the vehicle, not on its own; its own gate step is refused.
  assert.match((await hqGate.get('/check-in/gate')).text, new RegExp(`Stock on board[\\s\\S]*${t.number}`));
  assert.doesNotMatch((await hqGate.get('/goods-received/gate')).text, new RegExp(t.number));
  await post(hqGate, `/gate/transfers/${t.id}/out`);
  assert.equal((await db('stock_transfers').where({ id: t.id }).first()).gate_out_at, null);
  assert.match((await manager.get(`/movements/${move.id}/print`)).text, new RegExp(`Stock on board[\\s\\S]*${t.number}`), 'on the gate pass');
  assert.match((await manager.get(`/check-in/${move.checkin_id}`)).text, /Stock going with it/);

  // One tap for both, out at HQ and in at Site B; then Site B's stores receive it.
  await post(hqGate, `/movements/${move.id}/gate-out`);
  assert.ok((await db('stock_transfers').where({ id: t.id }).first()).gate_out_at, 'left with the vehicle');
  await post(bGate, `/movements/${move.id}/gate-in`, { gate_in_note: 'Test: all there' });
  const arrived = await db('stock_transfers').where({ id: t.id }).first();
  assert.ok(arrived.gate_in_at, 'logged in with the vehicle');
  assert.equal(arrived.gate_in_note, 'Test: all there');
  const line = (await linesOf(t.id))[0];
  await post(bStore, `/inventory/transfers/${t.id}/receive`, { [`received_${line.id}`]: '1' });
  assert.equal((await db('stock_transfers').where({ id: t.id }).first()).status, 'received');

  // The vehicle's move is cancelled before it leaves: the stock waits at the gate on its own, and says why.
  const other = await sendVehicle('KTR 802T');
  await send(hqStore, siteB, [[bolt.id, '', 1]], { travel: 'vehicle', movement_id: other.id });
  const left = await latest();
  const cancelled = await post(manager, `/movements/${other.id}/cancel`);
  assert.equal(cancelled.status, 302);
  const after = await db('stock_transfers').where({ id: left.id }).first();
  assert.deepEqual([after.movement_id, after.carried_by, after.status], [null, null, 'in_transit']);
  assert.match((await hqGate.get('/goods-received/gate')).text, new RegExp(left.number), 'back on the gate’s own list');
  assert.match((await hqStore.get(`/inventory/transfers/${left.id}`)).text, /the vehicle it was going with stayed behind/);
  await post(hqStore, `/inventory/transfers/${left.id}/cancel`, { reason: 'Test: vehicle stayed' });
});

test('gate staff see the goods page; stores don’t act at the gate', async () => {
  await hqGate.get('/goods-received/gate').expect(200);
  assert.match((await hqGate.get('/')).text, /Goods at the gate/);
  await hqStore.get('/goods-received/gate').expect(403);
});
