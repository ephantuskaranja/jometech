import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { nextNumber } from '../../core/numbering.js';
import { httpError } from '../../core/validate.js';

// Trips (client request, 2026-12-15): where our own vehicles went, who drove and why, so a supervisor can explain
// them. A trip has one or more stops. No distance or cost: fuel and maintenance are monthly Running costs.

export const REASONS = [
  { value: 'supplies', label: 'Supplies' },
  { value: 'errand', label: 'Errand' },
  { value: 'sites', label: 'Between sites' },
  { value: 'service', label: 'Vehicle service' },
  { value: 'other', label: 'Other' },
];
export const reasonLabel = (value) => REASONS.find((r) => r.value === value)?.label ?? value;
export const MAX_STOPS = 20;
const LIST_LIMIT = 500;

const fieldError = (status, message, field) => Object.assign(httpError(status, message), { field });

// ---------- our vehicles ----------

const VEHICLE_FIELDS = ['name', 'reg_no', 'is_active'];
const pickVehicle = (v) => ({ name: v.name, reg_no: v.reg_no, is_active: Boolean(v.is_active) });

export const listVehicles = () => db('company_vehicles as v').orderBy([{ column: 'v.is_active', order: 'desc' }, 'v.name', 'v.reg_no'])
  .select('v.*', db('trips').whereRaw('trips.vehicle_id = v.id').count('*').as('trips'), db('trips').whereRaw('trips.vehicle_id = v.id').max('trip_on').as('last_trip_on'));

export const getVehicle = (id) => db('company_vehicles').where({ id }).first();

/** Adds one of our vehicles (id null) or changes it. @returns {Promise<number>} its id */
export async function saveVehicle(id, input, actor) {
  return db.transaction(async (trx) => {
    const same = await trx('company_vehicles').whereRaw("REPLACE(`reg_no`, ' ', '') = ?", [input.reg_no.replace(/\s/g, '')])
      .modify((q) => { if (id) q.whereNot({ id }); }).first('name');
    if (same) throw fieldError(409, `${input.reg_no} is already on the list (${same.name}).`, 'reg_no');
    if (!id) {
      const [newId] = await trx('company_vehicles').insert({ name: input.name, reg_no: input.reg_no });
      await audit(trx, actor, { entity: 'company_vehicle', id: newId, action: 'create', summary: `${input.name}, ${input.reg_no}` });
      return newId;
    }
    const before = await trx('company_vehicles').where({ id }).forUpdate().first(...VEHICLE_FIELDS);
    if (!before) throw httpError(404, 'That vehicle doesn’t exist.');
    await trx('company_vehicles').where({ id }).update(pickVehicle(input));
    await audit(trx, actor, { entity: 'company_vehicle', id, action: 'update', before: pickVehicle(before), after: pickVehicle(input) });
    return id;
  });
}

// ---------- trips ----------

/** The trip as the history shows it: names, not ids; one line per stop. */
async function described(trx, trip, stops) {
  const vehicle = await trx('company_vehicles').where({ id: trip.vehicle_id }).first('name', 'reg_no');
  const sites = new Map((await trx('sites').select('id', 'name')).map((s) => [s.id, s.name]));
  return {
    vehicle: `${vehicle.name} ${vehicle.reg_no}`, trip_on: trip.trip_on, driver_name: trip.driver_name,
    stops: stops.map((s) => `${s.place}: ${reasonLabel(s.reason)}${s.note ? ` (${s.note})` : ''}, for ${sites.get(s.site_id)}`).join('; '),
  };
}

const stopRows = (tripId, stops) => stops.map((s, i) => ({ trip_id: tripId, position: i + 1, place: s.place, reason: s.reason, site_id: s.site_id, note: s.note }));

/**
 * Records a trip (id null) or corrects one.
 * @param {{ vehicle_id: number, trip_on: string, driver_name: string, stops: { place: string, reason: string, site_id: number, note: string|null }[] }} input
 * @returns {Promise<{ id: number, number: string }>}
 */
export async function saveTrip(id, input, actor) {
  return db.transaction(async (trx) => {
    const before = id ? await trx('trips').where({ id }).forUpdate().first() : null;
    if (id && !before) throw httpError(404, 'That trip doesn’t exist.');
    const vehicle = await trx('company_vehicles').where({ id: input.vehicle_id }).first('is_active');
    if (!vehicle || (!vehicle.is_active && before?.vehicle_id !== input.vehicle_id)) throw fieldError(422, 'Choose the vehicle', 'vehicle_id');
    const fields = { vehicle_id: input.vehicle_id, trip_on: input.trip_on, driver_name: input.driver_name };
    if (!before) {
      const number = await nextNumber(trx, 'trip');
      const [newId] = await trx('trips').insert({ ...fields, number, recorded_by: actor.user.id });
      await trx('trip_stops').insert(stopRows(newId, input.stops));
      await audit(trx, actor, { entity: 'trip', id: newId, action: 'create', summary: `${number}: ${(await described(trx, fields, input.stops)).stops}`.slice(0, 1000) });
      return { id: newId, number };
    }
    const old = await described(trx, before, await trx('trip_stops').where({ trip_id: id }).orderBy('position'));
    await trx('trips').where({ id }).update(fields);
    await trx('trip_stops').where({ trip_id: id }).delete();
    await trx('trip_stops').insert(stopRows(id, input.stops));
    await audit(trx, actor, { entity: 'trip', id, action: 'update', before: old, after: await described(trx, fields, input.stops) });
    return { id, number: before.number };
  });
}

/**
 * A stop made for something else, e.g. stock sent to the other site in our vehicle (tester's request,
 * 2026-12-19). It joins that vehicle's trip for the day with the same driver, or starts one, so a single
 * run isn't recorded twice. Inside the caller's transaction.
 * @param {{ vehicleId: number, day: string, driverName: string, stop: { place: string, reason: string, site_id: number, note: string } }} input
 * @returns {Promise<{ id: number, number: string, created: boolean }>} the trip
 */
export async function addStop(trx, { vehicleId, day, driverName, stop }, actor) {
  const trip = await trx('trips').where({ vehicle_id: vehicleId, trip_on: day, driver_name: driverName }).orderBy('id', 'desc').forUpdate().first();
  if (!trip) {
    const fields = { vehicle_id: vehicleId, trip_on: day, driver_name: driverName };
    const number = await nextNumber(trx, 'trip');
    const [id] = await trx('trips').insert({ ...fields, number, recorded_by: actor.user.id });
    await trx('trip_stops').insert(stopRows(id, [stop]));
    await audit(trx, actor, { entity: 'trip', id, action: 'create', summary: `${number}: ${(await described(trx, fields, [stop])).stops}`.slice(0, 1000) });
    return { id, number, created: true };
  }
  const stops = await trx('trip_stops').where({ trip_id: trip.id }).orderBy('position');
  const old = await described(trx, trip, stops);
  await trx('trip_stops').insert({ ...stopRows(trip.id, [stop])[0], position: stops.length + 1 });
  await audit(trx, actor, { entity: 'trip', id: trip.id, action: 'update', before: old, after: await described(trx, trip, [...stops, stop]) });
  return { id: trip.id, number: trip.number, created: false };
}

/**
 * Takes back a stop added by addStop (the transfer was cancelled), found by its note. A trip left with no
 * stops goes too. Inside the caller's transaction. A stop someone has since changed by hand stays.
 */
export async function removeStop(trx, tripId, note, actor) {
  const trip = await trx('trips').where({ id: tripId }).forUpdate().first();
  if (!trip) return;
  const stops = await trx('trip_stops').where({ trip_id: tripId }).orderBy('position');
  const gone = stops.find((s) => s.note === note);
  if (!gone) return;
  const old = await described(trx, trip, stops);
  const left = stops.filter((s) => s.id !== gone.id);
  if (!left.length) {
    await trx('trips').where({ id: tripId }).delete();
    await audit(trx, actor, { entity: 'trip', id: tripId, action: 'delete', summary: `${trip.number}, ${trip.trip_on}, ${old.vehicle}, ${trip.driver_name}: ${old.stops}. ${note} was cancelled.`.slice(0, 1000) });
    return;
  }
  await trx('trip_stops').where({ id: gone.id }).delete();
  for (const [i, s] of left.entries()) if (s.position !== i + 1) await trx('trip_stops').where({ id: s.id }).update({ position: i + 1 });
  await audit(trx, actor, { entity: 'trip', id: tripId, action: 'update', before: old, after: await described(trx, trip, left) });
}

/** Our vehicles still in use, for a picker. */
export const activeVehicles = () => db('company_vehicles').where({ is_active: true }).orderBy(['name', 'reg_no']).select('id', 'name', 'reg_no');

/** Recorded by mistake. The history keeps what it was. */
export async function deleteTrip(id, actor) {
  return db.transaction(async (trx) => {
    const trip = await trx('trips').where({ id }).forUpdate().first();
    if (!trip) throw httpError(404, 'That trip doesn’t exist.');
    const was = await described(trx, trip, await trx('trip_stops').where({ trip_id: id }).orderBy('position'));
    await trx('trips').where({ id }).delete(); // stops go with it
    await audit(trx, actor, { entity: 'trip', id, action: 'delete', summary: `${trip.number}, ${trip.trip_on}, ${was.vehicle}, ${trip.driver_name}: ${was.stops}`.slice(0, 1000) });
    return trip.number;
  });
}

const trips = () => db('trips as t').join('company_vehicles as v', 'v.id', 't.vehicle_id').leftJoin('users as u', 'u.id', 't.recorded_by')
  .select('t.*', 'v.name as vehicle_name', 'v.reg_no', 'u.name as recorded_by_name');

async function withStops(rows) {
  const stops = rows.length ? await db('trip_stops as s').join('sites', 'sites.id', 's.site_id').whereIn('s.trip_id', rows.map((r) => r.id))
    .orderBy(['s.trip_id', 's.position']).select('s.*', 'sites.name as site_name') : [];
  return rows.map((r) => ({ ...r, stops: stops.filter((s) => s.trip_id === r.id) }));
}

export async function getTrip(id) {
  const row = await trips().where('t.id', id).first();
  return row ? (await withStops([row]))[0] : null;
}

/**
 * One month's trips, newest first. A reason or a site keeps the trips with at least one such stop.
 * @param {{ from: string, to: string, vehicleId?: number|null, driver?: string, reason?: string, siteId?: number|null, limit?: number|null }} opts days 'YYYY-MM-DD', both counted
 */
export async function listTrips({ from, to, vehicleId = null, driver = '', reason = '', siteId = null, limit = LIST_LIMIT }) {
  const q = trips().whereBetween('t.trip_on', [from, to]).orderBy([{ column: 't.trip_on', order: 'desc' }, { column: 't.id', order: 'desc' }]);
  if (limit) q.limit(limit);
  if (vehicleId) q.where('t.vehicle_id', vehicleId);
  if (driver) q.where('t.driver_name', driver);
  if (reason || siteId) {
    q.whereExists(db('trip_stops as s').whereRaw('s.trip_id = t.id').modify((s) => {
      if (reason) s.where('s.reason', reason);
      if (siteId) s.where('s.site_id', siteId);
    }));
  }
  return withStops(await q);
}

/** Who drove between two days, for the filter. */
export const driversBetween = (from, to) => db('trips').whereBetween('trip_on', [from, to]).distinct('driver_name').orderBy('driver_name').pluck('driver_name');

/** Staff at every site: the pickup works for all of them. */
export const staffNames = () => db('employees').where({ is_active: true }).distinct('name').orderBy('name').pluck('name');

/** Places to suggest: those visited before (most often first), then our suppliers. */
export async function knownPlaces() {
  const [visited, suppliers] = await Promise.all([
    db('trip_stops').groupBy('place').orderByRaw('COUNT(*) DESC').limit(200).pluck('place'),
    db('suppliers').where({ is_active: true }).orderBy('name').limit(300).pluck('name'),
  ]);
  const seen = new Set();
  return [...visited, ...suppliers].filter((p) => !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase()));
}

/** Places visited for each site between two days, most first: a guide for dividing the pickup's fuel bill (Running costs). */
export async function placesPerSite(from, to) {
  const rows = await db('trip_stops as s').join('trips as t', 't.id', 's.trip_id').join('sites', 'sites.id', 's.site_id')
    .whereBetween('t.trip_on', [from, to]).groupBy('sites.id', 'sites.name').orderByRaw('COUNT(*) DESC, sites.name').select('sites.name').count({ n: '*' });
  return rows.map((r) => ({ name: r.name, n: Number(r.n) }));
}

/** Totals for the cards: trips, and stops by reason and by site. */
export function totals(list) {
  const stops = list.flatMap((t) => t.stops);
  const by = (key) => stops.reduce((m, s) => m.set(s[key], (m.get(s[key]) ?? 0) + 1), new Map());
  return { trips: list.length, stops: stops.length, reasons: by('reason'), sites: [...by('site_name')].sort((a, b) => b[1] - a[1]) };
}
