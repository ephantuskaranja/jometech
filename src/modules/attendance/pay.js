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
//   Sunday, only when opened for work (attendance/sundays.js): 08:00–17:00, same break → 8.25 h; full day if in
//   by 08:05, less the penalty up to 08:45; normal hourly rate, paid with the following week's payroll
//   overtime: offered only when they clock out more than `overtime_after` (60 minutes) after the day's end;
//   counted from the end (18:30), rounded down like the rest; paid only once the supervisor approves it on the
//   attendance day, at the hourly rate × `overtime_rate` (1 to start with)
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
  sunday_start: { key: 'pay.sunday_start', label: 'Sunday: work starts', type: 'time' },
  sunday_end: { key: 'pay.sunday_end', label: 'Sunday: work ends', type: 'time' },
  sunday_grace_until: { key: 'pay.sunday_grace_until', label: 'Sunday: clock in by this time for a full day', type: 'time' },
  sunday_late_until: { key: 'pay.sunday_late_until', label: 'Sunday: latest clock-in for a full day less the penalty', type: 'time' },
  overtime_after: { key: 'pay.overtime_after_minutes', label: 'Overtime only when they clock out this long after the end (minutes)', type: 'wait' },
  overtime_rate: { key: 'pay.overtime_rate', label: 'Overtime pay: the hourly rate times', type: 'rate' },
};

export const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
export const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(Math.round(min % 60)).padStart(2, '0')}`;
const weekday = (day) => new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 Sunday … 6 Saturday
export const isSunday = (day) => weekday(day) === 0;

/** The day's times: Sunday has its own; Saturday ends earlier. */
function dayTimes(day, r) {
  if (isSunday(day)) return { start: toMin(r.sunday_start), end: toMin(r.sunday_end), grace: toMin(r.sunday_grace_until), late: toMin(r.sunday_late_until) };
  return { start: toMin(r.day_start), end: toMin(weekday(day) === 6 ? r.saturday_end : r.day_end), grace: toMin(r.grace_until), late: toMin(r.late_until) };
}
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
    if (r.type === 'wait' && !(Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 360 && v !== '')) errors[name] = 'Enter whole minutes from 0 to 360';
    if (r.type === 'rate' && !(v !== '' && Number(v) >= 1 && Number(v) <= 3 && /^\d+(\.\d{1,2})?$/.test(v))) errors[name] = 'Enter 1 for the normal rate, or up to 3 (e.g. 1.5)';
  }
  if (Object.keys(errors).length) return errors;
  const m = Object.fromEntries(Object.keys(RULES).filter((k) => RULES[k].type === 'time').map((k) => [k, toMin(values[k])]));
  if (m.day_end <= m.day_start) errors.day_end = 'Work must end after it starts';
  if (m.saturday_end <= m.day_start) errors.saturday_end = 'Work must end after it starts';
  if (m.break_end <= m.break_start) errors.break_end = 'The break must end after it starts';
  else if (m.break_start < m.day_start || m.break_end > Math.min(m.day_end, m.saturday_end)) errors.break_start = 'The break must fall inside the working day';
  if (m.grace_until < m.day_start) errors.grace_until = 'No earlier than work starts';
  if (m.late_until < m.grace_until) errors.late_until = 'No earlier than the full-day time above';
  if (m.sunday_end <= m.sunday_start) errors.sunday_end = 'Work must end after it starts';
  else if (!errors.break_start && !errors.break_end && (m.break_start < m.sunday_start || m.break_end > m.sunday_end)) errors.break_start = 'The break must fall inside the working day (Sunday too)';
  if (m.sunday_grace_until < m.sunday_start) errors.sunday_grace_until = 'No earlier than work starts';
  if (m.sunday_late_until < m.sunday_grace_until) errors.sunday_late_until = 'No earlier than the full-day time above';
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

/** A full day's paid hours: 10 Monday to Friday, 8.5 on Saturday, 8.25 on Sunday (with the default rules). */
export function fullHours(day, rules) {
  const t = dayTimes(day, rules);
  return round2(worked(t.start, t.end, rules) / 60);
}

/**
 * Overtime the punches qualify for: clocked out more than `overtime_after` minutes after the day's end, counted
 * from the end, rounded down to the rounding blocks. Only paid once the supervisor approves it.
 */
export function overtimeFor(day, lastOut, rules) {
  if (!lastOut) return 0;
  const { end } = dayTimes(day, rules);
  const out = toMin(lastOut);
  if (out <= end + Number(rules.overtime_after ?? 60)) return 0;
  const step = Number(rules.rounding) || 1;
  return round2((Math.floor((out - end) / step) * step) / 60);
}

/**
 * One day's pay from when they clocked in and out.
 * @returns {{ paid_hours: number|null, late_penalty: number, arrival: 'on_time'|'late'|'hours'|null, full_hours: number, overtime: number }}
 *   paid_hours null: no clock-out, so the supervisor enters them. overtime: hours offered, for the supervisor to approve.
 */
export function payForDay(day, firstIn, lastOut, rules) {
  const full = fullHours(day, rules);
  const overtime = firstIn ? overtimeFor(day, lastOut, rules) : 0;
  if (!firstIn) return { paid_hours: null, late_penalty: 0, arrival: null, full_hours: full, overtime };
  const { start, end, grace, late } = dayTimes(day, rules);
  const step = Number(rules.rounding) || 1;
  const inAt = toMin(firstIn);
  let arrival = 'on_time';
  let from = start;
  if (inAt > late) { arrival = 'hours'; from = inAt; } else if (inAt > grace) arrival = 'late';
  const late_penalty = arrival === 'late' ? Number(rules.late_penalty) : 0;
  if (!lastOut) return { paid_hours: null, late_penalty, arrival, full_hours: full, overtime };
  let to = Math.min(toMin(lastOut), end);
  if (to >= end - step) to = end; // left within the rounding of the end: the end
  if (from === start && to === end) return { paid_hours: full, late_penalty, arrival, full_hours: full, overtime }; // the whole day, unrounded (8 h 15 on a Sunday)
  const minutes = Math.floor(worked(from, to, rules) / step) * step;
  return { paid_hours: Math.min(full, round2(minutes / 60)), late_penalty, arrival, full_hours: full, overtime };
}

/**
 * A day with one punch missing, worked out as if the missing one were at the usual time: a forgotten evening
 * punch as leaving at the end of the day, a forgotten morning one as coming at the start. For To check's
 * "Same as punches" button. Null when there is no punch to go by.
 */
export function hoursFromOnePunch(day, firstIn, lastOut, rules) {
  const { start, end } = dayTimes(day, rules);
  if (firstIn && !lastOut) return payForDay(day, firstIn, hhmm(end), rules).paid_hours;
  if (!firstIn && lastOut) return payForDay(day, hhmm(start), lastOut, rules).paid_hours;
  return null;
}

export const ARRIVAL = {
  on_time: null,
  late: { label: 'Late', tone: 'warn' },
  hours: { label: 'Late: paid by the hour', tone: 'bad' },
};
