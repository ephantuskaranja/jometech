import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { check, httpError, optionalText } from '../../core/validate.js';
import * as orders from './service.js';
import * as lists from './material-lists.js';
import { readLines, blankRow, rowsOf } from './lines.js';
import { listCategories } from '../items/service.js';
import { DRAFT_ORDERS, PURCHASE_REQUESTS } from '../../core/access.js';

// Templates: what one build takes, to fill a purchase request, or a draft order while requests are switched off
// (Purchasing → Orders → Templates then).

export const router = Router();
const view = canAny('purchasing.request', 'purchasing.manage', 'purchasing.approve', 'purchasing.draft');
const keep = canAny('purchasing.manage', 'purchasing.approve');

const schema = z.object({
  name: z.string().trim().min(2, 'Give it a name, e.g. New tipper body').max(80, 'Keep the name to 80 characters'),
  description: optionalText(255),
});

async function loadList(req) {
  const id = Number(req.params.id);
  const list = Number.isInteger(id) ? await lists.getList(id) : null;
  if (!list) throw httpError(404, 'That template doesn’t exist.');
  return list;
}

async function renderForm(req, res, { status = 200, list = null, values, rows = [], errors = {} }) {
  const canAddItems = req.user.can('purchasing.manage') || req.user.can('inventory.manage');
  res.status(status).render('purchasing/views/material-list-form', {
    title: list ? `Edit ${list.name}` : 'New template',
    list, values, errors, canAddItems,
    rows: rows.length ? rows : [blankRow()],
    items: await orders.itemOptions(),
    categories: canAddItems ? await listCategories() : [],
  });
}

async function validate(body) {
  const { data, errors } = check(schema, body);
  const { rows, lines, error } = await readLines(body, { prices: false });
  const all = { ...errors, ...(error ? { lines: error } : {}) };
  if (data) data.lines = lines;
  return { data, rows, errors: all };
}

router.get('/material-lists', view, async (req, res) => {
  res.render('purchasing/views/material-lists', {
    title: 'Templates',
    list: await lists.listLists(),
    canKeep: req.user.can('purchasing.manage') || req.user.can('purchasing.approve'),
    canAsk: PURCHASE_REQUESTS ? req.user.can('purchasing.request') || req.user.can('purchasing.manage') : DRAFT_ORDERS.some((p) => req.user.can(p)),
    onOrders: !PURCHASE_REQUESTS,
  });
});

// One template's lines for that many builds, added to a purchase request on the page (Add to the request).
router.get('/api/material-lists/:id', view, async (req, res) => {
  const id = Number(req.params.id);
  const list = Number.isInteger(id) ? await lists.getList(id) : null;
  if (!list) return res.status(404).json({ error: 'That template doesn’t exist any more.' });
  const times = Number(req.query.times ?? 1);
  if (!Number.isInteger(times) || times < 1 || times > lists.MAX_TIMES) return res.status(400).json({ error: `How many? A whole number from 1 to ${lists.MAX_TIMES}.` });
  const rows = rowsOf(lists.multiplied(list, times));
  res.json({ id: list.id, name: list.name, label: lists.labelOf(list, times), rows, skipped: list.lines.length - rows.length });
});

router.get('/material-lists/new', keep, (req, res) => renderForm(req, res, { values: { name: '', description: '' } }));

router.post('/material-lists', keep, async (req, res) => {
  const values = { name: '', description: '', ...req.body };
  const { data, rows, errors } = await validate(req.body);
  if (Object.keys(errors).length) return renderForm(req, res, { status: 422, values, rows, errors });
  try {
    await lists.createList(data, req);
  } catch (err) {
    if (err.status !== 409) throw err;
    return renderForm(req, res, { status: 422, values, rows, errors: { name: err.message } });
  }
  req.session.flash = { type: 'success', text: `Template “${data.name}” saved. ${PURCHASE_REQUESTS ? 'Use it on Ask for materials.' : 'Use it on a new purchase order.'}` };
  res.redirect('/material-lists');
});

router.get('/material-lists/:id/edit', keep, async (req, res) => {
  const list = await loadList(req);
  await renderForm(req, res, { list, values: { name: list.name, description: list.description ?? '' }, rows: rowsOf(list.lines) });
});

router.post('/material-lists/:id', keep, async (req, res) => {
  const list = await loadList(req);
  const values = { name: '', description: '', ...req.body };
  const { data, rows, errors } = await validate(req.body);
  if (Object.keys(errors).length) return renderForm(req, res, { status: 422, list, values, rows, errors });
  try {
    await lists.updateList(list.id, data, req);
  } catch (err) {
    if (err.status !== 409) throw err;
    return renderForm(req, res, { status: 422, list, values, rows, errors: { name: err.message } });
  }
  req.session.flash = { type: 'success', text: `Saved changes to “${data.name}”.` };
  res.redirect('/material-lists');
});

router.post('/material-lists/:id/delete', keep, async (req, res) => {
  const list = await loadList(req);
  await lists.deleteList(list.id, req);
  req.session.flash = { type: 'warning', text: `Template “${list.name}” deleted. Requests already made from it keep their lines.` };
  res.redirect('/material-lists');
});
