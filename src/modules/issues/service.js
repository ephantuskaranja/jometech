import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { nextNumber } from '../../core/numbering.js';
import { httpError } from '../../core/validate.js';
import { materialsAllowed } from '../jobs/service.js';
import { isOffcutKey, markUsed, markBack, fromJob as offcutsFromJob } from '../stock/offcuts.js';

// Materials issued to jobs.
//
// Each line takes the item's average cost that day, and the job keeps that cost even if the
// average later changes. Returns go back to stock at the cost they left at, so the job gets back
// exactly what it was charged. Plates go out as whole sheets until offcuts are built.

const err = (status, message, field) => Object.assign(httpError(status, message), { field });
const round3 = (n) => Math.round(n * 1000) / 1000;
const round4 = (n) => Math.round(n * 10_000) / 10_000;
const num = Number;

const sizeLabel = (l) => (l.size_unit ? `${num(l.length)} × ${num(l.width)} ${l.size_unit}` : '');

/** What can be issued from a site: one choice per item and sheet size. Switched-off items can't be issued. */
export async function availableStock(siteId) {
  const rows = await db('stock_balances as b').join('items as i', 'i.id', 'b.item_id')
    .where('b.site_id', siteId).where('b.quantity', '>', 0).where('i.is_active', true).orderBy('i.name').orderBy('b.area_sq_ft', 'desc')
    .select('b.id', 'b.quantity', 'b.size_key', 'b.length', 'b.width', 'b.size_unit', 'b.area_sq_ft', 'i.name', 'i.unit', 'i.priced_by', 'i.avg_cost');
  return rows.map((b) => {
    const size = sizeLabel(b);
    return {
      id: b.id,
      // An offcut piece says so, with its number: "3mm plate, offcut 4 × 2 ft (OFC-2026-0001)".
      label: isOffcutKey(b.size_key) ? `${b.name}, offcut ${size} (${b.size_key})` : size ? `${b.name}, ${size}` : b.name,
      available: num(b.quantity),
      unit: b.priced_by === 'area' ? 'pcs' : b.unit,
      area: b.area_sq_ft === null ? null : num(b.area_sq_ft),
      avg_cost: b.avg_cost === null ? 0 : num(b.avg_cost),
      cost_unit: b.unit,
    };
  });
}

/** Why stores can't issue to the job yet (sheet row 49). */
export const waitingMessage = (job) => `${job.number} is waiting for the customer to accept its proforma, so materials can’t be issued yet. A supervisor can allow it early on the job.`;

/**
 * @param {number} jobId
 * @param {{ issued_on: string, received_by: string|null, notes: string|null, leaves_site?: boolean, destination?: string|null, lines: { balance_id: number, quantity: number }[] }} input
 * @returns {Promise<{ id: number, number: string }>}
 */
export async function issueMaterials(jobId, input, actor) {
  return db.transaction(async (trx) => {
    const job = await trx('jobs').where({ id: jobId }).forUpdate().first('id', 'number', 'status', 'proforma_id', 'materials_allowed_at');
    if (!job) throw httpError(404, 'That job doesn’t exist.');
    if (!['open', 'in_progress'].includes(job.status)) throw httpError(409, `${job.number} is finished, so materials can’t be issued to it. Reopen it first.`);
    if (!materialsAllowed(job)) throw httpError(409, waitingMessage(job));

    const number = await nextNumber(trx, 'issue');
    const [id] = await trx('material_issues').insert({
      number, job_id: job.id, site_id: actor.site.id, issued_on: input.issued_on, received_by: input.received_by, notes: input.notes, created_by: actor.user.id,
      leaves_site: Boolean(input.leaves_site), destination: input.leaves_site ? input.destination : null,
    });

    // One row of the form at a time, in a fixed order so two people issuing can't lock each other out.
    for (const row of [...input.lines].sort((a, b) => a.balance_id - b.balance_id)) {
      const balance = await trx('stock_balances').where({ id: row.balance_id, site_id: actor.site.id }).forUpdate().first();
      if (!balance) throw err(422, 'One of those items isn’t in stock at this site.', 'lines');
      const item = await trx('items').where({ id: balance.item_id }).forUpdate().first();
      const size = sizeLabel(balance);
      const label = size ? `${item.name}, ${size}` : item.name;
      // Switched off (Items): not to be used any more, even if some is still on the racks.
      if (!item.is_active) throw err(422, `${label} is switched off, so it can’t be issued. Switch it back on under Items if it’s still in use.`, 'lines');
      if (row.quantity > num(balance.quantity) + 1e-9) throw err(422, `${label}: only ${num(balance.quantity)} in stock here.`, 'lines');
      if (balance.area_sq_ft !== null && !Number.isInteger(row.quantity)) throw err(422, `${label}: plates are issued as whole sheets.`, 'lines');

      const stockQty = round3(balance.area_sq_ft === null ? row.quantity : row.quantity * num(balance.area_sq_ft));
      const unitCost = num(item.avg_cost ?? 0);
      const left = round3(num(item.on_hand_qty) - stockQty);
      // The last of an item takes all the value that's left, so no rounding is stranded in stock.
      const value = left <= 0 ? num(item.stock_value) : round4(stockQty * unitCost);
      await trx('items').where({ id: item.id }).update({ on_hand_qty: Math.max(0, left), stock_value: left <= 0 ? 0 : Math.max(0, round4(num(item.stock_value) - value)) });
      await trx('stock_balances').where({ id: balance.id }).update({ quantity: round3(num(balance.quantity) - row.quantity) });
      await trx('material_issue_lines').insert({
        issue_id: id, item_id: item.id, size_key: balance.size_key, length: balance.length, width: balance.width, size_unit: balance.size_unit, area_sq_ft: balance.area_sq_ft,
        quantity: row.quantity, stock_qty: stockQty, unit_cost: unitCost, value,
      });
      await markUsed(trx, balance.size_key, actor.site.id, { jobId: job.id, issueId: id });
      await trx('stock_movements').insert({
        type: 'issue', site_id: actor.site.id, item_id: item.id, size_key: balance.size_key, quantity: -row.quantity, stock_qty: -stockQty, value: -value, job_id: job.id, issue_id: id, created_by: actor.user.id,
      });
    }

    await audit(trx, actor, { entity: 'material_issue', id, action: 'create', summary: `To ${job.number}${input.leaves_site ? `, leaving the site for ${input.destination}` : ''}` });
    // No amount: the workshop can read a job's history, and costs stay with the stores.
    await audit(trx, actor, { entity: 'job', id: job.id, action: 'materials_issued', summary: number });
    return { id, number };
  });
}

/**
 * Unused materials come back, at the cost they left at. Allowed on a finished job too.
 * @param {{ line_id: number, quantity: number }[]} lines
 */
export async function returnMaterials(issueId, lines, actor) {
  await db.transaction(async (trx) => {
    const issue = await trx('material_issues').where({ id: issueId }).forUpdate().first();
    if (!issue) throw httpError(404, 'That issue doesn’t exist.');
    const issued = await trx('material_issue_lines').where({ issue_id: issueId }).forUpdate().select();
    const rows = lines.map((row) => {
      const line = issued.find((l) => l.id === row.line_id);
      if (!line) throw err(422, 'That line isn’t on this issue.', 'lines');
      const left = num(line.quantity) - num(line.returned_qty);
      if (row.quantity > left + 1e-9) throw err(422, `Only ${left} can still come back on one of the lines.`, 'lines');
      if (line.area_sq_ft !== null && !Number.isInteger(row.quantity)) throw err(422, 'Plates come back as whole sheets.', 'lines');
      return { ...row, line };
    }).sort((a, b) => a.line.item_id - b.line.item_id);

    for (const { quantity, line } of rows) {
      const item = await trx('items').where({ id: line.item_id }).forUpdate().first();
      const stockQty = round3(line.area_sq_ft === null ? quantity : quantity * num(line.area_sq_ft));
      // All of what's left on the line gives back all its remaining value, so the job nets to exactly zero.
      const fullyBack = num(line.returned_qty) + quantity >= num(line.quantity) - 1e-9;
      const value = fullyBack ? round4(num(line.value) - num(line.returned_value)) : round4(stockQty * num(line.unit_cost));
      const qty = round3(num(item.on_hand_qty) + stockQty);
      const stockValue = round4(num(item.stock_value) + value);
      await trx('items').where({ id: item.id }).update({ on_hand_qty: qty, stock_value: stockValue, avg_cost: round4(stockValue / qty) });

      const where = { site_id: issue.site_id, item_id: item.id, size_key: line.size_key };
      const balance = await trx('stock_balances').where(where).forUpdate().first();
      await trx('stock_balances').where({ id: balance.id }).update({ quantity: round3(num(balance.quantity) + quantity) });
      await markBack(trx, line.size_key);
      await trx('material_issue_lines').where({ id: line.id }).update({
        returned_qty: round3(num(line.returned_qty) + quantity), returned_value: round4(num(line.returned_value) + value),
      });
      await trx('stock_movements').insert({
        type: 'return', site_id: issue.site_id, item_id: item.id, size_key: line.size_key, quantity, stock_qty: stockQty, value, job_id: issue.job_id, issue_id: issue.id, created_by: actor.user.id,
      });
    }
    await audit(trx, actor, { entity: 'material_issue', id: issue.id, action: 'materials_returned' });
    await audit(trx, actor, { entity: 'job', id: issue.job_id, action: 'materials_returned', summary: `From ${issue.number}` });
  });
}

// ---------- reading ----------

export async function getIssue(id) {
  const issue = await db('material_issues as m')
    .join('jobs as j', 'j.id', 'm.job_id')
    .join('customers as c', 'c.id', 'j.customer_id')
    .join('sites as s', 's.id', 'm.site_id')
    .leftJoin('users as u', 'u.id', 'm.created_by')
    .leftJoin('users as go', 'go.id', 'm.gate_out_by').leftJoin('users as pc', 'pc.id', 'm.pass_cancelled_by')
    .where('m.id', id)
    .first('m.*', 'j.number as job_number', 'j.status as job_status', 'c.name as customer_name', 's.name as site_name', 'u.name as created_name',
      'go.name as gate_out_name', 'pc.name as pass_cancelled_name');
  if (!issue) return null;
  issue.lines = await db('material_issue_lines as l').join('items as i', 'i.id', 'l.item_id')
    .where('l.issue_id', id).orderBy('l.id').select('l.*', 'i.name as item_name', 'i.unit as item_unit', 'i.priced_by');
  return issue;
}

export function listIssues({ siteIds, q = '' }) {
  const query = db('material_issues as m')
    .join('jobs as j', 'j.id', 'm.job_id')
    .join('customers as c', 'c.id', 'j.customer_id')
    .whereIn('m.site_id', siteIds).orderBy('m.id', 'desc').limit(200)
    .select('m.id', 'm.number', 'm.issued_on', 'm.received_by', 'm.leaves_site', 'm.gate_out_at', 'm.pass_cancelled_at', 'j.number as job_number', 'c.name as customer_name',
      db('material_issue_lines').where('issue_id', db.ref('m.id')).sum({ v: db.raw('`value` - `returned_value`') }).as('net_value'));
  const term = q.trim();
  if (term) {
    query.where((w) => w.where('m.number', 'like', `%${term}%`).orWhere('j.number', 'like', `%${term}%`).orWhere('c.name', 'like', `%${term}%`).orWhere('m.received_by', 'like', `%${term}%`));
  }
  return query;
}

/** A job's materials, for its page: one row per issue line, and what they cost after returns. */
export async function materialsForJob(jobId) {
  const lines = await db('material_issue_lines as l')
    .join('material_issues as m', 'm.id', 'l.issue_id')
    .join('items as i', 'i.id', 'l.item_id')
    .leftJoin('users as u', 'u.id', 'm.created_by')
    .where('m.job_id', jobId).orderBy('l.id')
    .select('l.*', 'm.number as issue_number', 'm.issued_on', 'm.received_by', 'u.name as issued_by_name', 'i.name as item_name', 'i.unit as item_unit', 'i.priced_by');
  // Offcuts that came back from this job lower what its materials cost (client meeting 2026-11-29).
  const offcuts = await offcutsFromJob(jobId);
  const offcutCredit = offcuts.reduce((sum, o) => sum + num(o.value), 0);
  // Bending runs for this job: the sheets' value while at bending, the bent parts' cost once back
  // (sheets + the bender's charge - offcuts). Cancelled runs cost nothing (stock/bending.js).
  const bending = await db('bending_runs').where({ job_id: jobId }).whereNot('status', 'cancelled').orderBy('id')
    .select('id', 'number', 'status', 'bender', 'sheets_value', 'parts_value', 'bending_charge', 'offcuts_value');
  const bendingCost = bending.reduce((sum, r) => sum + (r.status === 'returned' ? num(r.parts_value) : num(r.sheets_value)), 0);
  return { lines, offcuts, offcutCredit, bending, bendingCost, total: lines.reduce((sum, l) => sum + num(l.value) - num(l.returned_value), 0) - offcutCredit + bendingCost };
}

/** Active jobs at the user's sites, for "which job is this for?" */
export function activeJobs(siteIds) {
  return db('jobs as j').join('customers as c', 'c.id', 'j.customer_id').leftJoin('vehicles as v', 'v.id', 'j.vehicle_id')
    .whereIn('j.site_id', siteIds).whereIn('j.status', ['open', 'in_progress']).orderBy('j.id', 'desc').limit(200)
    .select('j.id', 'j.number', 'c.name as customer_name', 'v.reg_no', 'j.proforma_id', 'j.materials_allowed_at');
}

// ---------- gate passes (step 26c) ----------

/** Where an issue's gate pass is: null when it doesn't leave the site. */
export function passStage(issue) {
  if (!issue.leaves_site) return null;
  if (issue.pass_cancelled_at) return 'cancelled';
  return issue.gate_out_at ? 'out' : 'waiting';
}
export const PASS_STAGES = {
  waiting: { label: 'Waiting at the gate', tone: 'warn' },
  out: { label: 'Left the site', tone: 'ok' },
  cancelled: { label: 'Pass cancelled', tone: 'neutral' },
};

/** Materials waiting at this site's gate to go out, with what is on the load (no costs). */
export async function passesAtGate(siteId) {
  const rows = await db('material_issues as m').join('jobs as j', 'j.id', 'm.job_id').join('customers as c', 'c.id', 'j.customer_id')
    .leftJoin('users as u', 'u.id', 'm.created_by')
    .where({ 'm.site_id': siteId, 'm.leaves_site': true }).whereNull('m.gate_out_at').whereNull('m.pass_cancelled_at')
    .orderBy('m.id')
    .select('m.id', 'm.number', 'm.destination', 'm.received_by', 'm.created_at', 'j.number as job_number', 'c.name as customer_name', 'u.name as created_name');
  const lines = rows.length ? await db('material_issue_lines as l').join('items as i', 'i.id', 'l.item_id').whereIn('l.issue_id', rows.map((r) => r.id)).orderBy('l.id')
    .select('l.issue_id', 'l.quantity', 'l.size_key', 'l.length', 'l.width', 'l.size_unit', 'i.name as item_name', 'i.unit') : [];
  return rows.map((r) => ({ ...r, lines: lines.filter((l) => l.issue_id === r.id) }));
}

async function lockPass(trx, id) {
  const issue = await trx('material_issues').where({ id }).forUpdate().first();
  if (!issue) throw httpError(404, 'That issue doesn’t exist.');
  if (!issue.leaves_site) throw httpError(409, `${issue.number} isn’t leaving the site, so it has no gate pass.`);
  if (issue.pass_cancelled_at) throw httpError(409, `${issue.number}: its gate pass was cancelled.`);
  if (issue.gate_out_at) throw httpError(409, `${issue.number} has already left the gate.`);
  return issue;
}

/** The guard checked the load: it leaves. Only the gate of the site it was issued at. */
export async function letOut(id, siteId, note, actor) {
  return db.transaction(async (trx) => {
    const issue = await lockPass(trx, id);
    if (issue.site_id !== siteId) throw httpError(403, `${issue.number} leaves from another site’s gate.`);
    await trx('material_issues').where({ id }).update({ gate_out_at: trx.fn.now(), gate_out_by: actor.user.id, gate_out_note: note });
    await audit(trx, actor, { entity: 'material_issue', id, action: 'gate_out', summary: note ?? undefined });
    return issue;
  });
}

/** Stores: it isn't going after all. The materials stay issued to the job; return them if unused. */
export async function cancelPass(id, reason, actor) {
  return db.transaction(async (trx) => {
    const issue = await lockPass(trx, id);
    await trx('material_issues').where({ id }).update({ pass_cancelled_at: trx.fn.now(), pass_cancelled_by: actor.user.id, pass_cancel_reason: reason });
    await audit(trx, actor, { entity: 'material_issue', id, action: 'pass_cancelled', summary: reason });
    return issue;
  });
}
