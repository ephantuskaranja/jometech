import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { nextNumber } from '../../core/numbering.js';
import { httpError } from '../../core/validate.js';
import { materialsAllowed } from '../jobs/service.js';
import { recordOffcuts, isOffcutKey, markUsed, markBack } from './offcuts.js';

// Bending runs (client meeting 2026-11-29): sheets go from the store to the bending area (a third-party bender
// or Jome-Tech's own: the flow is the same) and come back as bent parts, offcuts and waste.
//
//   send     plates leave store stock at their cost: the run is "at bending". For a job, the job carries
//            their value meanwhile (issues/service.js materialsForJob).
//   return   offcuts back into stock (numbered pieces, source: this run); waste in sq ft; the bender's charge.
//            Parts cost = sheets + charge - offcuts. For a job: charged to it. For stock: into stock as
//            bent-part items ("Bent parts" category), the cost split evenly per piece.
//   cancel   only while at bending: the sheets come back as they left.

const round3 = (n) => Math.round(n * 1000) / 1000;
const round4 = (n) => Math.round(n * 10_000) / 10_000;
const num = Number;
const err = (status, message, field) => Object.assign(httpError(status, message), { field });
const sizeLabel = (l) => (l.size_unit ? `${num(l.length)} × ${num(l.width)} ${l.size_unit}` : '');

export const STATUSES = {
  at_bending: { label: 'At bending', tone: 'warn' },
  returned: { label: 'Back', tone: 'ok' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};
export const PARTS_CATEGORY = 'Bent parts';

/** Plates (and offcut pieces) in stock at the site, for "which sheets go to bending". */
export async function availableSheets(siteId) {
  const rows = await db('stock_balances as b').join('items as i', 'i.id', 'b.item_id')
    .where({ 'b.site_id': siteId, 'i.priced_by': 'area', 'i.is_active': true }).where('b.quantity', '>', 0)
    .orderBy('i.name').orderBy('b.area_sq_ft', 'desc')
    .select('b.id', 'b.quantity', 'b.size_key', 'b.length', 'b.width', 'b.size_unit', 'i.name');
  return rows.map((b) => ({
    id: b.id, available: num(b.quantity),
    label: isOffcutKey(b.size_key) ? `${b.name}, offcut ${sizeLabel(b)} (${b.size_key})` : `${b.name}, ${sizeLabel(b)}`,
  }));
}

/** Jobs a run can be for: open or in progress at the site. */
export function jobChoices(siteId) {
  return db('jobs as j').join('customers as c', 'c.id', 'j.customer_id')
    .where('j.site_id', siteId).whereIn('j.status', ['open', 'in_progress']).orderBy('j.id', 'desc').limit(200)
    .select('j.id', 'j.number', 'c.name as customer_name', 'j.vehicle_description');
}

/** Bent-part items, for a run for stock. */
export function partItems() {
  return db('items as i').join('item_categories as c', 'c.id', 'i.category_id')
    .where({ 'c.name': PARTS_CATEGORY, 'i.is_active': true }).orderBy('i.name').select('i.id', 'i.name');
}

/**
 * Sheets go to bending.
 * @param {{ siteId: number, purpose: 'job'|'stock', jobId: number|null, bender: string, notes: string|null, lines: { balance_id: number, quantity: number }[] }} input
 */
export async function sendToBending(input, actor) {
  return db.transaction(async (trx) => {
    let job = null;
    if (input.purpose === 'job') {
      job = await trx('jobs').where({ id: input.jobId }).forUpdate().first('id', 'number', 'status', 'site_id', 'proforma_id', 'materials_allowed_at');
      if (!job) throw err(422, 'Choose the job it is for', 'job_id');
      if (!['open', 'in_progress'].includes(job.status)) throw err(409, `${job.number} is finished, so nothing can be sent for it. Reopen it first.`, 'job_id');
      if (!materialsAllowed(job)) throw err(409, `${job.number} is waiting for the customer to accept its proforma, so its plates can’t go to bending yet.`, 'job_id');
    }
    if (!input.lines.length) throw err(422, 'Choose the sheets going to bending', 'lines');
    const number = await nextNumber(trx, 'bending');
    const [id] = await trx('bending_runs').insert({
      number, site_id: input.siteId, purpose: input.purpose, job_id: job?.id ?? null, bender: input.bender, notes: input.notes, sent_by: actor.user.id,
    });
    let total = 0;
    for (const row of [...input.lines].sort((a, b) => a.balance_id - b.balance_id)) {
      const balance = await trx('stock_balances').where({ id: row.balance_id, site_id: input.siteId }).forUpdate().first();
      if (!balance) throw err(422, 'One of those sheets isn’t in stock at this site.', 'lines');
      const item = await trx('items').where({ id: balance.item_id }).forUpdate().first();
      const label = `${item.name}, ${sizeLabel(balance)}`;
      if (item.priced_by !== 'area') throw err(422, `${item.name} isn’t a plate.`, 'lines');
      if (!Number.isInteger(row.quantity) || row.quantity < 1) throw err(422, `${label}: send whole sheets.`, 'lines');
      if (row.quantity > num(balance.quantity) + 1e-9) throw err(422, `${label}: only ${num(balance.quantity)} in stock here.`, 'lines');
      const stockQty = round3(row.quantity * num(balance.area_sq_ft));
      const unitCost = num(item.avg_cost ?? 0);
      const left = round3(num(item.on_hand_qty) - stockQty);
      const value = left <= 0 ? num(item.stock_value) : round4(stockQty * unitCost);
      await trx('items').where({ id: item.id }).update({ on_hand_qty: Math.max(0, left), stock_value: left <= 0 ? 0 : Math.max(0, round4(num(item.stock_value) - value)) });
      await trx('stock_balances').where({ id: balance.id }).update({ quantity: round3(num(balance.quantity) - row.quantity) });
      await trx('bending_run_sheets').insert({
        run_id: id, item_id: item.id, size_key: balance.size_key, length: balance.length, width: balance.width, size_unit: balance.size_unit,
        area_sq_ft: balance.area_sq_ft, quantity: row.quantity, stock_qty: stockQty, unit_cost: unitCost, value,
      });
      await trx('stock_movements').insert({
        type: 'bending_out', site_id: input.siteId, item_id: item.id, size_key: balance.size_key, quantity: -row.quantity, stock_qty: -stockQty, value: -value,
        job_id: job?.id ?? null, bending_run_id: id, created_by: actor.user.id,
      });
      // An offcut piece sent to bending is used (on the job, if the run is for one).
      await markUsed(trx, balance.size_key, input.siteId, { jobId: job?.id ?? null, issueId: null });
      total += value;
    }
    await trx('bending_runs').where({ id }).update({ sheets_value: round4(total) });
    await audit(trx, actor, { entity: 'bending_run', id, action: 'create', summary: `${number} to ${input.bender}${job ? ` for ${job.number}` : ', for stock'}` });
    if (job) await audit(trx, actor, { entity: 'job', id: job.id, action: 'sent_to_bending', summary: number });
    return { id, number };
  });
}

/** A bent-part item for a run for stock: an existing one, or a new one in "Bent parts". */
async function partItemId(trx, line, actor) {
  if (line.item_id) {
    const found = await trx('items as i').join('item_categories as c', 'c.id', 'i.category_id').where({ 'i.id': line.item_id, 'c.name': PARTS_CATEGORY }).first('i.id');
    if (!found) throw err(422, 'Choose a bent part from the list, or type a new one', 'parts');
    return found.id;
  }
  const name = line.description;
  const same = await trx('items').whereRaw('LOWER(name) = ?', [name.toLowerCase()]).first('id', 'category_id');
  if (same) return same.id;
  let category = await trx('item_categories').where({ name: PARTS_CATEGORY }).first('id');
  if (!category) {
    const [{ last }] = await trx('item_categories').max({ last: 'sort_order' });
    const [cid] = await trx('item_categories').insert({ name: PARTS_CATEGORY, sort_order: (last ?? 0) + 1 });
    category = { id: cid };
  }
  const code = await nextNumber(trx, 'item');
  const [id] = await trx('items').insert({ code, name, category_id: category.id, priced_by: 'unit', unit: 'Pc', created_by: actor.user.id });
  await audit(trx, actor, { entity: 'item', id, action: 'create', summary: `${code}: ${name} (bent part)` });
  return id;
}

/**
 * The run comes back.
 * @param {{ parts: { description: string, quantity: number, item_id: number|null }[], offcuts: { item_id: number, length: number, width: number, unit: 'ft'|'mm', count: number }[],
 *   waste_sq_ft: number, bending_charge: number, note: string|null }} input
 */
export async function returnRun(id, input, actor) {
  return db.transaction(async (trx) => {
    const run = await trx('bending_runs').where({ id }).forUpdate().first();
    if (!run) throw httpError(404, 'That bending run doesn’t exist.');
    if (run.status !== 'at_bending') throw httpError(409, `${run.number} is ${run.status === 'returned' ? 'already back' : 'cancelled'}.`);
    if (!input.parts.length) throw err(422, 'Say what came back: at least one bent part', 'parts');
    // Offcuts: numbered pieces back in stock, from this run.
    let offcutsValue = 0;
    const offcutNumbers = [];
    for (const o of input.offcuts) {
      const { numbers, value } = await recordOffcuts({ siteId: run.site_id, itemId: o.item_id, length: o.length, width: o.width, unit: o.unit, count: o.count, jobId: null, bendingRunId: run.id, note: run.number }, actor, trx);
      offcutsValue += value;
      offcutNumbers.push(...numbers);
    }
    const partsValue = round4(Math.max(0, num(run.sheets_value) + input.bending_charge - offcutsValue));
    const pieces = input.parts.reduce((n, p) => n + p.quantity, 0);
    const perPiece = pieces ? partsValue / pieces : 0;
    for (const p of input.parts) {
      const value = round4(perPiece * p.quantity);
      let itemId = null;
      if (run.purpose === 'stock') {
        itemId = await partItemId(trx, p, actor);
        const item = await trx('items').where({ id: itemId }).forUpdate().first();
        const qty = round3(num(item.on_hand_qty) + p.quantity);
        const stockValue = round4(num(item.stock_value) + value);
        await trx('items').where({ id: itemId }).update({ on_hand_qty: qty, stock_value: stockValue, avg_cost: qty > 0 ? round4(stockValue / qty) : null });
        const balance = await trx('stock_balances').where({ site_id: run.site_id, item_id: itemId, size_key: '' }).forUpdate().first();
        if (balance) await trx('stock_balances').where({ id: balance.id }).update({ quantity: round3(num(balance.quantity) + p.quantity) });
        else await trx('stock_balances').insert({ site_id: run.site_id, item_id: itemId, size_key: '', quantity: p.quantity });
        await trx('stock_movements').insert({
          type: 'bending_in', site_id: run.site_id, item_id: itemId, size_key: '', quantity: p.quantity, stock_qty: p.quantity, value, bending_run_id: run.id, created_by: actor.user.id,
        });
      }
      const name = itemId ? (await trx('items').where({ id: itemId }).first('name')).name : p.description;
      await trx('bending_run_parts').insert({ run_id: run.id, description: name, quantity: p.quantity, item_id: itemId, value });
    }
    await trx('bending_runs').where({ id: run.id }).update({
      status: 'returned', returned_at: trx.fn.now(), returned_by: actor.user.id, bending_charge: input.bending_charge,
      offcuts_value: round4(offcutsValue), waste_sq_ft: input.waste_sq_ft, parts_value: partsValue, return_note: input.note,
    });
    const summary = `Back: ${pieces} part${pieces === 1 ? '' : 's'}${offcutNumbers.length ? `, offcuts ${offcutNumbers.join(', ')}` : ''}${input.waste_sq_ft ? `, ${input.waste_sq_ft} sq ft waste` : ''}`;
    await audit(trx, actor, { entity: 'bending_run', id: run.id, action: 'returned', summary });
    if (run.job_id) await audit(trx, actor, { entity: 'job', id: run.job_id, action: 'back_from_bending', summary: `${run.number}: ${summary.slice(6)}` });
    return { run, partsValue, offcutNumbers };
  });
}

/** Sent by mistake: the sheets come back to the store as they left (only while at bending). */
export async function cancelRun(id, reason, actor) {
  const why = String(reason ?? '').trim();
  if (why.length < 3) throw err(422, 'Say why the run is cancelled', 'reason');
  return db.transaction(async (trx) => {
    const run = await trx('bending_runs').where({ id }).forUpdate().first();
    if (!run) throw httpError(404, 'That bending run doesn’t exist.');
    if (run.status !== 'at_bending') throw httpError(409, `${run.number} can no longer be cancelled.`);
    const sheets = await trx('bending_run_sheets').where({ run_id: id });
    for (const s of sheets) {
      const item = await trx('items').where({ id: s.item_id }).forUpdate().first();
      const qty = round3(num(item.on_hand_qty) + num(s.stock_qty));
      const stockValue = round4(num(item.stock_value) + num(s.value));
      await trx('items').where({ id: item.id }).update({ on_hand_qty: qty, stock_value: stockValue, avg_cost: qty > 0 ? round4(stockValue / qty) : item.avg_cost });
      const balance = await trx('stock_balances').where({ site_id: run.site_id, item_id: s.item_id, size_key: s.size_key }).forUpdate().first();
      await trx('stock_balances').where({ id: balance.id }).update({ quantity: round3(num(balance.quantity) + num(s.quantity)) });
      await markBack(trx, s.size_key);
      await trx('stock_movements').insert({
        type: 'bending_back', site_id: run.site_id, item_id: s.item_id, size_key: s.size_key, quantity: s.quantity, stock_qty: s.stock_qty, value: s.value,
        job_id: run.job_id, bending_run_id: run.id, created_by: actor.user.id,
      });
    }
    await trx('bending_runs').where({ id }).update({ status: 'cancelled', cancel_reason: why.slice(0, 255) });
    await audit(trx, actor, { entity: 'bending_run', id, action: 'cancelled', summary: `Cancelled: ${why}` });
    return run;
  });
}

// ---------- reading ----------

const base = () => db('bending_runs as r').join('sites as s', 's.id', 'r.site_id').leftJoin('jobs as j', 'j.id', 'r.job_id')
  .leftJoin('users as su', 'su.id', 'r.sent_by').leftJoin('users as ru', 'ru.id', 'r.returned_by')
  .select('r.*', 's.name as site_name', 'j.number as job_number', 'su.name as sent_by_name', 'ru.name as returned_by_name');

export async function getRun(id) {
  const run = await base().where('r.id', id).first();
  if (!run) return null;
  run.sheets = await db('bending_run_sheets as l').join('items as i', 'i.id', 'l.item_id').where('l.run_id', id).orderBy('l.id').select('l.*', 'i.name as item_name');
  run.parts = await db('bending_run_parts').where({ run_id: id }).orderBy('id');
  run.offcuts = await db('offcuts as o').join('items as i', 'i.id', 'o.item_id').leftJoin('jobs as uj', 'uj.id', 'o.used_job_id')
    .where('o.bending_run_id', id).orderBy('o.id').select('o.*', 'i.name as item_name', 'uj.number as used_job_number');
  run.sheetArea = run.sheets.reduce((n, l) => n + num(l.stock_qty), 0);
  run.offcutArea = run.offcuts.reduce((n, o) => n + num(o.area_sq_ft), 0);
  return run;
}

/** Runs at the user's sites: at bending (the default), back, or all. Newest first. */
export function listRuns({ siteIds, show = 'at_bending' }) {
  const q = base().whereIn('r.site_id', siteIds).orderBy('r.id', 'desc').limit(200);
  if (show !== 'all') q.where('r.status', show);
  return q;
}

export async function counts(siteIds) {
  const [row] = await db('bending_runs').whereIn('site_id', siteIds).select(
    db.raw("SUM(status = 'at_bending') AS at_bending"), db.raw("SUM(status = 'returned') AS returned"),
    db.raw("COALESCE(SUM(CASE WHEN status = 'at_bending' THEN sheets_value END), 0) AS value_out"),
  );
  return { at_bending: num(row.at_bending ?? 0), returned: num(row.returned ?? 0), value_out: num(row.value_out ?? 0) };
}

/** A job's runs: what they cost it (sheets while at bending; the parts once back). */
export function forJob(jobId) {
  return db('bending_runs').where({ job_id: jobId }).whereNot('status', 'cancelled').orderBy('id')
    .select('id', 'number', 'status', 'bender', 'sheets_value', 'parts_value', 'bending_charge', 'offcuts_value', 'sent_at', 'returned_at');
}
export const costToJob = (r) => (r.status === 'returned' ? num(r.parts_value) : r.status === 'at_bending' ? num(r.sheets_value) : 0);
