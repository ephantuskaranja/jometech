import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { history } from '../../core/audit.js';
import { isDay, localDay } from '../../core/dates.js';
import { check, httpError, optionalText } from '../../core/validate.js';
import * as orders from './service.js';
import * as requests from './requests.js';
import { readLines, blankRow, rowsOf } from './lines.js';
import { listCategories } from '../items/service.js';
import * as materialLists from './material-lists.js';
import { supplierOptions } from '../suppliers/service.js';

// Purchase requests: the workshop asks for materials, a manager chooses the suppliers and approves, which makes the orders.

export const router = Router();
const view = canAny('purchasing.request', 'purchasing.manage', 'purchasing.approve');
const ask = canAny('purchasing.request', 'purchasing.manage');
const approve = canAny('purchasing.approve');

const schema = z.object({
  needed_by: z.string().trim().optional().refine((v) => !v || isDay(v), 'Check the date').transform((v) => v || null),
  notes: optionalText(1000),
});

const worksAt = (req, siteId) => req.user.sites.some((s) => s.id === siteId);
const isOwn = (req, r) => r.requested_by === req.user.id;
/** Whoever asked may change or withdraw it; so may stores. */
const mayChange = (req, r) => isOwn(req, r) || req.user.can('purchasing.manage');

async function loadRequest(req) {
  const id = Number(req.params.id);
  const request = Number.isInteger(id) ? await requests.getRequest(id) : null;
  if (!request) throw httpError(404, 'That purchase request doesn’t exist.');
  if (!worksAt(req, request.site_id)) throw httpError(403, `${request.number} belongs to ${request.site_name}, which isn’t one of your sites.`);
  return request;
}

async function renderForm(req, res, { status = 200, request = null, values, rows = [], errors = {}, from = null, forJob = '' }) {
  const canAddItems = req.user.can('purchasing.manage') || req.user.can('inventory.manage');
  res.status(status).render('purchasing/views/request-form', {
    title: request ? `Edit ${request.number}` : 'Ask for materials',
    request, values, errors, canAddItems,
    rows: rows.length ? rows : [blankRow()],
    items: await orders.itemOptions(),
    jobs: await orders.jobOptions(req.user.sites.map((s) => s.id)),
    categories: canAddItems ? await listCategories() : [],
    willApprove: req.user.can('purchasing.approve'),
    today: localDay(),
    // Templates (× how many builds) add their lines; a request can hold several. Lines are "for" the job when there is one.
    materialLists: await materialLists.listLists(),
    from, job: String(req.query.job ?? '').slice(0, 30), forJob,
  });
}

async function validate(body) {
  const { data, errors } = check(schema, body);
  const { rows, lines, error } = await readLines(body, { prices: false });
  const all = { ...errors, ...(error ? { lines: error } : {}) };
  if (data?.needed_by && data.needed_by < localDay()) all.needed_by = 'That date has passed';
  if (data) data.lines = lines;
  return { data, rows, errors: all };
}

router.get('/purchase-requests', view, async (req, res) => {
  const q = String(req.query.q ?? '').slice(0, 60);
  // Approvers land on what waits for them.
  const start = req.user.can('purchasing.approve') ? 'pending' : 'all';
  const tab = requests.TABS.includes(req.query.show) ? req.query.show : start;
  const siteIds = req.user.sites.map((s) => s.id);
  res.render('purchasing/views/requests', {
    title: 'Purchase requests', tab, q,
    list: await requests.listRequests({ siteIds, tab, q }),
    counts: await requests.countByTab(siteIds),
    stateOf: requests.stateOf,
    canAsk: req.user.can('purchasing.request') || req.user.can('purchasing.manage'),
  });
});

router.get('/purchase-requests/new', ask, async (req, res) => {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  // From a job's page: the job is filled in as what it's for.
  const job = req.query.job ? (await orders.jobOptions(req.user.sites.map((s) => s.id))).find((j) => j.number === req.query.job) : null;
  const forText = job ? `${job.number} ${job.customer_name}` : '';
  let rows = job ? [{ ...blankRow(), for: forText }] : [];
  // From a template (its Use button): its lines for that many builds, "for" the job when there is one, else the template.
  let from = null;
  if (req.query.list) {
    const list = await materialLists.getList(Number(req.query.list));
    if (!list) throw httpError(404, 'That template doesn’t exist.');
    const times = Number(req.query.times ?? 1);
    if (!Number.isInteger(times) || times < 1 || times > materialLists.MAX_TIMES) throw httpError(400, `How many builds? A whole number from 1 to ${materialLists.MAX_TIMES}.`);
    const label = materialLists.labelOf(list, times);
    rows = rowsOf(materialLists.multiplied(list, times)).map((r) => ({ ...r, for: forText || label, tpl: label, tplId: list.id }));
    from = { id: list.id, name: list.name, times, skipped: list.lines.length - rows.length };
  }
  await renderForm(req, res, { values: { needed_by: '', notes: from ? `From template: ${materialLists.labelOf(from, from.times)}` : '' }, rows, from, forJob: forText });
});

router.post('/purchase-requests', ask, async (req, res) => {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  const values = { needed_by: '', notes: '', ...req.body };
  const { data, rows, errors } = await validate(req.body);
  if (Object.keys(errors).length) return renderForm(req, res, { status: 422, values, rows, errors });
  const { id, number } = await requests.createRequest(data, req);
  const approver = req.user.can('purchasing.approve'); // their own request: straight on to choosing the supplier
  req.session.flash = { type: 'success', text: approver ? `${number} saved. Now choose who to buy from.` : `${number} sent for approval.` };
  res.redirect(`/purchase-requests/${id}${approver ? '/approve' : ''}`);
});

router.get('/purchase-requests/:id', view, async (req, res) => {
  const request = await loadRequest(req);
  res.render('purchasing/views/request', {
    title: request.number, request, state: requests.stateOf(request), orderStatuses: orders.STATUSES,
    entries: await history('purchase_request', request.id),
    canChange: mayChange(req, request),
    canApprove: req.user.can('purchasing.approve'),
    canSeeOrders: req.user.can('purchasing.manage') || req.user.can('purchasing.approve'),
    canSeeJobs: req.user.can('jobs.view') || req.user.can('jobs.progress') || req.user.can('jobs.manage'),
  });
});

router.get('/purchase-requests/:id/edit', ask, async (req, res) => {
  const request = await loadRequest(req);
  if (!mayChange(req, request)) throw httpError(403, `Only whoever asked, or stores, can change ${request.number}.`);
  const why = requests.whyNotEditable(request);
  if (why) throw httpError(409, why);
  await renderForm(req, res, { request, values: { needed_by: request.needed_by ?? '', notes: request.notes ?? '' }, rows: rowsOf(request.lines) });
});

router.post('/purchase-requests/:id', ask, async (req, res) => {
  const request = await loadRequest(req);
  if (!mayChange(req, request)) throw httpError(403, `Only whoever asked, or stores, can change ${request.number}.`);
  const values = { needed_by: '', notes: '', ...req.body };
  const { data, rows, errors } = await validate(req.body);
  if (Object.keys(errors).length) return renderForm(req, res, { status: 422, request, values, rows, errors });
  await requests.updateRequest(request.id, data, req);
  req.session.flash = { type: 'success', text: `Saved changes to ${request.number}.` };
  res.redirect(`/purchase-requests/${request.id}`);
});

const reasonOf = (req) => String(req.body.reason ?? '').trim();
const badReason = (reason) => reason.length < 3 || reason.length > 255;

// ---------- approving: a supplier for each item ----------

const toNumber = (v) => Number(String(v ?? '').replace(/[,\s]/g, ''));
const fits = (n, decimals) => Math.abs(n * 10 ** decimals - Math.round(n * 10 ** decimals)) < 1e-6;
const inRange = (n, min) => Number.isFinite(n) && n >= min && n <= 9_999_999;
const SWITCHED_OFF = 'This item has been switched off: leave it out';

function problemWith(line, asked) {
  if (!asked.item_active) return SWITCHED_OFF;
  if (!inRange(line.quantity, 0.001) || !fits(line.quantity, 3)) return 'Check the quantity';
  if (asked.priced_by === 'area' && !Number.isInteger(line.quantity)) return 'Plates are ordered in whole pieces';
  if (line.unit_price !== null && (!inRange(line.unit_price, 0) || !fits(line.unit_price, 2))) return 'Check the price';
  return line.supplier_id ? null : 'Choose the supplier';
}

/** What was chosen: the lines for approveRequest, what was typed (to show again), and the problems, by line id. */
function readChoices(body, waiting) {
  const [ids, suppliers, quantities, prices, left] = ['line_id', 'line_supplier', 'line_quantity', 'line_price', 'line_left']
    .map((key) => [].concat(body[key] ?? []).map((v) => String(v ?? '').trim()));
  const typed = new Map();
  const problems = {};
  const lines = ids.map((raw, i) => {
    const line = { id: Number(raw), supplier_id: Number(suppliers[i]) || null, quantity: toNumber(quantities[i]), unit_price: prices[i] ? toNumber(prices[i]) : null, left_out: left[i] === '1' };
    typed.set(line.id, { supplier: suppliers[i] ?? '', quantity: quantities[i] ?? '', price: prices[i] ?? '', left: line.left_out });
    const asked = waiting.find((l) => l.id === line.id); // none: not waiting any more, which approveRequest reports
    const problem = asked && !line.left_out ? problemWith(line, asked) : null;
    if (problem) problems[line.id] = problem;
    return line;
  });
  return { lines, typed, problems };
}

const waitingLines = (request) => request.lines.filter((l) => !l.order_id && !l.left_out);

async function renderApprove(req, res, request, { status = 200, typed = new Map(), problems = {}, error = null, main = '' } = {}) {
  const waiting = waitingLines(request);
  const last = await requests.lastBought(waiting.map((l) => l.item_id));
  const suppliers = await supplierOptions([main, ...[...typed.values()].map((t) => t.supplier)]);
  const option = (id) => suppliers.find((s) => s.value === id) ?? null;
  res.status(status).render('purchasing/views/request-approve', {
    title: `Approve ${request.number}`, request, error, main: option(main),
    rows: waiting.map((l) => {
      const t = typed.get(l.id);
      const area = l.priced_by === 'area';
      return {
        id: l.id, name: l.item_name, area, each: Number(l.area_sq_ft ?? 1), unit: area ? 'pcs' : l.item_unit,
        size: l.size_unit ? `${Number(l.length)} × ${Number(l.width)} ${l.size_unit}` : '', for: l.job_number ?? l.for_text ?? '',
        asked: String(Number(l.quantity)), quantity: t?.quantity ?? String(Number(l.quantity)), price: t?.price ?? '', left: t?.left ?? false,
        own: t && t.supplier !== main ? option(t.supplier) : null,
        last: last[l.item_id] ?? null, problem: problems[l.id] ?? (l.item_active ? '' : SWITCHED_OFF),
      };
    }),
    open: (await requests.unsentOrders(request.site_id)).map((o) => ({ id: o.id, number: o.number, supplier: String(o.supplier_id) })),
    canAddSuppliers: req.user.can('purchasing.manage'),
  });
}

router.get('/purchase-requests/:id/approve', approve, async (req, res) => {
  const request = await loadRequest(req);
  if (request.status !== 'pending') return res.redirect(`/purchase-requests/${request.id}`);
  await renderApprove(req, res, request);
});

router.post('/purchase-requests/:id/approve', approve, async (req, res) => {
  const request = await loadRequest(req);
  const { lines, typed, problems } = readChoices(req.body, waitingLines(request));
  const main = String(req.body.supplier_id ?? '');
  if (request.status === 'pending' && Object.keys(problems).length) {
    return renderApprove(req, res, request, { status: 422, typed, problems, main, error: 'Nothing is approved yet: check the items marked below.' });
  }
  const join = [].concat(req.body.join ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  let done;
  try {
    done = await requests.approveRequest(request.id, { lines, join }, req);
  } catch (err) {
    const now = err.status === 409 ? await requests.getRequest(request.id) : null;
    if (now?.status !== 'pending') throw err;
    return renderApprove(req, res, now, { status: 409, typed, main, error: err.message });
  }
  const said = done.orders.map((o) => `${o.added ? 'added to ' : ''}${o.number} for ${o.supplier_name}`).join(', ');
  req.session.flash = { type: 'success', text: `${done.number} approved: ${said}.` };
  res.redirect(`/purchase-requests/${request.id}`);
});

router.post('/purchase-requests/:id/decline', approve, async (req, res) => {
  const request = await loadRequest(req);
  const reason = reasonOf(req);
  if (badReason(reason)) {
    req.session.flash = { type: 'warning', text: 'Say why it is declined (3 to 255 characters), so whoever asked knows.' };
    return res.redirect(`/purchase-requests/${request.id}`);
  }
  await requests.declineRequest(request.id, reason, req);
  req.session.flash = { type: 'warning', text: `${request.number} declined.` };
  res.redirect(`/purchase-requests/${request.id}`);
});

router.post('/purchase-requests/:id/cancel', ask, async (req, res) => {
  const request = await loadRequest(req);
  if (!mayChange(req, request)) throw httpError(403, `Only whoever asked, or stores, can cancel ${request.number}.`);
  const reason = reasonOf(req);
  if (badReason(reason)) {
    req.session.flash = { type: 'warning', text: 'Say why it is no longer needed (3 to 255 characters).' };
    return res.redirect(`/purchase-requests/${request.id}`);
  }
  await requests.cancelRequest(request.id, reason, req);
  req.session.flash = { type: 'warning', text: `${request.number} cancelled.` };
  res.redirect(`/purchase-requests/${request.id}`);
});
