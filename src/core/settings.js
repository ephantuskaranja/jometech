// Settings admins change in the app, one value per key. Defaults live here, so a key with no row
// in the table simply has its default.
//
//   await getSetting('costing.target_margin')          → 30
//   await setSetting('costing.target_margin', 35, req)
//
// Values are kept in memory after the first read (one app process), and forgotten when changed here,
// so a setting read on every request (features.*) costs no query.
import { db } from './db.js';
import { audit } from './audit.js';

export const DEFAULTS = {
  'costing.target_margin': 30, // % of the price without VAT, for pricing advice on proformas
  // Parts of the app Jome-Tech can switch on when ready (System → Settings). Off: hidden from everyone.
  'features.enquiries': 0, // Enquiries: off while they move from paper; work starts at Proformas (client meeting 2026-11-29)
  // Pay rules (Staff → Payroll → Pay rules; attendance/pay.js). Times are the company's local time.
  'pay.day_start': '07:45',
  'pay.day_end': '18:30',
  'pay.saturday_end': '17:00',
  'pay.break_start': '13:00',
  'pay.break_end': '13:45',
  'pay.grace_until': '07:50', // clock in by then: the full day
  'pay.late_until': '08:30', // by then: the full day less the penalty; after: the hours worked
  'pay.late_penalty': 100, // KES
  'pay.rounding_minutes': 10, // hours are rounded down to these blocks
  // Sundays opened for work (special occasions, decided by managers and supervisors), same break and penalty.
  'pay.sunday_start': '08:00',
  'pay.sunday_end': '17:00',
  'pay.sunday_grace_until': '08:05',
  'pay.sunday_late_until': '08:45',
  // Overtime: offered only when clocked out more than this long after the day's end (counted from the end),
  // paid once the supervisor approves it, at the hourly rate × this.
  'pay.overtime_after_minutes': 60,
  'pay.overtime_rate': 1,
};

const cache = new Map();

/** Forget remembered values (after a change made outside setSetting, e.g. in tests). */
export function clearSettingsCache() {
  cache.clear();
}

export async function getSetting(key) {
  if (cache.has(key)) return cache.get(key);
  const row = await db('settings').where({ key }).first('value');
  const fallback = DEFAULTS[key];
  const value = !row ? fallback : typeof fallback === 'number' ? Number(row.value) : row.value;
  cache.set(key, value);
  return value;
}

export async function setSetting(key, value, actor) {
  await db.transaction(async (trx) => {
    const before = await trx('settings').where({ key }).first('value');
    const old = before ? before.value : String(DEFAULTS[key] ?? '');
    if (old === String(value)) return;
    await trx('settings').insert({ key, value: String(value), updated_by: actor.user.id }).onConflict('key').merge();
    await audit(trx, actor, { entity: 'setting', id: 0, action: 'update', before: { [key]: old }, after: { [key]: String(value) } });
  });
  cache.delete(key);
}

/** Permissions nobody holds while their part of the app is switched off. */
export async function switchedOffPermissions() {
  return (await getSetting('features.enquiries')) ? [] : ['enquiries.manage'];
}
