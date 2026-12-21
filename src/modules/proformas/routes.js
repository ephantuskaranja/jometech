import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { history } from '../../core/audit.js';
import { isDay, localDay } from '../../core/dates.js';
import { check, httpError, optionalId, optionalPhone, optionalText } from '../../core/validate.js';
import { config } from '../../config.js';
import { readLines } from '../../core/price-lines.js';
import { fileTitle } from '../../core/file-title.js';
import * as proformas from './service.js';
import * as customers from '../customers/service.js';
import * as enquiries from '../enquiries/service.js';
import { typeOptions } from '../job-types/service.js';
import { vehicleBlocker, vehicleChoices, getJob } from '../jobs/service.js';
import { staffSignatures } from '../../core/staff-signatures.js';

// Proformas: write one (or copy another), send it, then accepted / declined / revised.

export const router = Router();
const manage = canAny('quotations.manage');

const proformaSchema = z.object({
  // Empty for a prospect (an enquiry's caller, not a customer yet): checked in the service.
  customer_id: optionalId(),
  // "New customer" (no enquiry): who it's for; they are added as a customer only when they accept.
  customer_mode: z.enum(['existing', 'new']).catch('existing'),
  prospect_name: optionalText(150),
  prospect_phone: optionalPhone(),
  enquiry_id: optionalId(),
  for_job_id: optionalId(),
  vehicle_id: optionalId(),
  vehicle_description: optionalText(150),
  proforma_date: z.string().trim().refine((v) => isDay(v), 'Check the date'),
  notes: optionalText(2000),
  copied_from: optionalText(20),
});

function validate(body) {
  const { data, errors } = check(proformaSchema, body);
  const { rows, lines, error } = readLines(body);
  const all = { ...errors };
  if (error) all.lines = error;
  if (data?.customer_mode === 'new' && !data.for_job_id) {
    // Someone who isn't a customer yet: a name and a phone (to find or add them when they accept).
    data.customer_id = null;
    if (!data.prospect_name || data.prospect_name.length < 2) all.prospect_name = 'Type their name';
    if (!data.prospect_phone) all.prospect_phone ??= 'Type their phone number: they are added as a customer from it when they accept';
  } else if (data) {
    data.prospect_name = null;
    data.prospect_phone = null;
    // A customer, unless it is for an enquiry's prospect or a job (both checked in the service).
    if (!data.customer_id && !data.enquiry_id && !data.for_job_id) all.customer_id = 'Choose the customer';
  }
  if (data) {
    data.lines = lines;
    if (!data.customer_id) data.vehicle_id = null;
  }
  return { data, rows, errors: all };
}

const blank = () => ({ customer_id: '', customer_mode: 'existing', prospect_name: '', prospect_phone: '', enquiry_id: '', for_job_id: '', vehicle_id: '', vehicle_description: '', proforma_date: localDay(), notes: '', copied_from: '' });
const blankRow = () => ({ quantity: '1', unit: 'Unit', description: '', unit_price: '' });

async function loadProforma(req) {
  const proforma = await proformas.getProforma(Number(req.params.id));
  if (!proforma) throw httpError(404, 'That proforma doesn’t exist.');
  return proforma;
}

/** The pricing guide (managers and admins): job types to compare with; `fixedTotal` on a saved proforma. */
async function guideFor(user, fixedTotal = null) {
  // On the saved proforma it sits in the narrow side column.
  return user?.can('costing.view') ? { types: await typeOptions(), type: '', fixedTotal, vatRate: config.vatRate, narrow: fixedTotal !== null } : null;
}

async function renderForm(res, { status = 200, proforma = null, values, rows, errors = {}, copiedFrom = null }) {
  const customer = values.customer_id ? await customers.getCustomer(Number(values.customer_id)) : null;
  const enquiry = values.enquiry_id ? await enquiries.getEnquiry(Number(values.enquiry_id)) : null;
  const forJob = values.for_job_id ? await getJob(Number(values.for_job_id)) : null;
  res.status(status).render('proformas/views/form', {
    title: proforma ? `Edit proforma ${proforma.number}` : forJob ? `Proforma for ${forJob.number}` : 'New proforma',
    proforma, values, errors, enquiry, copiedFrom, forJob,
    rows: rows.length ? rows : [blankRow()],
    customerOption: customer ? [{ value: customer.id, label: `${customer.name} (${customer.number})` }] : [],
    vehicleOptions: customer ? await enquiries.vehicleOptions(customer.id) : [],
    categories: customers.CATEGORIES, // "Add new customer" window
    vatRate: config.vatRate,
    guide: await guideFor(res.locals.user),
  });
}

router.get('/proformas', manage, async (req, res) => {
  const q = String(req.query.q ?? '').slice(0, 60);
  const tab = proformas.TABS.includes(req.query.show) ? req.query.show : 'sent';
  res.render('proformas/views/index', {
    title: 'Proformas', tab, q,
    list: await proformas.listProformas({ tab, q }),
    counts: await proformas.countByTab(),
    statuses: proformas.STATUSES,
  });
});

// ?enquiry=12 fills in from the enquiry; ?customer_id=5 the customer; ?copy=7 the lines and notes of proforma 7.
router.get('/proformas/new', manage, async (req, res) => {
  const values = blank();
  let rows = [];
  let copiedFrom = null;
  const enquiry = req.query.enquiry ? await enquiries.getEnquiry(Number(req.query.enquiry)) : null;
  if (enquiry) {
    Object.assign(values, { enquiry_id: enquiry.id, customer_id: enquiry.customer_id ?? '', vehicle_id: enquiry.vehicle_id ?? '', vehicle_description: enquiry.vehicle_description ?? '' });
    rows = [{ ...blankRow(), description: enquiry.description }];
  }
  if (req.query.customer_id && (await customers.getCustomer(Number(req.query.customer_id)))) values.customer_id = Number(req.query.customer_id);
  // ?job=12: "Make proforma" on a running job (sheet row 49). Its customer, vehicle and work, to price.
  const job = req.query.job ? await getJob(Number(req.query.job)) : null;
  if (job) {
    if (job.proforma_id || job.pending_proforma) {
      const p = job.proforma_id ? { id: job.proforma_id, number: job.proforma_number } : job.pending_proforma;
      req.session.flash = { type: 'info', text: `${job.number} already has proforma ${p.number}.` };
      return res.redirect(`/proformas/${p.id}`);
    }
    Object.assign(values, { for_job_id: job.id, customer_id: job.customer_id, vehicle_id: job.vehicle_id ?? '', vehicle_description: job.vehicle_id ? '' : job.vehicle_description ?? '' });
    rows = job.lines.map((l) => ({ quantity: String(Number(l.quantity)), unit: l.unit, description: l.description, unit_price: '' }));
  }
  const source = req.query.copy ? await proformas.getProforma(Number(req.query.copy)) : null;
  if (source) {
    copiedFrom = { id: source.id, number: source.number, customer_name: source.customer_name };
    values.copied_from = source.number;
    values.notes = source.notes ?? '';
    if (!values.vehicle_description) values.vehicle_description = source.vehicle_id ? '' : source.vehicle_description ?? '';
    rows = (await proformas.linesOf(source.id)).map((l) => ({ ...l, quantity: String(l.quantity), unit_price: String(l.unit_price) }));
  }
  await renderForm(res, { values, rows, copiedFrom });
});

router.post('/proformas', manage, async (req, res) => {
  const values = { ...blank(), ...req.body };
  const { data, rows, errors } = validate(req.body);
  if (Object.keys(errors).length) return renderForm(res, { status: 422, values, rows, errors });
  try {
    const { id, number } = await proformas.createProforma(data, req);
    req.session.flash = { type: 'success', text: `Proforma ${number} saved as a draft. Check it, then mark it as sent when the customer has it.` };
    res.redirect(`/proformas/${id}`);
  } catch (err) {
    if (!err.field) throw err;
    await renderForm(res, { status: 422, values, rows, errors: { [err.field]: err.message } });
  }
});

/**
 * Can the accepted proforma's job start now? Only once its vehicle is checked in here (sheet row 49).
 * startBlock says why not (and links to the check-in); startVehicles are the customer's vehicles
 * to choose from when the proforma only described one.
 */
async function jobStart(req, proforma) {
  const checkInHref = (id) => (req.user.can('checkin.manage') ? `/check-in/new${id ? `?vehicle_id=${id}` : ''}` : null);
  if (proforma.vehicle_id) {
    const blocker = await vehicleBlocker(proforma.vehicle_id, { siteId: req.site?.id ?? null });
    // Not here yet: the job can start now and wait for it (tester's request).
    if (blocker?.kind === 'not_in') return { startBlock: null, startVehicles: [], startNotHere: `${blocker.vehicle.label} isn’t here yet. Start the job now and it waits for the vehicle; checking it in links it to the job.`, checkInHref: checkInHref(proforma.vehicle_id) };
    return { startBlock: blocker ? { text: blocker.message, checkInHref: null } : null, startVehicles: [] };
  }
  // Their vehicles: checked in here, or not here yet (the job waits for it).
  const startVehicles = (req.site ? await vehicleChoices(proforma.customer_id, req.site.id) : [])
    .map((v) => (v.notIn ? { ...v, label: v.label.replace(' (not checked in)', ' (not here yet)'), disabled: false } : v));
  const startBlock = startVehicles.some((v) => !v.disabled) ? null
    : { text: `${proforma.number} has no vehicle on file. Add the customer’s vehicle (a chassis number is enough), then choose it here to start the job.`, checkInHref: null };
  return { startBlock, startVehicles };
}

router.get('/proformas/:id', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  const waitingForJob = proforma.status === 'accepted' && !proforma.job;
  res.render('proformas/views/show', {
    title: `Proforma ${proforma.number}`, proforma,
    statuses: proformas.STATUSES, declineReasons: proformas.DECLINE_REASONS,
    vat: proformas.vatIn(proforma.total), vatRate: config.vatRate,
    entries: await history('proforma', proforma.id),
    jobTypes: waitingForJob ? await typeOptions() : [],
    ...(waitingForJob ? await jobStart(req, proforma) : { startBlock: null, startVehicles: [] }),
    // Pricing advice while it can still change (managers and admins).
    guide: ['draft', 'sent'].includes(proforma.status) ? await guideFor(req.user, Number(proforma.total)) : null,
  });
});

router.get('/proformas/:id/edit', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  if (proforma.status !== 'draft') throw httpError(409, `${proforma.number} has been sent, so it can’t be changed. Use “Revise” to make a new version.`);
  const values = Object.fromEntries(Object.keys(blank()).map((k) => [k, proforma[k] ?? '']));
  if (proforma.prospect_phone) values.customer_mode = 'new'; // for someone who isn't a customer yet
  const rows = proforma.lines.map((l) => ({ quantity: String(Number(l.quantity)), unit: l.unit, description: l.description, unit_price: String(Number(l.unit_price)) }));
  await renderForm(res, { proforma, values, rows });
});

router.post('/proformas/:id', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  const values = { ...blank(), ...req.body };
  const { data, rows, errors } = validate(req.body);
  if (Object.keys(errors).length) return renderForm(res, { status: 422, proforma, values, rows, errors });
  try {
    await proformas.updateProforma(proforma.id, data, req);
    req.session.flash = { type: 'success', text: `Saved changes to ${proforma.number}.` };
    res.redirect(`/proformas/${proforma.id}`);
  } catch (err) {
    if (!err.field) throw err;
    await renderForm(res, { status: 422, proforma, values, rows, errors: { [err.field]: err.message } });
  }
});

router.post('/proformas/:id/send', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  await proformas.markSent(proforma.id, req);
  // "Mark as sent and print": straight to the stamped copy, with the print dialog open.
  if (req.body.then === 'print') return res.redirect(`/proformas/${proforma.id}/print?print=1`);
  req.session.flash = { type: 'success', text: `${proforma.number} marked as sent. It can’t be changed now; use “Revise” if the customer wants changes.` };
  res.redirect(`/proformas/${proforma.id}`);
});

router.post('/proformas/:id/accept', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  await proformas.closeProforma(proforma.id, { status: 'accepted' }, req);
  if (proforma.for_job_id) {
    req.session.flash = { type: 'success', text: `${proforma.number} accepted. It is now job ${proforma.for_job_number}’s proforma: the work follows its lines, and stores can issue materials.`,
      actions: [{ label: `Open ${proforma.for_job_number}`, href: `/jobs/${proforma.for_job_id}`, icon: 'wrench', primary: true }] };
    return res.redirect(`/proformas/${proforma.id}`);
  }
  req.session.flash = {
    type: 'success', text: `${proforma.number} accepted.${proforma.enquiry_id ? ` Enquiry ${proforma.enquiry_number} closed as won.` : ''}`,
    // One click opens the job when its vehicle is already checked in here; otherwise the proforma page says what's needed.
    actions: (req.user.can('jobs.manage') || req.user.can('quotations.manage')) && proforma.vehicle_id && !(await jobStart(req, proforma)).startBlock
      ? [{ label: 'Open the job', post: `/proformas/${proforma.id}/job`, icon: 'wrench', primary: true }] : [],
  };
  res.redirect(`/proformas/${proforma.id}`);
});

router.post('/proformas/:id/decline', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  const reason = String(req.body.reason === 'other' ? req.body.other_reason ?? '' : req.body.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 255) {
    req.session.flash = { type: 'warning', text: 'Say why it was declined (3 to 255 characters).' };
    return res.redirect(`/proformas/${proforma.id}`);
  }
  await proformas.closeProforma(proforma.id, { status: 'declined', reason }, req);
  req.session.flash = { type: 'warning', text: `${proforma.number} declined. You can still revise it if they come back.` };
  res.redirect(`/proformas/${proforma.id}`);
});

router.post('/proformas/:id/revise', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  const { id, number } = await proformas.reviseProforma(proforma.id, req);
  req.session.flash = { type: 'success', text: `${number} made from ${proforma.number}. Change what the customer asked for, then mark it as sent.` };
  res.redirect(`/proformas/${id}/edit`);
});

// The paper proforma, filled in: an A4 page to print or save as PDF.
router.get('/proformas/:id/print', manage, async (req, res) => {
  const proforma = await loadProforma(req);
  res.render('proformas/views/print', {
    layout: false,
    title: fileTitle(`Proforma ${proforma.number}`, proforma.customer_name), // also the PDF's file name
    proforma, company: config.company,
    vat: proformas.vatIn(proforma.total), vatRate: config.vatRate,
    signs: await staffSignatures({ by: proforma.created_by }), // who prepared it
    autoPrint: req.query.print === '1' && proforma.status !== 'draft',
  });
});

// From an enquiry. A prospect stays a prospect: they become a customer only when they accept the
// proforma (sheet: no customer record for callers who never buy). Their phone is needed to add them then.
router.post('/enquiries/:id/proforma', manage, async (req, res) => {
  const enquiry = await enquiries.getEnquiry(Number(req.params.id));
  if (!enquiry) throw httpError(404, 'That enquiry doesn’t exist.');
  if (!enquiry.customer_id && !enquiry.caller_phone) {
    req.session.flash = { type: 'warning', text: 'Add the caller’s phone number first (Edit): they are added as a customer from it when they accept.' };
    return res.redirect(`/enquiries/${enquiry.id}`);
  }
  res.redirect(`/proformas/new?enquiry=${enquiry.id}`);
});

// "Copy from another proforma" (Tom Select)
router.get('/api/proformas', manage, async (req, res) => {
  res.json(await proformas.lookupProformas(String(req.query.q ?? '').slice(0, 60)));
});

router.get('/api/proformas/vehicles', manage, async (req, res) => {
  const id = Number(req.query.customer_id);
  res.json(id ? await enquiries.vehicleOptions(id) : []);
});
