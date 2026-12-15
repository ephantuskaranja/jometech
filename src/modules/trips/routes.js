import { Router } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { config } from '../../config.js';
import { db } from '../../core/db.js';
import { can } from '../../core/auth.js';
import { VIEW_CUSTOMERS, isManagerUp } from '../../core/access.js';
import { history } from '../../core/audit.js';
import { isDay, localDay } from '../../core/dates.js';
import { check, httpError } from '../../core/validate.js';
import { isMonth, monthEnd, monthLabel, shiftMonth } from '../costing/running-costs.js';
import { countInWorkshop } from '../checkins/service.js';
import { otherSites } from '../movements/service.js';
import * as trips from './service.js';

// Vehicles → Trips: where our own vehicles went. Supervisors and up record and correct trips; managers and
// up also look after the list of our vehicles and delete a trip recorded by mistake.

export const router = Router();
router.use('/trips', can('trips.manage'));
const managers = (req, res, next) => next(isManagerUp(req.user) ? undefined : httpError(403, 'Only a manager or an admin can do that.'));

const tidy = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const list = (v) => (v === undefined ? [] : [].concat(v));
const activeSites = () => db('sites').where({ is_active: true }).orderBy('id').select('id', 'name');

async function loadTrip(req) {
  const id = Number(req.params.id);
  const trip = Number.isInteger(id) && id > 0 ? await trips.getTrip(id) : null;
  if (!trip) throw httpError(404, 'That trip doesn’t exist. It may have been deleted.');
  return trip;
}

// ---------- the list ----------

/** The month and the filters in the address; anything unknown is left out. */
async function readFilter(req) {
  const thisMonth = localDay().slice(0, 7);
  const month = isMonth(req.query.month) && req.query.month <= thisMonth ? req.query.month : thisMonth;
  const [from, to] = [`${month}-01`, monthEnd(month)];
  const [vehicles, drivers, sites] = await Promise.all([trips.listVehicles(), trips.driversBetween(from, to), activeSites()]);
  const filter = {
    vehicleId: vehicles.find((v) => v.id === Number(req.query.vehicle))?.id ?? null,
    driver: drivers.includes(req.query.driver) ? req.query.driver : '',
    reason: trips.REASONS.some((r) => r.value === req.query.reason) ? req.query.reason : '',
    siteId: sites.find((s) => s.id === Number(req.query.site))?.id ?? null,
  };
  const qs = new URLSearchParams(Object.entries({ month, vehicle: filter.vehicleId, driver: filter.driver, reason: filter.reason, site: filter.siteId }).filter(([, v]) => v)).toString();
  return { thisMonth, month, from, to, vehicles, drivers, sites, filter, qs };
}

router.get('/trips', async (req, res) => {
  const { thisMonth, month, from, to, vehicles, drivers, sites, filter, qs } = await readFilter(req);
  const found = await trips.listTrips({ from, to, ...filter });
  // The other tabs of the Vehicles page (checkins/views/tabs.ejs) need a site and their own permissions.
  const seesVehicles = VIEW_CUSTOMERS.some((p) => req.user.can(p));
  res.render('trips/views/index', {
    title: 'Trips', list: found, totals: trips.totals(found), filter, qs, vehicles, drivers, sites,
    month, label: monthLabel(month), thisMonth, prev: shiftMonth(month, -1), next: shiftMonth(month, 1),
    reasons: trips.REASONS, reasonLabel: trips.reasonLabel, canManageVehicles: isManagerUp(req.user),
    tabs: {
      tab: 'trips', canAll: seesVehicles, canManage: Boolean(req.site) && seesVehicles,
      canGate: Boolean(req.site) && (req.user.can('checkin.gate') || req.user.can('checkin.manage')),
      inCount: req.site ? await countInWorkshop(req.site.id) : null,
      hasOtherSites: req.site ? (await otherSites(req.site.id)).length > 0 : false,
    },
  });
});

// The same trips as Excel, a row per place, to send on or sort.
router.get('/trips.xlsx', can('trips.manage'), async (req, res) => {
  const { month, from, to, vehicles, sites, filter } = await readFilter(req);
  const found = await trips.listTrips({ from, to, ...filter, limit: null });
  const book = new ExcelJS.Workbook();
  book.creator = config.company?.name ?? 'Jome-Tech';
  const ws = book.addWorksheet('Trips');
  ws.columns = [['Date', 13], ['Trip', 16], ['Vehicle', 16], ['Number plate', 14], ['Driver', 24], ['Place', 32], ['Reason', 16], ['For site', 16], ['Details', 40], ['Recorded by', 22]]
    .map(([header, width]) => ({ header, width }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.getColumn(1).numFmt = 'd mmm yyyy';
  for (const t of found) {
    for (const s of t.stops) ws.addRow([new Date(`${t.trip_on}T00:00:00Z`), t.number, t.vehicle_name, t.reg_no, t.driver_name, s.place, trips.reasonLabel(s.reason), s.site_name, s.note ?? '', t.recorded_by_name ?? '']);
  }
  if (!found.length) ws.addRow(['No trips']);
  const sum = trips.totals(found);
  const about = book.addWorksheet('Totals');
  about.columns = [{ width: 24 }, { width: 30 }];
  about.addRow(['Trips', monthLabel(month)]).font = { bold: true };
  const vehicle = vehicles.find((v) => v.id === filter.vehicleId);
  about.addRows([
    ...(vehicle ? [['Vehicle', `${vehicle.name} ${vehicle.reg_no}`]] : []), ...(filter.driver ? [['Driver', filter.driver]] : []),
    ...(filter.reason ? [['With a place for', trips.reasonLabel(filter.reason)]] : []), ...(filter.siteId ? [['With a place for site', sites.find((s) => s.id === filter.siteId).name]] : []),
    [], ['Trips', sum.trips], ['Places visited', sum.stops],
    [], ...trips.REASONS.filter((r) => sum.reasons.has(r.value)).map((r) => [`Places: ${r.label}`, sum.reasons.get(r.value)]),
    [], ...sum.sites.map(([name, n]) => [`Places for ${name}`, n]),
  ]);
  res.attachment(`trips-${month}.xlsx`);
  await book.xlsx.write(res);
  res.end();
});

// ---------- our vehicles (before /trips/:id) ----------

const vehicleSchema = z.object({
  name: z.string().trim().min(2, 'Give it a name, e.g. Pickup').max(60, 'Use 60 characters or fewer').transform(tidy),
  reg_no: z.string().trim().min(3, 'Enter the number plate').max(20, 'Check the number plate').transform((v) => tidy(v).toUpperCase()),
});

async function renderVehicle(res, { status = 200, vehicle = null, values, errors = {} }) {
  res.status(status).render('trips/views/vehicle', {
    title: vehicle ? vehicle.name : 'Add a vehicle', vehicle, values, errors,
    entries: vehicle ? await history('company_vehicle', vehicle.id) : [],
  });
}

async function saveVehicle(req, res, vehicle) {
  const values = { name: '', reg_no: '', ...req.body };
  const { data, errors } = check(vehicleSchema, req.body);
  if (errors) return renderVehicle(res, { status: 422, vehicle, values, errors });
  try {
    await trips.saveVehicle(vehicle?.id ?? null, { ...data, is_active: vehicle ? req.body.is_active === '1' : true }, req);
  } catch (err) {
    if (!err.field) throw err;
    return renderVehicle(res, { status: err.status, vehicle, values, errors: { [err.field]: err.message } });
  }
  req.session.flash = { type: 'success', text: vehicle ? `${data.name} saved.` : `${data.name} (${data.reg_no}) added. Its trips can be recorded now.` };
  res.redirect('/trips/vehicles');
}

async function loadVehicle(req) {
  const id = Number(req.params.id);
  const vehicle = Number.isInteger(id) && id > 0 ? await trips.getVehicle(id) : null;
  if (!vehicle) throw httpError(404, 'That vehicle doesn’t exist.');
  return vehicle;
}

router.get('/trips/vehicles', managers, async (req, res) => res.render('trips/views/vehicles', { title: 'Our vehicles', list: await trips.listVehicles() }));
router.get('/trips/vehicles/new', managers, (req, res) => renderVehicle(res, { values: { name: '', reg_no: '' } }));
router.post('/trips/vehicles', managers, (req, res) => saveVehicle(req, res, null));
router.get('/trips/vehicles/:id', managers, async (req, res) => {
  const vehicle = await loadVehicle(req);
  await renderVehicle(res, { vehicle, values: { ...vehicle, is_active: vehicle.is_active ? '1' : '' } });
});
router.post('/trips/vehicles/:id', managers, async (req, res) => saveVehicle(req, res, await loadVehicle(req)));

// ---------- recording and correcting a trip ----------

const tripSchema = z.object({
  vehicle_id: z.coerce.number({ message: 'Choose the vehicle' }).int().positive('Choose the vehicle'),
  trip_on: z.string().refine(isDay, 'Choose the day').refine((d) => !isDay(d) || d <= localDay(), 'That day hasn’t come yet'),
  // Picked from the staff list (the name), or typed in: the picker sends that as "name:…".
  driver_name: z.preprocess((v) => tidy(String(v ?? '').replace(/^name:/, '')), z.string().min(2, 'Say who drove').max(100, 'Use 100 characters or fewer')),
});

/** The stops as typed, one per row; a row left empty is ignored. */
function readStops(body, siteIds) {
  const [places, reasons, sites, notes] = ['stop_place', 'stop_reason', 'stop_site', 'stop_note'].map((k) => list(body[k]));
  const rows = places.map((place, i) => ({ place: tidy(place), reason: String(reasons[i] ?? ''), site_id: String(sites[i] ?? ''), note: tidy(notes[i]) }));
  const filled = rows.filter((r) => r.place || r.note);
  let error = null;
  if (!filled.length) error = 'Say where it went';
  else if (filled.length > trips.MAX_STOPS) error = `Up to ${trips.MAX_STOPS} places on one trip`;
  for (const [i, r] of filled.entries()) {
    const where = filled.length > 1 ? `Place ${i + 1}: ` : '';
    if (error) break;
    if (r.place.length < 2) error = `${where}say where it went`;
    else if (r.place.length > 150 || r.note.length > 255) error = `${where}use fewer words`;
    else if (!trips.REASONS.some((x) => x.value === r.reason)) error = `${where}choose the reason`;
    else if (r.reason === 'other' && !r.note) error = `${where}say what it was for, under Details`;
    else if (!siteIds.includes(Number(r.site_id))) error = `${where}choose the site it was for`;
  }
  return { rows: filled.length ? filled : rows, error: error && error[0].toUpperCase() + error.slice(1), stops: filled.map((r) => ({ ...r, site_id: Number(r.site_id), note: r.note || null })) };
}

async function renderForm(req, res, { status = 200, trip = null, values, rows, errors = {} }) {
  const [vehicles, sites, staff, places] = await Promise.all([trips.listVehicles(), activeSites(), trips.staffNames(), trips.knownPlaces()]);
  const usedSites = new Set(rows.map((r) => Number(r.site_id)));
  const closed = trip ? trip.stops.filter((s) => usedSites.has(s.site_id) && !sites.some((x) => x.id === s.site_id)) : [];
  res.status(status).render('trips/views/form', {
    title: trip ? trip.number : 'Record a trip', trip, values, rows, errors, places, today: localDay(),
    vehicles: vehicles.filter((v) => v.is_active || v.id === trip?.vehicle_id),
    sites: [...sites, ...new Map(closed.map((s) => [s.site_id, { id: s.site_id, name: s.site_name }])).values()],
    staff,
    reasons: trips.REASONS, canDelete: Boolean(trip) && isManagerUp(req.user), canManageVehicles: isManagerUp(req.user),
    defaultSite: String(req.site?.id ?? sites[0]?.id ?? ''),
    entries: trip ? await history('trip', trip.id) : [],
  });
}

async function saveTrip(req, res, trip) {
  const values = { vehicle_id: '', trip_on: '', driver_name: '', ...req.body };
  const { data, errors: invalid } = check(tripSchema, req.body);
  const siteIds = [...(await activeSites()).map((s) => s.id), ...(trip?.stops.map((s) => s.site_id) ?? [])];
  const { rows, stops, error } = readStops(req.body, siteIds);
  const errors = { ...invalid, ...(error ? { stops: error } : {}) };
  if (Object.keys(errors).length) return renderForm(req, res, { status: 422, trip, values, rows, errors });
  try {
    const saved = await trips.saveTrip(trip?.id ?? null, { ...data, stops }, req);
    req.session.flash = { type: 'success', text: trip ? `${saved.number} saved.` : `Trip ${saved.number} recorded.` };
    res.redirect(`/trips?month=${data.trip_on.slice(0, 7)}`);
  } catch (err) {
    if (!err.field) throw err;
    await renderForm(req, res, { status: 422, trip, values, rows, errors: { [err.field]: err.message } });
  }
}

router.get('/trips/new', async (req, res) => {
  const active = (await trips.listVehicles()).filter((v) => v.is_active);
  await renderForm(req, res, {
    values: { vehicle_id: active.length === 1 ? String(active[0].id) : '', trip_on: localDay(), driver_name: '' },
    rows: [{ place: '', reason: 'supplies', site_id: String(req.site?.id ?? ''), note: '' }],
  });
});
router.post('/trips', (req, res) => saveTrip(req, res, null));

router.get('/trips/:id', async (req, res) => {
  const trip = await loadTrip(req);
  await renderForm(req, res, {
    trip, values: { vehicle_id: String(trip.vehicle_id), trip_on: trip.trip_on, driver_name: trip.driver_name },
    rows: trip.stops.map((s) => ({ place: s.place, reason: s.reason, site_id: String(s.site_id), note: s.note ?? '' })),
  });
});
router.post('/trips/:id', async (req, res) => saveTrip(req, res, await loadTrip(req)));
router.post('/trips/:id/delete', managers, async (req, res) => {
  const trip = await loadTrip(req);
  await trips.deleteTrip(trip.id, req);
  req.session.flash = { type: 'success', text: `${trip.number} deleted.` };
  res.redirect(`/trips?month=${trip.trip_on.slice(0, 7)}`);
});
