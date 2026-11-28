import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { history } from '../../core/audit.js';
import { check, httpError, optionalText } from '../../core/validate.js';
import { SHEET_UNITS } from '../../core/sheet.js';
import * as bending from './bending.js';
import { plates } from './offcuts.js';

// Inventory → Bending (client meeting 2026-11-29): sheets out to the bending area and back as bent parts,
// offcuts and waste. Stores and stock managers. See bending.js.

export const router = Router();
const see = canAny('inventory.manage', 'stores.issue', 'purchasing.manage', 'purchasing.approve');
const record = canAny('stores.issue', 'inventory.manage');
const SHOWS = ['at_bending', 'returned', 'all'];
const ROWS = 6; // blank rows on the forms; empty ones are skipped

const list = (body, key) => [].concat(body[key] ?? []).map((v) => String(v ?? '').trim());
const number = (v) => Number(String(v ?? '').replace(/[,\s]/g, ''));

function needSite(req) {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
}

router.get('/inventory/bending', see, async (req, res) => {
  needSite(req);
  const show = SHOWS.includes(req.query.show) ? req.query.show : 'at_bending';
  const siteIds = req.user.sites.map((s) => s.id);
  res.render('stock/views/bending-list', {
    title: 'Bending', show, list: await bending.listRuns({ siteIds, show }), counts: await bending.counts(siteIds), statuses: bending.STATUSES,
    canRecord: req.user.can('stores.issue') || req.user.can('inventory.manage'),
  });
});

// ---------- send ----------

const sendSchema = z.object({
  purpose: z.enum(['job', 'stock'], { message: 'Is it for a job, or for stock?' }),
  job_id: z.union([z.literal(''), z.coerce.number().int().positive()]).optional().transform((v) => (v ? v : null)),
  bender: z.string().trim().min(2, 'Who is bending it? e.g. Own bending area, or the bender’s name').max(150),
  notes: optionalText(500),
});

async function renderSend(req, res, { status = 200, values, errors = {} }) {
  res.status(status).render('stock/views/bending-send', {
    title: 'Send to bending', values, errors, rows: ROWS,
    sheets: await bending.availableSheets(req.site.id),
    jobs: await bending.jobChoices(req.site.id),
  });
}

router.get('/inventory/bending/new', record, async (req, res) => {
  needSite(req);
  const job = req.query.job ? String(Number(req.query.job)) : '';
  await renderSend(req, res, { values: { purpose: job ? 'job' : '', job_id: job, bender: '', notes: '', sheet_balance_id: [], sheet_quantity: [] } });
});

router.post('/inventory/bending', record, async (req, res) => {
  needSite(req);
  const values = { ...req.body, sheet_balance_id: list(req.body, 'sheet_balance_id'), sheet_quantity: list(req.body, 'sheet_quantity') };
  const { data, errors } = check(sendSchema, req.body);
  const all = { ...errors };
  if (data?.purpose === 'job' && !data.job_id) all.job_id = 'Choose the job it is for';
  const lines = values.sheet_balance_id.map((id, i) => ({ balance_id: Number(id), quantity: number(values.sheet_quantity[i] || '1') })).filter((l) => l.balance_id);
  if (!lines.length) all.lines = 'Choose the sheets going to bending';
  if (Object.keys(all).length) return renderSend(req, res, { status: 422, values, errors: all });
  try {
    const { id, number: no } = await bending.sendToBending({ siteId: req.site.id, purpose: data.purpose, jobId: data.purpose === 'job' ? data.job_id : null, bender: data.bender, notes: data.notes, lines }, req);
    req.session.flash = { type: 'success', text: `${no}: sheets out to ${data.bender}. Record what comes back on the run when it returns.` };
    res.redirect(`/inventory/bending/${id}`);
  } catch (err) {
    if (!err.field) throw err;
    await renderSend(req, res, { status: 422, values, errors: { [err.field]: err.message } });
  }
});

// ---------- one run, its return, cancelling ----------

async function loadRun(req) {
  const run = await bending.getRun(Number(req.params.id));
  if (!run || !req.user.sites.some((s) => s.id === run.site_id)) throw httpError(404, 'That bending run isn’t at your sites.');
  return run;
}

async function renderRun(req, res, run, { status = 200, values = {}, errors = {} } = {}) {
  res.status(status).render('stock/views/bending-run', {
    title: run.number, run, statuses: bending.STATUSES, values, errors, rows: ROWS, units: SHEET_UNITS,
    plates: await plates(), partItems: run.purpose === 'stock' ? await bending.partItems() : [],
    entries: await history('bending_run', run.id),
    canRecord: (req.user.can('stores.issue') || req.user.can('inventory.manage')) && run.status === 'at_bending',
    canSeeCost: req.user.can('inventory.manage') || req.user.can('stores.issue'),
  });
}

router.get('/inventory/bending/:id', see, async (req, res) => {
  await renderRun(req, res, await loadRun(req));
});

router.post('/inventory/bending/:id/return', record, async (req, res) => {
  const run = await loadRun(req);
  const values = req.body;
  const errors = {};
  const descriptions = list(req.body, 'part_description');
  const partItemIds = list(req.body, 'part_item_id');
  const partQty = list(req.body, 'part_quantity');
  const parts = [];
  descriptions.forEach((d, i) => {
    const itemId = Number(partItemIds[i]) || null;
    if (!d && !itemId && !partQty[i]) return;
    const q = number(partQty[i] || '1');
    if (!(q > 0)) errors.parts ??= `Part line ${i + 1}: how many?`;
    else if (!itemId && d.length < 2) errors.parts ??= `Part line ${i + 1}: say what it is`;
    else parts.push({ description: d.slice(0, 200), quantity: q, item_id: itemId });
  });
  if (!parts.length) errors.parts ??= 'Say what came back: at least one bent part';
  const offcuts = [];
  list(req.body, 'offcut_item_id').forEach((id, i) => {
    const itemId = Number(id) || null;
    const length = number(list(req.body, 'offcut_length')[i]);
    const width = number(list(req.body, 'offcut_width')[i]);
    if (!itemId && !length && !width) return;
    if (!itemId || !(length > 0) || !(width > 0)) { errors.offcuts ??= `Offcut line ${i + 1}: plate, length and width`; return; }
    const unit = SHEET_UNITS.includes(list(req.body, 'offcut_unit')[i]) ? list(req.body, 'offcut_unit')[i] : 'ft';
    const count = Math.max(1, Math.min(50, Math.round(number(list(req.body, 'offcut_count')[i] || '1')) || 1));
    offcuts.push({ item_id: itemId, length, width, unit, count });
  });
  const waste = req.body.waste_sq_ft === '' || req.body.waste_sq_ft === undefined ? 0 : number(req.body.waste_sq_ft);
  if (!(waste >= 0)) errors.waste_sq_ft = 'Check the waste';
  const charge = req.body.bending_charge === '' || req.body.bending_charge === undefined ? 0 : number(req.body.bending_charge);
  if (!(charge >= 0)) errors.bending_charge = 'Check the amount';
  if (Object.keys(errors).length) return renderRun(req, res, run, { status: 422, values, errors });
  try {
    const { partsValue } = await bending.returnRun(run.id, { parts, offcuts, waste_sq_ft: waste, bending_charge: charge, note: String(req.body.return_note ?? '').trim().slice(0, 500) || null }, req);
    req.session.flash = { type: 'success', text: `${run.number} is back. Bent parts cost KES ${partsValue.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${run.job_id ? `, charged to ${run.job_number}` : ', in stock'}.` };
    res.redirect(`/inventory/bending/${run.id}`);
  } catch (err) {
    if (!err.field) throw err;
    await renderRun(req, res, run, { status: 422, values, errors: { [err.field]: err.message } });
  }
});

router.post('/inventory/bending/:id/cancel', record, async (req, res) => {
  const run = await loadRun(req);
  try {
    await bending.cancelRun(run.id, req.body.reason, req);
    req.session.flash = { type: 'success', text: `${run.number} cancelled: its sheets are back in the store.` };
  } catch (err) {
    if (!err.expose) throw err;
    req.session.flash = { type: 'warning', text: err.message };
  }
  res.redirect(`/inventory/bending/${run.id}`);
});
