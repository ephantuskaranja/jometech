import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { nextNumber } from '../../core/numbering.js';
import { httpError } from '../../core/validate.js';
import { sheetSize } from '../../core/sheet.js';

// Offcuts (client meeting 2026-11-29, critical for Jome-Tech): what is left of a plate goes back into stock,
// traceable piece by piece. An offcut is the SAME plate item with its own size, one numbered piece
// (OFC-2026-0001) on its own stock line (size_key = its number, quantity 1), valued at its area x the plate's
// average cost per sq ft. From a job: that job's material cost goes down by its value. Issued like any sheet
// (Issue materials): it is then "used" on that job; a returned issue puts it back in stock.

const round3 = (n) => Math.round(n * 1000) / 1000;
const round4 = (n) => Math.round(n * 10_000) / 10_000;
const err = (status, message, field) => Object.assign(httpError(status, message), { field });

export const isOffcutKey = (sizeKey) => /^OFC-/.test(String(sizeKey ?? ''));

export const SOURCES = { job: 'From a job', recorded: 'Already in the store', bending: 'From bending' };

/**
 * Offcuts back into stock: `count` identical pieces, each numbered.
 * From a bending run (bendingRunId): the run is their source; its job (if any) is credited through the run.
 * comingFrom: where the pieces are from, in words (client request 2026-12-14); needed unless from a job or a bending run.
 * @param {{ siteId: number, itemId: number, length: number, width: number, unit: 'ft'|'mm', count: number, jobId: number|null, bendingRunId?: number|null, comingFrom?: string|null, note: string|null }} input
 * @returns {Promise<{ numbers: string[], value: number }>}
 */
export async function recordOffcuts(input, actor, outer = null) {
  const run = (fn) => (outer ? fn(outer) : db.transaction(fn));
  return run(async (trx) => {
    const item = await trx('items').where({ id: input.itemId }).forUpdate().first();
    if (!item || item.priced_by !== 'area') throw err(422, 'Choose a plate (an item priced per sq ft)', 'item_id');
    const { sqFt } = sheetSize({ length: input.length, width: input.width, unit: input.unit });
    if (!(sqFt > 0)) throw err(422, 'Check the size', 'length');
    let job = null;
    if (input.jobId) {
      job = await trx('jobs').where({ id: input.jobId }).first('id', 'number', 'site_id', 'status');
      if (!job) throw err(422, 'That job doesn’t exist.', 'job_id');
      if (job.site_id !== input.siteId) throw err(422, `${job.number} is at another site. Record its offcuts there.`, 'job_id');
      if (job.status === 'cancelled') throw err(422, `${job.number} was cancelled, so nothing comes back from it.`, 'job_id');
    }
    const comingFrom = input.comingFrom?.trim() || null;
    if (!job && !input.bendingRunId && !comingFrom) throw err(422, 'Say where they are coming from', 'coming_from');
    const area = round4(sqFt);
    const unitCost = Number(item.avg_cost ?? 0);
    const value = round4(area * unitCost);
    const numbers = [];
    for (let i = 0; i < input.count; i += 1) {
      const number = await nextNumber(trx, 'offcut');
      numbers.push(number);
      await trx('stock_balances').insert({
        site_id: input.siteId, item_id: item.id, size_key: number, quantity: 1,
        length: input.length, width: input.width, size_unit: input.unit, area_sq_ft: area,
      });
      const [id] = await trx('offcuts').insert({
        number, site_id: input.siteId, item_id: item.id, length: input.length, width: input.width, size_unit: input.unit, area_sq_ft: area,
        unit_cost: unitCost, value, source: input.bendingRunId ? 'bending' : job ? 'job' : 'recorded', from_job_id: job?.id ?? null,
        bending_run_id: input.bendingRunId ?? null, coming_from: comingFrom, note: input.note, created_by: actor.user.id,
      });
      await trx('stock_movements').insert({
        type: 'offcut', site_id: input.siteId, item_id: item.id, size_key: number, quantity: 1, stock_qty: area, value, job_id: job?.id ?? null,
        bending_run_id: input.bendingRunId ?? null, created_by: actor.user.id,
      });
      await audit(trx, actor, { entity: 'offcut', id, action: 'create', summary: `${number}: ${item.name}, ${Number(input.length)} × ${Number(input.width)} ${input.unit}${job ? `, from ${job.number}` : ''}${comingFrom ? ` (${comingFrom})` : ''}` });
    }
    // The plate's stock grows by the area; its average cost stays the same.
    const total = round4(value * input.count);
    await trx('items').where({ id: item.id }).update({
      on_hand_qty: round3(Number(item.on_hand_qty) + area * input.count),
      stock_value: round4(Number(item.stock_value) + total),
    });
    if (job) {
      await audit(trx, actor, { entity: 'job', id: job.id, action: 'offcuts_returned', summary: `${input.count === 1 ? 'Offcut' : `${input.count} offcuts`} back to stores: ${numbers.join(', ')}` });
    }
    return { numbers, value: total };
  });
}

/** An issued offcut is used on that job; a returned one is back in stock. Called from issues/service.js. */
export async function markUsed(trx, sizeKey, siteId, { jobId, issueId }) {
  if (!isOffcutKey(sizeKey)) return;
  await trx('offcuts').where({ number: sizeKey, site_id: siteId }).update({ status: 'used', used_job_id: jobId, used_issue_id: issueId, used_at: trx.fn.now() });
}
export async function markBack(trx, sizeKey) {
  if (!isOffcutKey(sizeKey)) return;
  await trx('offcuts').where({ number: sizeKey }).update({ status: 'in_stock', used_job_id: null, used_issue_id: null, used_at: null });
}

const base = () => db('offcuts as o').join('items as i', 'i.id', 'o.item_id').join('sites as s', 's.id', 'o.site_id')
  .leftJoin('jobs as fj', 'fj.id', 'o.from_job_id').leftJoin('jobs as uj', 'uj.id', 'o.used_job_id')
  .leftJoin('users as u', 'u.id', 'o.created_by').leftJoin('bending_runs as br', 'br.id', 'o.bending_run_id')
  .select('o.*', 'i.name as item_name', 's.name as site_name', 'fj.number as from_job_number', 'uj.number as used_job_number', 'u.name as created_name', 'br.number as bending_number');

/** Offcuts at the user's sites: in stock (the default), used, or all. Newest first. */
export function listOffcuts({ siteIds, show = 'in_stock', q = '' }) {
  const query = base().whereIn('o.site_id', siteIds).orderBy('o.id', 'desc').limit(300);
  if (show !== 'all') query.where('o.status', show);
  const term = q.trim();
  if (term) query.where((w) => w.where('o.number', 'like', `%${term}%`).orWhere('i.name', 'like', `%${term}%`).orWhere('fj.number', 'like', `%${term}%`).orWhere('uj.number', 'like', `%${term}%`)
    .orWhere('o.coming_from', 'like', `%${term}%`));
  return query;
}

export async function counts(siteIds) {
  const [row] = await db('offcuts').whereIn('site_id', siteIds).select(
    db.raw("SUM(status = 'in_stock') AS in_stock"), db.raw("SUM(status = 'used') AS used"),
    db.raw("COALESCE(SUM(CASE WHEN status = 'in_stock' THEN value END), 0) AS value"),
  );
  return { in_stock: Number(row.in_stock ?? 0), used: Number(row.used ?? 0), value: Number(row.value ?? 0) };
}

/** Offcuts that came back from a job: they lower its material cost. */
export function fromJob(jobId, q = db) {
  return q('offcuts as o').join('items as i', 'i.id', 'o.item_id').where('o.from_job_id', jobId).orderBy('o.id')
    .select('o.id', 'o.number', 'o.length', 'o.width', 'o.size_unit', 'o.area_sq_ft', 'o.value', 'o.status', 'o.created_at', 'i.name as item_name');
}

export const RECENT_DAYS = 30;

/**
 * Jobs offcuts can come back from (client request 2026-12-14): jobs at this site that had plates issued (an
 * offcut can only come from a plate the job used), still running or completed in the last RECENT_DAYS days.
 * Running jobs first, the latest plate issue first; then completed ones, the latest completed first.
 */
export async function jobsForOffcuts(siteId) {
  const plateIssues = () => db('material_issues as m').join('material_issue_lines as l', 'l.issue_id', 'm.id').join('items as i', 'i.id', 'l.item_id')
    .whereRaw('m.job_id = j.id').where('i.priced_by', 'area');
  const lastPlate = plateIssues().max('m.created_at');
  const rows = await db('jobs as j').leftJoin('customers as c', 'c.id', 'j.customer_id').leftJoin('vehicles as v', 'v.id', 'j.vehicle_id')
    .where('j.site_id', siteId)
    .where((w) => w.whereIn('j.status', ['open', 'in_progress'])
      .orWhere((c) => c.where('j.status', 'completed').where('j.completed_at', '>=', db.raw('NOW() - INTERVAL ? DAY', [RECENT_DAYS]))))
    .whereExists(plateIssues().select(db.raw(1)))
    .select('j.id', 'j.number', 'j.status', 'j.completed_at', 'c.name as customer_name', 'v.reg_no', 'v.chassis_no', 'v.temp_tag', lastPlate.as('last_plate_at'))
    .limit(300);
  const running = (j) => j.status !== 'completed';
  return rows.sort((a, b) => (running(a) !== running(b) ? (running(a) ? -1 : 1)
    : running(a) ? new Date(b.last_plate_at) - new Date(a.last_plate_at) : new Date(b.completed_at) - new Date(a.completed_at)));
}

/** Plates (items priced per sq ft), for the offcut form. */
export function plates() {
  return db('items').where({ priced_by: 'area', is_active: true }).orderBy('name').select('id', 'name', 'avg_cost', 'unit');
}
