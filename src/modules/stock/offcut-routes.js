import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { check, httpError, optionalId, optionalText } from '../../core/validate.js';
import { SHEET_UNITS } from '../../core/sheet.js';
import * as offcuts from './offcuts.js';
import { getJob } from '../jobs/service.js';

// Inventory → Offcuts (client meeting 2026-11-29): each piece left of a plate, back in stock with its size,
// value and where it came from; issued like any sheet. "Record offcuts": from a job (its cost goes down) or
// already in the store. Stores and stock managers.

export const router = Router();
const see = canAny('inventory.manage', 'stores.issue', 'purchasing.manage', 'purchasing.approve');
const record = canAny('stores.issue', 'inventory.manage');
const SHOWS = ['in_stock', 'used', 'all'];

const positive = (message) => z.coerce.number({ message }).positive(message).max(100000, 'Check the size');
const schema = z.object({
  item_id: z.coerce.number({ message: 'Choose the plate' }).int().positive('Choose the plate'),
  length: positive('Enter the length'),
  width: positive('Enter the width'),
  size_unit: z.enum(SHEET_UNITS).catch('ft'),
  count: z.union([z.literal(''), z.coerce.number().int().min(1, 'At least 1').max(50, 'Up to 50 at a time')]).optional().transform((v) => (v ? v : 1)),
  job_id: optionalId(),
  coming_from: optionalText(150),
  note: optionalText(255),
});
const BLANK = { item_id: '', length: '', width: '', size_unit: 'ft', count: '1', job_id: '', coming_from: '', note: '' };

function needSite(req) {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
}

router.get('/inventory/offcuts', see, async (req, res) => {
  needSite(req);
  const show = SHOWS.includes(req.query.show) ? req.query.show : 'in_stock';
  const q = String(req.query.q ?? '').slice(0, 60);
  const siteIds = req.user.sites.map((s) => s.id);
  res.render('stock/views/offcuts', {
    title: 'Offcuts', show, q,
    list: await offcuts.listOffcuts({ siteIds, show, q }),
    counts: await offcuts.counts(siteIds),
    sources: offcuts.SOURCES,
    canRecord: req.user.can('stores.issue') || req.user.can('inventory.manage'),
    canSeeCost: req.user.can('inventory.manage') || req.user.can('stores.issue'),
  });
});

async function renderForm(req, res, { status = 200, values, errors = {} }) {
  const job = values.job_id ? await getJob(Number(values.job_id)) : null;
  res.status(status).render('stock/views/offcut-form', {
    title: 'Record offcuts', values, errors, job, units: SHEET_UNITS,
    plates: await offcuts.plates(),
  });
}

router.get('/inventory/offcuts/new', record, async (req, res) => {
  needSite(req);
  await renderForm(req, res, { values: { ...BLANK, job_id: req.query.job ? String(Number(req.query.job)) : '' } });
});

router.post('/inventory/offcuts', record, async (req, res) => {
  needSite(req);
  const values = { ...BLANK, ...req.body };
  const { data, errors: invalid } = check(schema, req.body);
  const errors = { ...invalid };
  // Not from a job: where they are coming from is the only record of it.
  if (!Number(values.job_id) && !String(values.coming_from ?? '').trim()) errors.coming_from ??= 'Say where they are coming from';
  if (Object.keys(errors).length) return renderForm(req, res, { status: 422, values, errors });
  try {
    const { numbers, value } = await offcuts.recordOffcuts({
      siteId: req.site.id, itemId: data.item_id, length: data.length, width: data.width, unit: data.size_unit,
      count: data.count, jobId: data.job_id, comingFrom: data.coming_from, note: data.note,
    }, req);
    req.session.flash = { type: 'success', text: `${numbers.length === 1 ? `Offcut ${numbers[0]}` : `${numbers.length} offcuts (${numbers[0]} to ${numbers.at(-1)})`} back in stock, worth KES ${value.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${data.job_id ? '; the job’s material cost is lower by that' : ''}.` };
    res.redirect(data.job_id ? `/jobs/${data.job_id}` : '/inventory/offcuts');
  } catch (err) {
    if (!err.field) throw err;
    await renderForm(req, res, { status: 422, values, errors: { [err.field]: err.message } });
  }
});
