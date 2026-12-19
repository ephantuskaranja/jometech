import { getSetting, setSetting } from '../../core/settings.js';

// Pay rules (payroll personnel, 2026-12-19): staff are paid by the hour; the times and amounts below are
// changed on Staff → Payroll → Pay rules, not in code (stored in settings; defaults in core/settings.js).
//
//   working day 07:45–18:30 (Saturday to 17:00), break 13:00–13:45 not paid → 10 h a day, 8.5 on Saturday
//   clock in by 07:50 (5 minutes' grace)   the full day
//   07:51–08:30                            the full day, less the late penalty (100/-)
//   after 08:30                            the hours worked from when they clocked in
//   leaving early                          the hours worked; leaving within the rounding of the end counts as the end
//   hours are rounded down to whole blocks of `rounding` minutes (10); nobody is paid for coming early
//
// A day's paid hours and penalty are worked out when attendance is saved and kept on the day: a later change to
// the rules doesn't touch days already saved, nor approved payroll.

export const RULES = {
  day_start: { key: 'pay.day_start', label: 'Work starts', type: 'time' },
  day_end: { key: 'pay.day_end', label: 'Work ends (Monday to Friday)', type: 'time' },
  saturday_end: { key: 'pay.saturday_end', label: 'Work ends on Saturday', type: 'time' },
  break_start: { key: 'pay.break_start', label: 'Break starts', type: 'time' },
  break_end: { key: 'pay.break_end', label: 'Break ends', type: 'time' },
  grace_until: { key: 'pay.grace_until', label: 'Clock in by this time for a full day', type: 'time' },
  late_until: { key: 'pay.late_until', label: 'Latest clock-in for a full day less the penalty', type: 'time' },
  late_penalty: { key: 'pay.late_penalty', label: 'Late penalty (KES)', type: 'money' },
  rounding: { key: 'pay.rounding_minutes', label: 'Round hours down to blocks of (minutes)', type: 'minutes' },
};

export const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
export const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(Math.round(min % 60)).padStart(2, '0')}`;
const isSaturday = (day) => new Date(`${day}T12:00:00Z`).getUTCDay() === 6;
const round2 = (n) => Math.round(n * 100) / 100;

/** The rules as they are now. @returns {Promise<Record<keyof RULES, string|number>>} */
export async function payRules() {
  const entries = await Promise.all(Object.entries(RULES).map(async ([name, r]) => [name, await getSetting(r.key)]));
  return Object.fromEntries(entries);
}

/** Checks a full set of rules from the form; returns the problems by field. */
export function checkRules(values) {
  const errors = {};
  for (const [name, r] of Object.entries(RULES)) {
    const v = String(values[name] ?? '').trim();
    if (r.type === 'time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) errors[name] = 'Enter a time like 07:45';
    if (r.type === 'money' && !(v !== '' && Number(v) >= 0 && Number(v) <= 99_999)) errors[name] = 'Enter an amount from 0';
    if (r.type === 'minutes' && !(Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 60 && v !== '')) errors[name] = 'Enter whole minutes from 1 to 60';
  }
  if (Object.keys(errors).length) return errors;
  const m = Object.fromEntries(Object.keys(RULES).filter((k) => RULES[k].type === 'time').map((k) => [k, toMin(values[k])]));
  if (m.day_end <= m.day_start) errors.day_end = 'Work must end after it starts';
  if (m.saturday_end <= m.day_start) errors.saturday_end = 'Work must end after it starts';
  if (m.break_end <= m.break_start) errors.break_end = 'The break must end after it starts';
  else if (m.break_start < m.day_start || m.break_end > Math.min(m.day_end, m.saturday_end)) errors.break_start = 'The break must fall inside the working day';
  if (m.grace_until < m.day_start) errors.grace_until = 'No earlier than work starts';
  if (m.late_until < m.grace_until) errors.late_until = 'No earlier than the full-day time above';
  return errors;
}

export async function saveRules(values, actor) {
  for (const [name, r] of Object.entries(RULES)) {
    const v = String(values[name]).trim();
    await setSetting(r.key, r.type === 'time' ? v : Number(v), actor);
  }
}

/** Minutes paid between two times of the day: the break isn't. */
function worked(from, to, rules) {
  const [bs, be] = [toMin(rules.break_start), toMin(rules.break_end)];
  return Math.max(0, to - from) - Math.max(0, Math.min(to, be) - Math.max(from, bs));
}

/** A full day's paid hours: 10 Monday to Friday, 8.5 on Saturday (with the default rules). */
export function fullHours(day, rules) {
  const end = toMin(isSaturday(day) ? rules.saturday_end : rules.day_end);
  return round2(worked(toMin(rules.day_start), end, rules) / 60);
}

/**
 * One day's pay from when they clocked in and out.
 * @returns {{ paid_hours: number|null, late_penalty: number, arrival: 'on_time'|'late'|'hours'|null, full_hours: number }}
 *   paid_hours null: no clock-out, so the supervisor enters them.
 */
export function payForDay(day, firstIn, lastOut, rules) {
  const full = fullHours(day, rules);
  if (!firstIn) return { paid_hours: null, late_penalty: 0, arrival: null, full_hours: full };
  const start = toMin(rules.day_start);
  const end = toMin(isSaturday(day) ? rules.saturday_end : rules.day_end);
  const step = Number(rules.rounding) || 1;
  const inAt = toMin(firstIn);
  let arrival = 'on_time';
  let from = start;
  if (inAt > toMin(rules.late_until)) { arrival = 'hours'; from = inAt; } else if (inAt > toMin(rules.grace_until)) arrival = 'late';
  const late_penalty = arrival === 'late' ? Number(rules.late_penalty) : 0;
  if (!lastOut) return { paid_hours: null, late_penalty, arrival, full_hours: full };
  let to = Math.min(toMin(lastOut), end);
  if (to >= end - step) to = end; // left within the rounding of the end: the end
  const minutes = Math.floor(worked(from, to, rules) / step) * step;
  return { paid_hours: Math.min(full, round2(minutes / 60)), late_penalty, arrival, full_hours: full };
}

export const ARRIVAL = {
  on_time: null,
  late: { label: 'Late', tone: 'warn' },
  hours: { label: 'Late: paid by the hour', tone: 'bad' },
};
