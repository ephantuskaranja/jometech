import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { VIEW_CUSTOMERS, EDIT_VEHICLES } from '../../core/access.js';
import { history } from '../../core/audit.js';
import { formatChassis, formatReg, vehicleLabel } from '../../core/vehicle-format.js';
import { check, httpError, optionalId, optionalText } from '../../core/validate.js';
import * as vehicles from './service.js';
import * as customers from '../customers/service.js';
import { daysIn, visitsOf, STATUSES, countInWorkshop } from '../checkins/service.js';
import { otherSites } from '../movements/service.js';
import { forVehicle, STATUSES as JOB_STATUSES } from '../jobs/service.js';

export const router = Router();
const view = canAny(...VIEW_CUSTOMERS);
const edit = canAny(...EDIT_VEHICLES);

const thisYear = new Date().getFullYear();

const vehicleSchema = z.object({
  reg_no: optionalText(20).transform((v) => v && formatReg(v)),
  chassis_no: optionalText(30).transform((v) => v && formatChassis(v)),
  customer_id: z.coerce.number({ message: 'Choose the customer' }).int().positive('Choose the customer'),
  contact_id: optionalId(),
  type: z.enum(vehicles.VEHICLE_TYPES.map((t) => t.value)).catch('truck'),
  make: optionalText(40),
  model: optionalText(60),
  year: z.union([z.literal(''), z.coerce.number().int().min(1950, 'Check the year').max(thisYear + 1, 'Check the year')])
    .optional().transform((v) => (v ? v : null)),
  body_type: optionalText(60),
  engine_no: optionalText(30).transform((v) => v && v.toUpperCase().replace(/\s+/g, '')),
  colour: optionalText(30),
  notes: optionalText(2000),
});
// Checked on its own (not as a Zod refine) so it shows together with the other errors.
const NEEDS_ID = 'Enter the reg number, or the chassis number if it has no plates yet';

const blank = { reg_no: '', chassis_no: '', customer_id: '', contact_id: '', type: 'truck', make: '', model: '', year: '', body_type: '', engine_no: '', colour: '', notes: '' };

async function renderForm(res, { status = 200, vehicle = null, values, errors = {}, existingId = null }) {
  // The customer and contact dropdowns need their current choice as an option.
  const customer = values.customer_id ? await customers.getCustomer(Number(values.customer_id)) : null;
  const contacts = customer ? await customers.listContacts(customer.id) : [];
  res.status(status).render('vehicles/views/form', {
    title: vehicle ? `Edit ${vehicleLabel(vehicle)}` : 'Add vehicle',
    vehicle, values, errors, customer, existingId,
    customerOption: customer ? [{ value: customer.id, label: `${customer.name} (${customer.number})` }] : [],
    contactOptions: contacts.map((c) => ({ value: c.id, label: [c.name, c.role].filter(Boolean).join(' · ') })),
    types: vehicles.VEHICLE_TYPES,
    categories: customers.CATEGORIES,
  });
}

async function loadVehicle(req) {
  const vehicle = await vehicles.getVehicle(Number(req.params.id));
  if (!vehicle) throw httpError(404, 'That vehicle doesn’t exist.');
  return vehicle;
}

/** Saves, or shows the form again with the problem next to the right field. */
async function save(req, res, vehicle) {
  const values = { ...blank, ...req.body };
  const result = check(vehicleSchema, req.body);
  const errors = { ...result.errors };
  // A vehicle with a temporary JTT tag is already identified; the real numbers come later.
  if (!vehicle?.temp_tag && !String(req.body.reg_no ?? '').trim() && !String(req.body.chassis_no ?? '').trim()) errors.reg_no ??= NEEDS_ID;
  if (Object.keys(errors).length) return renderForm(res, { status: 422, vehicle, values, errors });
  const { data } = result;
  try {
    const id = vehicle ? (await vehicles.updateVehicle(vehicle.id, data, req), vehicle.id) : await vehicles.createVehicle(data, req);
    const name = vehicleLabel({ ...vehicle, ...data });
    req.session.flash = { type: 'success', text: vehicle ? `Saved changes to ${name}.` : `${name} added.` };
    res.redirect(`/vehicles/${id}`);
  } catch (err) {
    if (!err.field) throw err;
    renderForm(res, { status: 422, vehicle, values, errors: { [err.field]: err.message }, existingId: err.existingId });
  }
}

router.get('/vehicles', view, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const type = vehicles.VEHICLE_TYPES.some((t) => t.value === req.query.type) ? req.query.type : '';
  // The All vehicles tab of the Vehicles page: every vehicle, narrowed by where it is now (a filter, not tabs).
  const place = vehicles.PLACES.includes(req.query.place) ? req.query.place : 'all';
  const siteId = req.user.sites.some((s) => s.id === Number(req.query.site)) ? Number(req.query.site) : null;
  res.render('vehicles/views/index', {
    title: 'Vehicles', list: await vehicles.listVehicles({ q, type, place, siteId }), q, type, place, siteId,
    counts: await vehicles.countByPlace(),
    sites: req.user.sites,
    types: vehicles.VEHICLE_TYPES, typeLabel: vehicles.typeLabel, daysIn,
    canCheckIn: req.user.can('checkin.manage'),
    // The Vehicles page's other tabs (checkins/views/tabs.ejs): they need a site.
    canWorkshopTabs: Boolean(req.site), canGateTab: Boolean(req.site) && (req.user.can('checkin.gate') || req.user.can('checkin.manage')),
    inCount: req.site ? await countInWorkshop(req.site.id) : null,
    hasOtherSites: req.site ? (await otherSites(req.site.id)).length > 0 : false,
  });
});

router.get('/vehicles/new', edit, (req, res) => {
  // From a customer's page: ?customer_id=12 fills the customer in.
  renderForm(res, { values: { ...blank, customer_id: req.query.customer_id ?? '' } });
});

router.post('/vehicles', edit, (req, res) => save(req, res, null));

router.get('/vehicles/:id', view, async (req, res) => {
  const vehicle = await loadVehicle(req);
  const visits = await visitsOf(vehicle.id);
  res.render('vehicles/views/show', {
    title: vehicleLabel(vehicle),
    vehicle, vehicleLabel,
    entries: await history('vehicle', vehicle.id),
    visits, daysIn, statuses: STATUSES,
    // A visit at a site the user doesn't work at is listed, but not linked (its page would refuse).
    mySiteIds: req.user.sites.map((s) => s.id),
    typeLabel: vehicles.typeLabel,
    canEdit: EDIT_VEHICLES.some((p) => req.user.can(p)),
    canCheckIn: req.user.can('checkin.manage'),
    jobs: await forVehicle(vehicle.id), jobStatuses: JOB_STATUSES,
    // A job is opened only while the vehicle is checked in here (sheet row 49).
    canStartJob: req.user.can('jobs.manage') && visits.some((v) => v.status === 'in_workshop' && v.site_id === req.site?.id),
  });
});

router.get('/vehicles/:id/edit', edit, async (req, res) => {
  const vehicle = await loadVehicle(req);
  const values = Object.fromEntries(Object.keys(blank).map((k) => [k, vehicle[k] ?? '']));
  renderForm(res, { vehicle, values });
});

router.post('/vehicles/:id', edit, async (req, res) => save(req, res, await loadVehicle(req)));

// While typing: "KDA 123A is already registered to Mwangi Transporters. Open it"
router.get('/api/vehicles/check', view, async (req, res) => {
  const reg_no = req.query.reg ? formatReg(String(req.query.reg)) : null;
  const chassis_no = req.query.chassis ? formatChassis(String(req.query.chassis)) : null;
  const match = await vehicles.findDuplicate({ reg_no, chassis_no }, Number(req.query.except) || null);
  res.json({ match: match ?? null });
});
