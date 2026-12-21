import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { httpError } from '../../core/validate.js';
import { isSunday } from './pay.js';

// Sunday work (special occasions): a supervisor or manager opens a Sunday for work at their site, with a reason.
// Only then is it marked and paid (pay.js: its own times). It is paid with the following week's payroll.

/** The opening of this site's Sunday, with who opened it, or null. */
export function opening(siteId, day, q = db) {
  return q('working_sundays as w').leftJoin('users as u', 'u.id', 'w.opened_by')
    .where({ 'w.site_id': siteId, 'w.day': day }).first('w.reason', 'w.opened_at', 'u.name as opened_by_name');
}

export async function openSunday(siteId, day, reason, actor) {
  if (!isSunday(day)) throw httpError(422, 'Only a Sunday is opened for work.');
  const why = String(reason ?? '').trim().slice(0, 255);
  if (why.length < 3) throw httpError(422, 'Say why this Sunday is worked, e.g. Urgent bus body for KBX 123A.');
  await db.transaction(async (trx) => {
    if (await trx('working_sundays').where({ site_id: siteId, day }).first('day')) return;
    await trx('working_sundays').insert({ site_id: siteId, day, reason: why, opened_by: actor.user.id });
    await audit(trx, actor, { entity: 'attendance', id: siteId, action: 'sunday_opened', summary: `Sunday ${day} opened for work: ${why}` });
  });
}

/** Closed again, only while nothing has been marked as worked on it. */
export async function closeSunday(siteId, day, actor) {
  await db.transaction(async (trx) => {
    const worked = await trx('attendance_days').where({ site_id: siteId, day }).whereIn('status', ['present', 'half']).first('id');
    if (worked) throw httpError(409, 'People are marked as working this Sunday. Mark them Off first, then close it.');
    if (await trx('attendance_confirmations').where({ site_id: siteId, day }).first('day')) throw httpError(409, 'This Sunday has been confirmed. A manager can reopen it.');
    const n = await trx('working_sundays').where({ site_id: siteId, day }).delete();
    if (n) await audit(trx, actor, { entity: 'attendance', id: siteId, action: 'sunday_closed', summary: `Sunday ${day} closed: not worked` });
  });
}

/** Which of these sites opened this Sunday. @returns {Promise<number[]>} */
export function sitesOpen(day, q = db) {
  return q('working_sundays').where({ day }).pluck('site_id');
}
