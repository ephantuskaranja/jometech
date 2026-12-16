import { db } from '../../core/db.js';
import { countTabs } from '../../core/count-tabs.js';
import { audit } from '../../core/audit.js';
import { localDay } from '../../core/dates.js';
import { nextNumber } from '../../core/numbering.js';
import { httpError } from '../../core/validate.js';
import { addTo, combine, lineKey } from './combine.js';

// Purchase requests: the workshop asks for materials. Whoever asks doesn't name a supplier.
//
//   pending ──▶ ordered        (declined; or cancelled before it is ordered)
//
// A manager (purchasing.approve) chooses a supplier for each item while approving, which makes the orders,
// already approved: one per supplier, or added to that supplier's approved order if it hasn't been sent yet.
// When one of those orders is cancelled, its items wait for a supplier again; the others stay ordered.

export const STATUSES = {
  pending: { label: 'Waiting for approval', tone: 'warn' },
  ordered: { label: 'Ordered', tone: 'ok' },
  declined: { label: 'Declined', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** The pill. `ordered_lines`: how many of its items are on an order; with others still waiting, it is part ordered. */
export const stateOf = (r) => (r.status === 'pending' && Number(r.ordered_lines) ? { label: 'Part ordered', tone: 'warn' } : STATUSES[r.status]);

export const TABS = ['pending', 'ordered', 'all'];

const lineCount = (lines) => `${lines.length} line${lines.length === 1 ? '' : 's'}`;

async function writeLines(trx, requestId, lines) {
  await trx('purchase_request_lines').where({ request_id: requestId }).delete();
  await trx('purchase_request_lines').insert(lines.map((l, i) => ({ ...l, request_id: requestId, sort_order: i + 1 })));
}

/** @returns {Promise<{ id: number, number: string }>} */
export async function createRequest(input, actor) {
  return db.transaction(async (trx) => {
    const number = await nextNumber(trx, 'request');
    const [id] = await trx('purchase_requests').insert({ number, site_id: actor.site.id, needed_by: input.needed_by, notes: input.notes, requested_by: actor.user.id });
    await writeLines(trx, id, input.lines);
    await audit(trx, actor, { entity: 'purchase_request', id, action: 'create', summary: lineCount(input.lines) });
    return { id, number };
  });
}

async function lock(trx, id) {
  const request = await trx('purchase_requests').where({ id }).forUpdate().first();
  if (!request) throw httpError(404, 'That purchase request doesn’t exist.');
  return request;
}
const wrongStatus = (r, doing) => httpError(409, `${r.number} is ${STATUSES[r.status].label.toLowerCase()}, so it can’t be ${doing}.`);
const partOrdered = (trx, id) => trx('purchase_request_lines').where({ request_id: id }).whereNotNull('order_id').first('id');

/** Why this request (from getRequest) can't be changed, or null. */
export function whyNotEditable(r) {
  if (r.status !== 'pending') return `${r.number} is ${STATUSES[r.status].label.toLowerCase()}, so it can’t be changed.`;
  return Number(r.ordered_lines) ? `Part of ${r.number} is already ordered, so it can’t be changed. Ask for anything more in a new request.` : null;
}

/** Only while all of it waits for approval. */
export async function updateRequest(id, input, actor) {
  await db.transaction(async (trx) => {
    const request = await lock(trx, id);
    const why = whyNotEditable({ ...request, ordered_lines: (await partOrdered(trx, id)) ? 1 : 0 });
    if (why) throw httpError(409, why);
    await trx('purchase_requests').where({ id }).update({ needed_by: input.needed_by, notes: input.notes });
    await writeLines(trx, id, input.lines);
    await audit(trx, actor, { entity: 'purchase_request', id, action: 'update', summary: lineCount(input.lines) });
  });
}

// ---------- approving ----------

/** This site's approved orders that the supplier doesn't have yet: items for the same supplier can join them. */
export const unsentOrders = (siteId, trx = db) => trx('purchase_orders as o').where({ 'o.site_id': siteId, 'o.status': 'approved' })
  .whereNotExists(trx('goods_receipts as g').whereRaw('g.order_id = o.id'))
  .whereNotExists(trx('gate_deliveries as d').whereRaw('d.order_id = o.id'))
  .orderBy('o.id').select('o.id', 'o.number', 'o.supplier_id', db.raw('(SELECT COUNT(*) FROM purchase_order_lines l WHERE l.order_id = o.id) AS line_count'));

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Approves a request: its items go on orders, one per supplier, already approved.
 * @param {number} id
 * @param {{ lines: { id: number, supplier_id: number|null, quantity: number, unit_price: number|null, left_out: boolean }[], join: number[] }} input
 *   lines: every item still waiting for a supplier; join: orders not sent yet, to add to instead of making a new one
 * @returns {Promise<{ number: string, orders: { id: number, number: string, supplier_name: string, added: boolean }[] }>}
 */
export async function approveRequest(id, input, actor) {
  return db.transaction(async (trx) => {
    const request = await lock(trx, id);
    if (request.status !== 'pending') throw wrongStatus(request, 'approved');
    const waiting = await trx('purchase_request_lines as l').join('items as i', 'i.id', 'l.item_id')
      .where({ 'l.request_id': id, 'l.left_out': false }).whereNull('l.order_id').orderBy('l.sort_order').select('l.*', 'i.name as item_name');
    const choice = new Map(input.lines.map((l) => [l.id, l]));
    if (choice.size !== waiting.length || waiting.some((l) => !choice.has(l.id))) {
      throw httpError(409, `${request.number} was changed while you were choosing. Check its items again.`);
    }
    const kept = waiting.filter((l) => !choice.get(l.id).left_out);
    if (!kept.length) throw httpError(409, 'Every item is left out. Decline the request instead, and say why.');

    const supplierIds = [...new Set(kept.map((l) => choice.get(l.id).supplier_id))];
    const suppliers = await trx('suppliers').whereIn('id', supplierIds).where({ is_active: true }).select('id', 'name');
    const joinable = input.join.length ? await unsentOrders(request.site_id, trx).whereIn('o.id', input.join).forUpdate() : [];
    const orders = [];
    for (const supplierId of supplierIds) {
      const supplier = suppliers.find((s) => s.id === supplierId);
      if (!supplier) throw httpError(409, 'One of those suppliers has been switched off. Choose another.');
      const mine = kept.filter((l) => choice.get(l.id).supplier_id === supplierId);
      const lines = combine(mine.map((l) => orderLine(l, choice.get(l.id))));
      const open = joinable.find((o) => o.supplier_id === supplierId);
      const order = open ? await addToOrder(trx, open, lines, request, actor) : await makeOrder(trx, supplierId, lines, request, actor);
      await trx('purchase_request_lines').whereIn('id', mine.map((l) => l.id)).update({ order_id: order.id });
      orders.push({ ...order, supplier_name: supplier.name, added: Boolean(open) });
    }

    const notes = orders.map((o) => `${o.added ? 'added to ' : ''}${o.number}`);
    for (const l of waiting) {
      const c = choice.get(l.id);
      if (c.left_out) {
        await trx('purchase_request_lines').where({ id: l.id }).update({ left_out: true });
        notes.push(`${l.item_name} left out`);
      } else if (c.quantity !== Number(l.quantity)) {
        await trx('purchase_request_lines').where({ id: l.id }).update({ quantity: c.quantity });
        notes.push(`${l.item_name} ${Number(l.quantity)} → ${c.quantity}`);
      }
    }
    await trx('purchase_requests').where({ id }).update({ status: 'ordered', decided_by: actor.user.id, decided_at: trx.fn.now() });
    await audit(trx, actor, { entity: 'purchase_request', id, action: 'approved', summary: notes.join(', ').slice(0, 250) });
    return { number: request.number, orders };
  });
}

function orderLine(l, { quantity, unit_price: price }) {
  const { item_id, length, width, size_unit, area_sq_ft, job_id, for_text } = l;
  return { item_id, quantity, length, width, size_unit, area_sq_ft, job_id, for_text, unit_price: price, amount: price === null ? null : round2(quantity * Number(area_sq_ft ?? 1) * price) };
}

const sumOf = (lines) => {
  const priced = lines.filter((l) => l.amount !== null && l.amount !== undefined);
  return priced.length ? round2(priced.reduce((sum, l) => sum + Number(l.amount), 0)) : null;
};

async function makeOrder(trx, supplierId, lines, request, actor) {
  const number = await nextNumber(trx, 'order');
  const today = localDay();
  const [id] = await trx('purchase_orders').insert({
    number, supplier_id: supplierId, site_id: request.site_id, order_date: today,
    expected_on: request.needed_by && request.needed_by >= today ? request.needed_by : null,
    total: sumOf(lines), created_by: actor.user.id, status: 'approved', approved_by: actor.user.id, approved_at: trx.fn.now(),
  });
  await trx('purchase_order_lines').insert(lines.map((l, i) => ({ ...l, order_id: id, sort_order: i + 1 })));
  await audit(trx, actor, { entity: 'purchase_order', id, action: 'create', summary: `from ${request.number}, ${lineCount(lines)}` });
  await audit(trx, actor, { entity: 'purchase_order', id, action: 'po_approved' });
  return { id, number };
}

/** The same item adds to its line, others go below. Whoever adds to the order approves it as it now is. */
async function addToOrder(trx, order, lines, request, actor) {
  const have = await trx('purchase_order_lines').where({ order_id: order.id }).orderBy('sort_order');
  let last = Math.max(0, ...have.map((l) => l.sort_order));
  for (const l of lines) {
    const same = have.find((h) => lineKey(h) === lineKey(l));
    if (same) {
      Object.assign(same, addTo(same, l));
      await trx('purchase_order_lines').where({ id: same.id }).update({ quantity: same.quantity, amount: same.amount, for_text: same.for_text });
    } else {
      last += 1;
      await trx('purchase_order_lines').insert({ ...l, order_id: order.id, sort_order: last });
      have.push(l);
    }
  }
  await trx('purchase_orders').where({ id: order.id }).update({ total: sumOf(have), approved_by: actor.user.id, approved_at: trx.fn.now() });
  await audit(trx, actor, { entity: 'purchase_order', id: order.id, action: 'po_added', summary: `${request.number}, ${lineCount(lines)}` });
  return { id: order.id, number: order.number };
}

/** Declined, or no longer needed. Items already on an order stay ordered: only the rest is dropped. */
async function drop(trx, request, status, fields) {
  const part = await partOrdered(trx, request.id);
  if (part) await trx('purchase_request_lines').where({ request_id: request.id }).whereNull('order_id').update({ left_out: true });
  await trx('purchase_requests').where({ id: request.id }).update({ ...fields, status: part ? 'ordered' : status });
}

export async function declineRequest(id, reason, actor) {
  await db.transaction(async (trx) => {
    const request = await lock(trx, id);
    if (request.status !== 'pending') throw wrongStatus(request, 'declined');
    await drop(trx, request, 'declined', { decided_by: actor.user.id, decided_at: trx.fn.now(), reason });
    await audit(trx, actor, { entity: 'purchase_request', id, action: 'declined', summary: reason });
  });
}

/** Withdrawn by whoever asked, or by stores: no longer needed. */
export async function cancelRequest(id, reason, actor) {
  await db.transaction(async (trx) => {
    const request = await lock(trx, id);
    if (request.status !== 'pending') throw wrongStatus(request, 'cancelled');
    await drop(trx, request, 'cancelled', { reason });
    await audit(trx, actor, { entity: 'purchase_request', id, action: 'pr_cancelled', summary: reason });
  });
}

/** Inside the order's transaction: the order was cancelled, so the items it had wait for a supplier again. */
export async function orderCancelled(trx, order, actor) {
  const ids = await trx('purchase_request_lines').where({ order_id: order.id }).distinct().pluck('request_id');
  if (!ids.length) return;
  await trx('purchase_request_lines').where({ order_id: order.id }).update({ order_id: null });
  await trx('purchase_requests').whereIn('id', ids).update({ status: 'pending', decided_by: null, decided_at: null, reason: null });
  for (const id of ids) await audit(trx, actor, { entity: 'purchase_request', id, action: 'pr_reopened', summary: order.number });
}

// ---------- reading ----------

const ORDERED_LINES = '(SELECT COUNT(l.order_id) FROM purchase_request_lines l WHERE l.request_id = r.id) AS ordered_lines';

export async function getRequest(id) {
  const request = await db('purchase_requests as r')
    .join('sites as s', 's.id', 'r.site_id')
    .leftJoin('users as rq', 'rq.id', 'r.requested_by')
    .leftJoin('users as d', 'd.id', 'r.decided_by')
    .where('r.id', id)
    .first('r.*', 's.name as site_name', 'rq.name as requested_name', 'd.name as decided_name');
  if (!request) return null;
  request.lines = await db('purchase_request_lines as l')
    .join('items as i', 'i.id', 'l.item_id')
    .leftJoin('jobs as j', 'j.id', 'l.job_id')
    .leftJoin('purchase_orders as o', 'o.id', 'l.order_id').leftJoin('suppliers as s', 's.id', 'o.supplier_id')
    .where('l.request_id', id).orderBy('l.sort_order')
    .select('l.*', 'i.name as item_name', 'i.unit as item_unit', 'i.priced_by', 'i.is_active as item_active', 'j.number as job_number',
      'o.number as order_number', 'o.status as order_status', 's.name as supplier_name');
  request.ordered_lines = request.lines.filter((l) => l.order_id).length;
  return request;
}

/** What each item was last ordered for, and from whom, to help choose: item id → { value, label, price }. */
export async function lastBought(itemIds) {
  if (!itemIds.length) return {};
  const bought = () => db('purchase_order_lines as l').join('purchase_orders as o', 'o.id', 'l.order_id').join('suppliers as s', 's.id', 'o.supplier_id');
  const latest = await bought().whereIn('l.item_id', itemIds).whereIn('o.status', ['approved', 'sent', 'partly_received', 'received']).where('s.is_active', true)
    .groupBy('l.item_id').max('l.id as id');
  const rows = await bought().whereIn('l.id', latest.map((r) => r.id)).select('l.item_id', 'l.unit_price', 's.id', 's.name', 's.number');
  return Object.fromEntries(rows.map((r) => [r.item_id, { value: String(r.id), label: `${r.name} (${r.number})`, price: r.unit_price === null ? null : Number(r.unit_price) }]));
}

function tabFilter(q, tab) {
  if (tab !== 'all') q.where('r.status', tab);
}

export function listRequests({ siteIds, tab = 'pending', q = '' }) {
  const query = db('purchase_requests as r')
    .leftJoin('users as u', 'u.id', 'r.requested_by')
    .whereIn('r.site_id', siteIds).orderBy('r.id', 'desc').limit(200)
    .select('r.id', 'r.number', 'r.status', 'r.needed_by', 'r.created_at', 'u.name as requested_name', db.raw(ORDERED_LINES),
      db.raw("(SELECT GROUP_CONCAT(DISTINCT o.number ORDER BY o.id SEPARATOR ', ') FROM purchase_request_lines l JOIN purchase_orders o ON o.id = l.order_id WHERE l.request_id = r.id) AS orders"),
      db.raw("(SELECT GROUP_CONCAT(i.name ORDER BY l.sort_order SEPARATOR ', ') FROM purchase_request_lines l JOIN items i ON i.id = l.item_id WHERE l.request_id = r.id) AS items"),
      db.raw('(SELECT GROUP_CONCAT(DISTINCT j.number) FROM purchase_request_lines l JOIN jobs j ON j.id = l.job_id WHERE l.request_id = r.id) AS jobs'));
  const term = q.trim();
  if (term) {
    query.where((w) => w.where('r.number', 'like', `%${term}%`)
      .orWhereExists(db('purchase_request_lines as l').join('items as i', 'i.id', 'l.item_id').leftJoin('jobs as j', 'j.id', 'l.job_id').whereRaw('l.request_id = r.id')
        .where((x) => x.where('i.name', 'like', `%${term}%`).orWhere('j.number', 'like', `%${term}%`))));
  } else {
    tabFilter(query, tab);
  }
  return query;
}

export function countByTab(siteIds) {
  return countTabs(TABS, (tab) => { const q = db('purchase_requests as r').whereIn('r.site_id', siteIds); tabFilter(q, tab); return q; });
}

/** The requests this order has items from. */
export const requestsOnOrder = (orderId) => db('purchase_requests as r')
  .whereExists(db('purchase_request_lines as l').whereRaw('l.request_id = r.id').where('l.order_id', orderId)).orderBy('r.id').select('r.id', 'r.number');

/** Requests with a line for this job, for its page. */
export function requestsForJob(jobId, siteIds) {
  return db('purchase_requests as r').whereIn('r.site_id', siteIds)
    .whereExists(db('purchase_request_lines as l').whereRaw('l.request_id = r.id').where('l.job_id', jobId))
    .orderBy('r.id', 'desc').select('r.id', 'r.number', 'r.status', db.raw(ORDERED_LINES));
}

/** For the dashboard: waiting for approval. */
export function openRequests(siteIds) {
  return db('purchase_requests as r').leftJoin('users as u', 'u.id', 'r.requested_by')
    .whereIn('r.site_id', siteIds).where('r.status', 'pending')
    .orderByRaw('r.needed_by IS NULL, r.needed_by').orderBy('r.id')
    .select('r.id', 'r.number', 'r.needed_by', 'r.created_at', 'u.name as requested_name');
}
