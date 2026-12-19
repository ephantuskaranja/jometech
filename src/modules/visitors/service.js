import { db } from '../../core/db.js';
import { insertArrival } from '../gate/deliveries.js';
import { audit } from '../../core/audit.js';
import { nextNumber } from '../../core/numbering.js';
import { dayStart, localDay, nextDay } from '../../core/dates.js';
import { compact } from '../../core/vehicle-format.js';
import { httpError } from '../../core/validate.js';
import { markArrived } from './bookings.js';
import * as passes from './passes.js';
import { config } from '../../config.js';

// Visitor register, per site: the gate signs a visitor in, reception confirms
// they were received, the gate clears them out.
//
//   arrived ──▶ received ──▶ cleared
//        └──────────────────▶ cleared   (flagged: never received)

export const PURPOSES = ['Delivery', 'Customer', 'Collecting a vehicle', 'Supplier', 'Job enquiry', 'Interview', 'Official visit', 'Other'];

export const STATUSES = {
  arrived: { label: 'Pending confirmation', tone: 'warn' }, // signed in at the gate, not yet received by reception
  received: { label: 'Received', tone: 'info' },
  cleared: { label: 'Cleared', tone: 'ok' },
};

const COLUMNS = ['v.*', 'in_by.name as arrived_by_name', 'rec_by.name as received_by_name', 'out_by.name as cleared_by_name'];
const withNames = (q) => q
  .leftJoin('users as in_by', 'in_by.id', 'v.arrived_by')
  .leftJoin('users as rec_by', 'rec_by.id', 'v.received_by')
  .leftJoin('users as out_by', 'out_by.id', 'v.cleared_by');

/**
 * Signs a visitor in at a site. `atReception`: reception signed in a walk-in,
 * so they are received at the same moment. `bookingId`: they were expected; the booking is marked arrived.
 * `passId`: they came from the other site with a gate pass; the pass is marked arrived.
 * `delivery`: a driver bringing goods (purpose Delivery): { orderId | null, supplierName, deliveryNote, note } logs the
 * delivery (DLV) for that order, or as no order, in the same step, so stores can receive it.
 */
export async function signIn(siteId, input, actor, { atReception = false, bookingId = null, passId = null, delivery = null } = {}) {
  return db.transaction(async (trx) => {
    const number = await nextNumber(trx, 'visitor');
    const now = new Date();
    const [id] = await trx('visitors').insert({
      number, site_id: siteId,
      name: input.name, phone: input.phone, id_no: input.id_no, company: input.company, purpose: input.purpose,
      host: input.host, vehicle_reg: input.vehicle_reg, pass_no: input.pass_no, people: input.people, notes: input.notes,
      arrived_at: now, arrived_by: actor.user.id,
      ...(atReception ? { status: 'received', received_at: now, received_by: actor.user.id } : {}),
    });
    const booking = bookingId ? await markArrived(trx, bookingId, siteId, { id, number, name: input.name }, actor) : null;
    const pass = passId ? await passes.markArrived(trx, passId, siteId, { id, number, name: input.name }, actor) : null;
    const arrival = delivery ? await insertArrival(trx, {
      siteId, orderId: delivery.orderId, supplierName: delivery.supplierName, deliveryNote: delivery.deliveryNote,
      vehicleReg: input.vehicle_reg, driverName: input.name, note: delivery.note,
    }, actor) : null;
    if (arrival) await trx('visitors').where({ id }).update({ delivery_id: arrival.id });
    const note = `${atReception ? ' at reception' : ''}${booking ? `, booked (${booking.number})` : ''}${pass ? `, gate pass ${pass.number}` : ''}`
      + (arrival ? `, delivery ${arrival.number}${arrival.order ? ` for ${arrival.order.number}` : ' (no order)'}` : '');
    await audit(trx, actor, { entity: 'visitor', id, action: 'visitor_in', summary: `${input.name} signed in (${number})${note}` });
    return { id, number, delivery: arrival };
  });
}

async function lockVisitor(trx, id) {
  const visitor = await trx('visitors').where({ id }).forUpdate().first();
  if (!visitor) throw httpError(404, 'That visitor isn’t in the register.');
  return visitor;
}

/** Reception confirms the visitor reached them (or the person they came to see). */
export async function markReceived(id, actor) {
  return db.transaction(async (trx) => {
    const v = await lockVisitor(trx, id);
    if (v.status !== 'arrived') throw httpError(409, `${v.name} has already been ${v.status === 'received' ? 'received' : 'cleared out'}.`);
    await trx('visitors').where({ id }).update({ status: 'received', received_at: trx.fn.now(), received_by: actor.user.id });
    await audit(trx, actor, { entity: 'visitor', id, action: 'visitor_received', summary: `${v.name} received (${v.number})` });
    return v;
  });
}

/**
 * The gate signs the visitor out, once reception has received them: nobody idles on site
 * without having been seen (visitors signed in at reception are received at once).
 * When nobody at reception can confirm, the guard may override with a reason (`override`),
 * which stays on the visit for everyone to see.
 */
export async function clearOut(id, actor, { override = null } = {}) {
  return db.transaction(async (trx) => {
    const v = await lockVisitor(trx, id);
    if (v.status === 'cleared') throw httpError(409, `${v.name} has already been cleared out.`);
    const reason = override?.trim() || null;
    if (v.status === 'arrived' && !reason) throw httpError(409, `${v.name} hasn’t been received at reception yet. Reception confirms them first, then the gate clears them out.`);
    if (reason && reason.length < 3) throw httpError(422, 'Say why reception couldn’t confirm the visitor.');
    const overridden = v.status === 'arrived';
    await trx('visitors').where({ id }).update({
      status: 'cleared', cleared_at: trx.fn.now(), cleared_by: actor.user.id,
      override_reason: overridden ? reason.slice(0, 255) : null,
    });
    const pass = await passes.markLeft(trx, id, actor);
    const note = `${overridden ? ` without reception confirming: ${reason}` : ''}${pass ? `, gate pass ${pass.number}` : ''}`;
    await audit(trx, actor, { entity: 'visitor', id, action: 'visitor_cleared', summary: `${v.name} cleared out (${v.number})${note}` });
    return v;
  });
}

// ---------- forgotten at the end of the day (tester's request, 2026-12-19) ----------

/** From this hour (company time) the gate and reception are reminded of visitors still signed in. */
export const REMINDER_HOUR = 17;

/** True from REMINDER_HOUR until midnight, company time. */
export function reminderDue(now = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, hour: '2-digit', hourCycle: 'h23' }).format(now)) >= REMINDER_HOUR;
}

/** Visitors at this site not yet cleared out. */
export async function stillIn(siteId) {
  const [{ n }] = await db('visitors').where({ site_id: siteId }).whereNot({ status: 'cleared' }).count({ n: '*' });
  return Number(n);
}

/**
 * The midnight job: everyone signed in before today and still not cleared out is cleared now, marked
 * auto_cleared (nobody saw them leave). Also run when the app starts, in case it was down at midnight.
 * `ids` limits it to those visitors (tests).
 * @returns {Promise<number>} how many
 */
export async function autoClear({ now = new Date(), ids = null } = {}) {
  const system = { user: null };
  return db.transaction(async (trx) => {
    const q = trx('visitors').whereNot({ status: 'cleared' }).where('arrived_at', '<', dayStart(localDay(now)));
    if (ids) q.whereIn('id', ids);
    const rows = await q.forUpdate().select('id', 'number', 'name');
    for (const v of rows) {
      await trx('visitors').where({ id: v.id }).update({ status: 'cleared', cleared_at: trx.fn.now(), cleared_by: null, auto_cleared: true });
      await passes.markLeft(trx, v.id, system, 'Cleared automatically at midnight: the gate didn’t clear the visitor out');
      await audit(trx, system, { entity: 'visitor', id: v.id, action: 'visitor_auto_cleared', summary: `${v.name} cleared automatically at midnight (${v.number}): the gate didn’t clear them out. Check they really left.` });
    }
    return rows.length;
  });
}

/** Visitors cleared automatically since the start of today at this site: the morning check. */
export function autoClearedToday(siteId) {
  return db('visitors').where({ site_id: siteId, auto_cleared: true }).where('cleared_at', '>=', dayStart(localDay()))
    .orderBy('arrived_at').select('id', 'number', 'name', 'company', 'host', 'arrived_at');
}

/** How long the guard has to undo a clear out: 20 seconds on screen, a little more for a slow connection. */
export const UNDO_SECONDS = 20;
const UNDO_GRACE = 10;

/** Seconds since a visitor's step, by the database clock (the time it was saved with). */
async function secondsSince(trx, id, column) {
  const [[row]] = await trx.raw(`SELECT TIMESTAMPDIFF(SECOND, ??, NOW()) AS age FROM visitors WHERE id = ?`, [column, id]);
  return Number(row.age);
}

/** Undoes "Received" tapped by mistake: only by whoever tapped it, within the undo time, and before the gate cleared them out. */
export async function undoReceive(id, actor) {
  return db.transaction(async (trx) => {
    const v = await lockVisitor(trx, id);
    if (v.status === 'cleared') throw httpError(409, `Too late to undo: the gate has already cleared ${v.name} out.`);
    if (v.status !== 'received') throw httpError(409, `${v.name} isn’t marked received.`);
    if (v.received_by !== actor.user.id || (await secondsSince(trx, id, 'received_at')) > UNDO_SECONDS + UNDO_GRACE) {
      throw httpError(409, `Too late to undo: ${v.name} stays received.`);
    }
    await trx('visitors').where({ id }).update({ status: 'arrived', received_at: null, received_by: null });
    await audit(trx, actor, { entity: 'visitor', id, action: 'visitor_receive_undone', summary: `Received undone: ${v.name} is waiting for reception again (${v.number})` });
    return v;
  });
}

/**
 * Undoes a clear out tapped by mistake: only by the guard who did it, within the undo time.
 * The visitor goes back to where they were (received, or waiting for reception if it was an override).
 */
export async function undoClear(id, actor) {
  return db.transaction(async (trx) => {
    const v = await lockVisitor(trx, id);
    if (v.status !== 'cleared') throw httpError(409, `${v.name} is still on site.`);
    if (v.cleared_by !== actor.user.id || (await secondsSince(trx, id, 'cleared_at')) > UNDO_SECONDS + UNDO_GRACE) {
      throw httpError(409, `Too late to undo: ${v.name} was cleared out. If they are still here, sign them in again.`);
    }
    const back = v.received_at ? 'received' : 'arrived';
    await trx('visitors').where({ id }).update({ status: back, cleared_at: null, cleared_by: null, override_reason: null });
    await passes.unmarkLeft(trx, id, actor);
    await audit(trx, actor, { entity: 'visitor', id, action: 'visitor_clear_undone', summary: `Clear out undone: ${v.name} is back on site (${v.number})` });
    return v;
  });
}

export function getVisitor(id) {
  return withNames(db('visitors as v')).where('v.id', id).first(COLUMNS);
}

/** Everyone at the site who hasn't been cleared out, longest there first. */
export function onSite(siteId) {
  return withNames(db('visitors as v')).where({ 'v.site_id': siteId }).whereIn('v.status', ['arrived', 'received'])
    .orderBy('v.arrived_at').select(COLUMNS);
}

/** The numbers at the top of the register: today at the site. */
export async function counts(siteId) {
  const today = localDay();
  const [row] = await db('visitors').where({ site_id: siteId }).select(
    db.raw("SUM(status = 'arrived') AS waiting"),
    db.raw("SUM(status = 'received') AS confirmed"),
    db.raw('SUM(status = ? AND cleared_at >= ? AND cleared_at < ?) AS cleared', ['cleared', dayStart(today), dayStart(nextDay(today))]),
    db.raw('SUM(received_at >= ? AND received_at < ?) AS received', [dayStart(today), dayStart(nextDay(today))]),
  );
  // Today's visitors by why they came, most first.
  const byPurpose = await db('visitors').where({ site_id: siteId }).where('arrived_at', '>=', dayStart(today)).where('arrived_at', '<', dayStart(nextDay(today)))
    .groupBy('purpose').orderBy('n', 'desc').select('purpose', db.raw('COUNT(*) AS n'));
  const n = (v) => Number(v ?? 0);
  return { waiting: n(row.waiting), confirmed: n(row.confirmed), onSite: n(row.waiting) + n(row.confirmed), cleared: n(row.cleared), received: n(row.received),
    byPurpose: byPurpose.map((p) => ({ purpose: p.purpose, n: n(p.n) })) };
}

/** A day's register (default today), or a search across all days when `q` is given. */
export function register(siteId, { day = localDay(), q = '' } = {}) {
  const query = withNames(db('visitors as v')).where({ 'v.site_id': siteId });
  const term = q.trim();
  if (term) {
    const like = `%${term}%`;
    const digits = term.replace(/\D/g, '');
    query.where((w) => {
      w.where('v.name', 'like', like).orWhere('v.company', 'like', like).orWhere('v.number', 'like', like).orWhere('v.host', 'like', like)
        .orWhereRaw("REPLACE(v.vehicle_reg, ' ', '') LIKE ?", [`%${compact(term)}%`]);
      if (digits.length >= 4) w.orWhere('v.phone', 'like', `%${digits.replace(/^0/, '')}%`).orWhere('v.id_no', 'like', `%${digits}%`);
    });
  } else {
    query.where('v.arrived_at', '>=', dayStart(day)).where('v.arrived_at', '<', dayStart(nextDay(day)));
  }
  return query.orderBy('v.arrived_at', 'desc').limit(200).select(COLUMNS);
}

/** The visitor's last visit (any site), to fill in the form when they come again. */
export function lastVisit(phone) {
  return db('visitors').where({ phone }).orderBy('arrived_at', 'desc')
    .first('name', 'id_no', 'company', 'vehicle_reg', 'host', 'purpose', 'arrived_at');
}

const sameName = (a, b) => String(a ?? '').trim().replace(/\s+/g, ' ').toLowerCase() === String(b ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * One ID number, one person: the last visit with this ID under another name, if any.
 * (The register keeps a row per visit, so the same person's ID repeats; another name doesn't.)
 */
export async function idTakenBy(idNo, name) {
  if (!idNo) return null;
  const rows = await db('visitors').where({ id_no: idNo }).orderBy('arrived_at', 'desc').limit(20).select('name', 'arrived_at');
  return rows.find((r) => !sameName(r.name, name)) ?? null;
}

/** The ID number from this person's last visit (same phone, same name), or null. */
export async function idOnFile(phone, name) {
  const last = await db('visitors').where({ phone }).whereNotNull('id_no').orderBy('arrived_at', 'desc').first('name', 'id_no');
  return last && sameName(last.name, name) ? last.id_no : null;
}

/** The phone's last visit under another name: shared phones happen (drivers), so it's a question, not a block. */
export async function phoneUsedBy(phone, name) {
  const last = await db('visitors').where({ phone }).orderBy('arrived_at', 'desc').first('name', 'arrived_at');
  return last && !sameName(last.name, name) ? last : null;
}

/** Names for the "who are they seeing?" suggestions: staff at the site. */
export async function staffAt(siteId) {
  const users = await db('users').join('user_sites', 'user_sites.user_id', 'users.id')
    .where({ 'user_sites.site_id': siteId, 'users.is_active': true }).pluck('users.name');
  // Permanent employees (with their trade, so the gate can tell them apart). Casuals come and go
  // too often to list: visitors for them go to Reception.
  const employees = await db('employees').where({ site_id: siteId, is_active: true, category: 'permanent' }).select('name', 'trade');
  const byName = new Map();
  for (const e of employees) byName.set(e.name.toLowerCase(), { name: e.name, trade: e.trade });
  for (const name of users) if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), { name, trade: null });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Still on site from an earlier day: they were never cleared out. */
export const overdue = (v, today = localDay()) => v.status !== 'cleared' && localDay(v.arrived_at) < today;
