// Trips (client request, 2026-12-15): where our own vehicles went, who drove and why. Supervisors record and
// correct them; managers also keep the list of vehicles and delete a trip recorded by mistake.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { localDay } from '../src/core/dates.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let manager, supervisor, gate, hq, other, pickup;
const REGS = ['TRT 901A', 'TRT 902B'];

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const trip = (over = {}) => ({
  vehicle_id: pickup.id, trip_on: localDay(), driver_name: 'name:Test  Driver Peter',
  stop_place: ['Test Steel Supplier', 'Test Bank', ''], stop_reason: ['supplies', 'errand', 'supplies'], stop_site: [hq.id, other.id, hq.id], stop_note: ['two plates', '', ''], ...over,
});
const mine = () => db('trips').where('driver_name', 'like', 'Test Driver%').orderBy('id');

before(async () => {
  hq = await db('sites').where({ code: 'HQ' }).first();
  other = await db('sites').where({ is_active: true }).whereNot({ id: hq.id }).first();
  manager = await loginAs(app, await makeUser(61, ['manager']));
  supervisor = await loginAs(app, await makeUser(62, ['supervisor']));
  gate = await loginAs(app, await makeUser(63, ['gate']));
});

after(async () => {
  const vehicleIds = await db('company_vehicles').whereIn('reg_no', REGS).pluck('id');
  const tripIds = await db('trips').whereIn('vehicle_id', vehicleIds).pluck('id');
  const users = await db('users').where('phone', 'like', '+25470000%').pluck('id');
  await db('audit_log').whereIn('entity', ['trip', 'company_vehicle']).whereIn('user_id', users).delete();
  await db('trips').whereIn('id', tripIds).delete();
  await db('company_vehicles').whereIn('id', vehicleIds).delete();
  await cleanup();
});

test('our vehicles: managers add them, one entry per number plate', async () => {
  assert.equal((await supervisor.get('/trips/vehicles')).status, 403);
  assert.equal((await post(supervisor, '/trips/vehicles', { name: 'Pickup', reg_no: REGS[0] })).status, 403);
  assert.equal((await post(manager, '/trips/vehicles', { name: '', reg_no: '' })).status, 422);
  assert.equal((await post(manager, '/trips/vehicles', { name: 'Test Pickup', reg_no: 'trt 901a' })).status, 302);
  pickup = await db('company_vehicles').where({ reg_no: 'TRT 901A' }).first();
  assert.equal(pickup.name, 'Test Pickup');
  const again = await post(manager, '/trips/vehicles', { name: 'Again', reg_no: 'TRT901A' });
  assert.equal(again.status, 409);
  assert.match(again.text, /already on the list \(Test Pickup\)/);
});

test('a supervisor records one trip to several places, each for its own reason and site', async () => {
  assert.equal((await supervisor.get('/trips/new')).status, 200);
  const res = await post(supervisor, '/trips', trip());
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const [t] = await mine();
  assert.match(t.number, /^TRP-\d{4}-\d{4}$/);
  assert.equal(t.driver_name, 'Test Driver Peter');
  const stops = await db('trip_stops').where({ trip_id: t.id }).orderBy('position');
  assert.deepEqual(stops.map((s) => [s.place, s.reason, s.site_id, s.note]), [['Test Steel Supplier', 'supplies', hq.id, 'two plates'], ['Test Bank', 'errand', other.id, null]]);

  const page = (await supervisor.get(`/trips?vehicle=${pickup.id}`)).text;
  for (const words of ['Test Steel Supplier', 'Test Bank', 'Test Driver Peter', 'two plates', t.number]) assert.ok(page.includes(words), words);
  // A place used before is suggested next time.
  assert.match((await supervisor.get('/trips/new')).text, /<option value="Test Bank">/);
});

test('what is missing is said, and what was typed stays', async () => {
  const bad = async (over, message) => {
    const res = await post(supervisor, '/trips', trip(over));
    assert.equal(res.status, 422);
    assert.match(res.text, message);
    return res.text;
  };
  await bad({ stop_place: ['', ''], stop_note: ['', ''] }, /Say where it went/);
  assert.match(await bad({ driver_name: '' }, /Say who drove/), /Test Steel Supplier/);
  await bad({ stop_reason: ['supplies', 'other', 'supplies'] }, /Place 2: say what it was for/);
  await bad({ stop_reason: ['joyride', 'errand', 'supplies'] }, /Place 1: choose the reason/);
  await bad({ stop_site: ['999999', other.id, hq.id] }, /Place 1: choose the site/);
  await bad({ trip_on: '2099-01-01' }, /hasn’t come yet/);
  await bad({ vehicle_id: '999999' }, /Choose the vehicle/);
  assert.equal((await mine()).length, 1);
});

test('filters: driver, reason, site and month', async () => {
  const sees = async (q) => (await supervisor.get(`/trips?vehicle=${pickup.id}&${q}`)).text.includes('Test Steel Supplier');
  assert.equal(await sees('reason=errand'), true); // the whole trip shows
  assert.equal(await sees('reason=service'), false);
  assert.equal(await sees(`site=${other.id}`), true);
  assert.equal(await sees('driver=Test+Driver+Peter'), true);
  assert.equal(await sees('month=2020-01'), false);
  assert.equal((await supervisor.get('/trips?month=nonsense&vehicle=x&site=y&reason=z')).status, 200);
});

test('Excel: a row per place, following the filters; Running costs shows the places per site', async () => {
  const download = async (agent, q = '') => agent.get(`/trips.xlsx?vehicle=${pickup.id}${q}`).buffer(true).parse((res, done) => {
    const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => done(null, Buffer.concat(parts)));
  });
  const res = await download(supervisor);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-disposition'], /trips-\d{4}-\d{2}\.xlsx/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(res.body);
  const ws = book.getWorksheet('Trips');
  assert.deepEqual([2, 3].map((r) => [5, 6, 7, 8, 9].map((c) => ws.getRow(r).getCell(c).value || '')), [
    ['Test Driver Peter', 'Test Steel Supplier', 'Supplies', hq.name, 'two plates'], ['Test Driver Peter', 'Test Bank', 'Errand', other.name, '']]);
  assert.equal(ws.getRow(2).getCell(1).value.toISOString().slice(0, 10), localDay());
  assert.equal(ws.rowCount, 3);

  const none = new ExcelJS.Workbook();
  await none.xlsx.load((await download(supervisor, '&reason=service')).body);
  assert.equal(none.getWorksheet('Trips').getRow(2).getCell(1).value, 'No trips');
  assert.equal((await gate.get('/trips.xlsx')).status, 403);

  const costs = (await manager.get('/costing/running-costs')).text;
  assert.match(costs, /Places our vehicles visited in/);
  assert.ok(costs.includes(`${other.name} `));
  assert.doesNotMatch((await manager.get('/costing/running-costs?month=2020-01')).text, /Places our vehicles visited in/);
});

test('a trip can be corrected, with its history; only managers delete', async () => {
  const [t] = await mine();
  assert.equal((await post(supervisor, `/trips/${t.id}`, trip({ stop_place: ['Test Hardware'], stop_reason: ['supplies'], stop_site: [hq.id], stop_note: [''] }))).status, 302);
  const page = (await supervisor.get(`/trips/${t.id}`)).text;
  assert.match(page, /Test Hardware/);
  assert.match(page, /Test Steel Supplier: Supplies \(two plates\), for /); // what it was before
  assert.doesNotMatch(page, /Delete this trip/);
  assert.equal((await post(supervisor, `/trips/${t.id}/delete`)).status, 403);
  assert.match((await manager.get(`/trips/${t.id}`)).text, /Delete this trip/);
  assert.equal((await post(manager, `/trips/${t.id}/delete`)).status, 302);
  assert.equal((await mine()).length, 0);
  assert.equal((await manager.get(`/trips/${t.id}`)).status, 404);
});

test('a vehicle no longer in use keeps its trips but takes no new ones', async () => {
  assert.equal((await post(supervisor, '/trips', trip())).status, 302);
  assert.equal((await post(manager, `/trips/vehicles/${pickup.id}`, { name: 'Test Pickup', reg_no: REGS[0] })).status, 302); // In use unticked
  const res = await post(supervisor, '/trips', trip());
  assert.equal(res.status, 422);
  assert.match(res.text, /Choose the vehicle/);
  const [t] = await mine();
  assert.equal((await post(supervisor, `/trips/${t.id}`, trip())).status, 302); // the past one can still be corrected
  assert.match((await supervisor.get(`/trips?vehicle=${pickup.id}`)).text, /Test Steel Supplier/);
});

test('Trips is a tab of Vehicles for those who record them; the gate has neither', async () => {
  assert.match((await supervisor.get('/check-in')).text, /href="\/trips"[^>]*>Trips/);
  assert.match((await manager.get('/vehicles')).text, /href="\/trips"[^>]*>Trips/);
  assert.equal((await gate.get('/trips')).status, 403);
  assert.doesNotMatch((await gate.get('/check-in/gate')).text, /href="\/trips"/);
  assert.match((await manager.get('/costing/running-costs/new')).text, /Vehicle maintenance/);
});
