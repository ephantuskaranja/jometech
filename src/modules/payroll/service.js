import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { nextNumber } from '../../core/numbering.js';
import { httpError } from '../../core/validate.js';
import { STATUSES as ATTENDANCE, WORKED, firstPunchSites } from '../attendance/service.js';
import { fullHours, payRules } from '../attendance/pay.js';
import { sitesOpen } from '../attendance/sundays.js';

// Weekly payroll: ONE for the whole company each week (site_id null; user, 2026-12-23), Monday to Saturday,
// paid on the Saturday. Staff criss-cross the sites: each day is recorded (and confirmed) where it was worked.
// Payrolls made per site before then stay as they were; someone already on one of those that week stays there.
//
//   draft ──"Days are right"──▶ checked ──"Approve"──▶ approved (locked) ──every slip paid──▶ paid ──▶ closed
//
// Wages are paid hours × hourly rate, less late penalties (attendance/pay.js), from CONFIRMED attendance,
// plus or minus adjustments with a reason. No statutory deductions (agreed with Jome-Tech).
// Payslips from before pay by the hour (hours null) keep their days × daily rate.

export const STATUSES = {
  draft: { label: 'Draft', tone: 'neutral' },
  checked: { label: 'Checked', tone: 'info' },
  approved: { label: 'Approved', tone: 'info' },
  paid: { label: 'Paid', tone: 'ok' },
  closed: { label: 'Closed', tone: 'neutral' },
};

export const METHODS = { mpesa: 'M-Pesa', cash: 'Cash', bank: 'Bank' };

const round = (n) => Math.round(n * 100) / 100;
const kes = (n) => `KES ${Number(n).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const err = (status, message, field) => Object.assign(httpError(status, message), { field });

// ---------- weeks ----------

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The Monday of the week a day falls in. */
export function weekStartOf(day) {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 Sunday
  return addDays(day, -((dow + 6) % 7));
}

/** Monday to Saturday of a week, and its pay day (the Saturday). */
export function weekDays(weekStart) {
  const days = Array.from({ length: 6 }, (_, i) => addDays(weekStart, i));
  return { days, payDay: days[5], weekEnd: days[5] };
}

/** The Sunday before a week: worked only when opened for it, and then paid with this week. */
export const sundayBefore = (weekStart) => addDays(weekStart, -1);

/** The days a week's payroll counts at a site: the Sunday before (if this site opened it), then Monday to Saturday. */
async function payDays(siteId, weekStart, trx) {
  const { days } = weekDays(weekStart);
  const sunday = sundayBefore(weekStart);
  return (await sitesOpen(sunday, trx)).includes(siteId) ? [sunday, ...days] : days;
}

/** Days the company is closed at a site (Settings → Closed days, for every site or this one): not worked, not paid. */
export async function closedDays(siteId, days, trx = db) {
  return new Set(await trx('closed_days').whereIn('day', days).where((w) => w.whereNull('site_id').orWhere('site_id', siteId)).distinct().pluck('day'));
}

/**
 * Which of the week's days are confirmed at the site (payroll needs all six, and an opened Sunday before them).
 * A closed day (Christmas…) needs no confirming: payroll doesn't wait for it, so the week can be prepared before it.
 */
export async function confirmedDays(siteId, weekStart, trx = db) {
  const days = await payDays(siteId, weekStart, trx);
  const done = new Set(await trx('attendance_confirmations').where({ site_id: siteId }).whereIn('day', days).pluck('day'));
  const closed = await closedDays(siteId, days, trx);
  return days.map((day) => ({ day, confirmed: done.has(day), closed: closed.has(day) }));
}

// ---------- working out the slips ----------

/**
 * Days at OTHER sites that this site's staff worked and that aren't confirmed yet: its payroll waits for them.
 * A day belongs to where it was saved, or before that to the site of the first punch (see attendance/service.js).
 * @returns {Promise<{ day: string, site_id: number, site_name: string }[]>}
 */
export async function waitingOnOtherSites(siteId, weekStart, trx = db) {
  const sunday = sundayBefore(weekStart);
  const sundaySites = await sitesOpen(sunday, trx);
  const days = [sunday, ...weekDays(weekStart).days];
  const staff = await trx('employees').where({ site_id: siteId }).pluck('id');
  const saved = await trx('attendance_days').whereIn('employee_id', staff).whereIn('day', days).select('employee_id', 'day', 'site_id');
  const owners = new Map(await firstPunchSites(trx, staff, days));
  for (const s of saved) owners.set(`${s.employee_id}|${s.day}`, s.site_id);
  const needed = new Map();
  for (const [key, owner] of owners) {
    if (key.endsWith(`|${sunday}`) && !sundaySites.includes(owner)) continue; // a Sunday not opened there isn't worked
    if (owner !== siteId) needed.set(`${owner}|${key.split('|')[1]}`, { site_id: owner, day: key.split('|')[1] });
  }
  if (!needed.size) return [];
  const sites = await trx('sites').select('id', 'name');
  const done = new Set((await trx('attendance_confirmations').whereIn('day', days).select('site_id', 'day')).map((c) => `${c.site_id}|${c.day}`));
  return [...needed.entries()].filter(([key]) => !done.has(key))
    .map(([, n]) => ({ ...n, site_name: sites.find((x) => x.id === n.site_id)?.name }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * The sites a company payroll waits for: those with punches on their machines, or days saved, that week
 * (with the Sunday before). A site where nobody worked has nothing to confirm.
 */
export async function sitesWorked(weekStart, trx = db) {
  const days = [sundayBefore(weekStart), ...weekDays(weekStart).days];
  const punched = await trx('attendance_punches as p').join('clock_devices as d', 'd.id', 'p.device_id').whereIn('p.day', days).whereNotNull('d.site_id').distinct().pluck('d.site_id');
  const saved = await trx('attendance_days').whereIn('day', days).distinct().pluck('site_id');
  // Staff who don't clock in leave no punches: their site still has days to confirm once anyone has punched that week.
  // Only from when they joined (or were added): nobody is owed days from before.
  const noClock = punched.length ? await trx('employees').where({ is_active: true, no_clock: true })
    .whereRaw('COALESCE(joined_on, DATE(created_at)) <= ?', [days.at(-1)]).distinct().pluck('site_id') : [];
  const ids = [...new Set([...punched, ...saved, ...noClock])];
  return ids.length ? trx('sites').whereIn('id', ids).orderBy('name').select('id', 'name') : [];
}

/** Each site worked that week, with which of its days are confirmed. */
export async function companyDays(weekStart, trx = db) {
  const sites = await sitesWorked(weekStart, trx);
  return Promise.all(sites.map(async (s) => ({ ...s, days: await confirmedDays(s.id, weekStart, trx) })));
}

/** Refuses unless every day is confirmed: at every site worked (company), or at the site and wherever its staff worked. */
async function requireConfirmed(trx, siteId, weekStart) {
  if (siteId === null) {
    const open = (await companyDays(weekStart, trx)).flatMap((s) => s.days.filter((d) => !d.confirmed && !d.closed).map((d) => `${s.name} ${d.day}`));
    if (open.length) throw httpError(409, `Lock every day of the week for payroll in Attendance first. Not locked yet: ${open.slice(0, 8).join(', ')}${open.length > 8 ? ` and ${open.length - 8} more` : ''}.`);
    return;
  }
  const missing = (await confirmedDays(siteId, weekStart, trx)).filter((d) => !d.confirmed && !d.closed);
  if (missing.length) throw httpError(409, `Lock every day of the week for payroll in Attendance first. Not locked yet: ${missing.map((d) => d.day).join(', ')}.`);
  const others = await waitingOnOtherSites(siteId, weekStart, trx);
  if (others.length) throw httpError(409, `Some of your staff worked at another site. Waiting for it to confirm: ${others.map((o) => `${o.site_name} ${o.day}`).join(', ')}.`);
}

/**
 * Everyone whose home site this is, with what they worked that week at ANY site: one payslip per person.
 * Someone already on another payroll that week (their home site changed) stays there, so nobody is paid twice.
 */
async function workedOut(trx, siteId, weekStart, exceptPayrollId = null) {
  const days = [sundayBefore(weekStart), ...weekDays(weekStart).days]; // a Sunday is only saved once opened
  const rows = await trx('attendance_days as a').join('employees as e', 'e.id', 'a.employee_id').join('sites as s', 's.id', 'a.site_id')
    .where((w) => (siteId === null ? w : w.where('e.site_id', siteId))).whereIn('a.day', days) // the company payroll: everyone
    .select('a.employee_id', 'a.day', 'a.status', 'a.paid_hours', 'a.late_penalty', 'a.overtime_hours', 'a.site_id', 'a.full_day', 'a.hours as worked', 'a.note', 'e.hourly_rate', 's.name as site_name');
  const rules = await payRules();
  // Closed days aren't paid (the client's choice, 2026-12-22), even if something was saved on one.
  const closed = await trx('closed_days').whereIn('day', days).select('day', 'site_id');
  const isClosed = (r) => closed.some((c) => c.day === r.day && (c.site_id === null || c.site_id === r.site_id));
  const elsewhere = trx('payslips as sl').join('payrolls as pr', 'pr.id', 'sl.payroll_id').where('pr.week_start', weekStart);
  if (exceptPayrollId) elsewhere.whereNot('pr.id', exceptPayrollId);
  const onAnother = new Set(await elsewhere.pluck('sl.employee_id'));
  const weekday = fullHours(weekStart, rules); // a Monday: 10 hours
  const people = new Map();
  for (const r of rows) {
    if (onAnother.has(r.employee_id) || isClosed(r)) continue;
    const p = people.get(r.employee_id) ?? { employee_id: r.employee_id, hourly_rate: r.hourly_rate === null ? null : Number(r.hourly_rate), detail: {}, days: 0, hours: 0, pay_hours: 0, late: 0, overtime: 0 };
    // A day saved before pay by the hour has no paid hours: a full (or half) day of them.
    const hours = !WORKED.has(r.status) ? 0 : r.paid_hours !== null ? Number(r.paid_hours) : (ATTENDANCE[r.status]?.days ?? 0) * fullHours(r.day, rules);
    const late = WORKED.has(r.status) ? Number(r.late_penalty) : 0;
    const overtime = WORKED.has(r.status) ? Number(r.overtime_hours ?? 0) : 0; // approved by the supervisor only
    // A full Saturday (8.5 h) or Sunday (8.25 h) pays a full day: each day's hours count as their share of it.
    const full = fullHours(r.day, rules);
    const payHours = full === weekday ? hours : (hours * weekday) / full;
    // Paid a full day as agreed (To check): what the punches showed, and why, stay with it.
    const agreed = WORKED.has(r.status) && r.full_day ? { worked: r.worked === null ? null : Number(r.worked), why: r.note ?? null } : null;
    p.detail[r.day] = { status: r.status, site: r.site_name, hours, late, ...(overtime ? { overtime } : {}), ...(full !== weekday && hours ? { full } : {}), ...(agreed ? { agreed } : {}) };
    p.pay_hours += payHours;
    p.days += ATTENDANCE[r.status]?.days ?? 0;
    p.hours = round(p.hours + hours);
    p.late = round(p.late + late);
    p.overtime = round(p.overtime + overtime);
    people.set(r.employee_id, p);
  }
  return [...people.values()].filter((p) => p.hours > 0 || p.overtime > 0).map((p) => ({ ...p, pay_hours: Math.round(p.pay_hours * 10000) / 10000, overtime_rate: Number(rules.overtime_rate ?? 1) }));
}

/** Recomputes a slip's base and net from its hours, rate, late penalties, approved overtime and adjustments. */
async function settle(trx, slipId) {
  const slip = await trx('payslips').where({ id: slipId }).first('days', 'daily_rate', 'hours', 'pay_hours', 'hourly_rate', 'late_penalties', 'overtime_hours', 'overtime_rate');
  const [{ adj }] = await trx('payslip_adjustments').where({ payslip_id: slipId }).select(trx.raw('COALESCE(SUM(amount), 0) as adj'));
  let base = 0;
  let overtimePay = 0;
  if (slip.hours !== null && slip.hourly_rate !== null) {
    overtimePay = round(Number(slip.overtime_hours) * Number(slip.hourly_rate) * Number(slip.overtime_rate));
    const payHours = slip.pay_hours === null ? Number(slip.hours) : Number(slip.pay_hours); // null: from before shares of a day
    base = round(payHours * Number(slip.hourly_rate) - Number(slip.late_penalties) + overtimePay);
  } else if (slip.hours === null && slip.daily_rate !== null) base = round(Number(slip.days) * Number(slip.daily_rate)); // before pay by the hour
  await trx('payslips').where({ id: slipId }).update({ base, overtime_pay: overtimePay, adjustments: Number(adj), net: round(base + Number(adj)) });
}

async function settlePayroll(trx, payrollId) {
  const [{ total }] = await trx('payslips').where({ payroll_id: payrollId }).select(trx.raw('COALESCE(SUM(net), 0) as total'));
  await trx('payrolls').where({ id: payrollId }).update({ total: Number(total) });
}

async function writeSlips(trx, payrollId, people) {
  for (const p of people) {
    const values = { days: p.days, hours: p.hours, pay_hours: p.pay_hours, days_detail: JSON.stringify(p.detail), daily_rate: null, hourly_rate: p.hourly_rate, late_penalties: p.late, overtime_hours: p.overtime, overtime_rate: p.overtime_rate };
    await trx('payslips').insert({ payroll_id: payrollId, employee_id: p.employee_id, ...values }).onConflict(['payroll_id', 'employee_id']).merge(values);
    const slip = await trx('payslips').where({ payroll_id: payrollId, employee_id: p.employee_id }).first('id');
    await settle(trx, slip.id);
  }
}

async function load(trx, payrollId, statuses) {
  const p = await trx('payrolls').where({ id: payrollId }).forUpdate().first();
  if (!p) throw httpError(404, 'That payroll doesn’t exist.');
  if (statuses && !statuses.includes(p.status)) throw httpError(409, `${p.number} is ${STATUSES[p.status].label.toLowerCase()}, so that can’t be done now.`);
  return p;
}

/** siteId null: the company payroll (the only kind made now). @returns {Promise<{ id: number, number: string }>} */
export async function preparePayroll(siteId, weekStart, actor) {
  return db.transaction(async (trx) => {
    const same = trx('payrolls').where({ week_start: weekStart });
    if (await (siteId === null ? same.whereNull('site_id') : same.where({ site_id: siteId })).first('id')) throw httpError(409, 'This week already has a payroll.');
    await requireConfirmed(trx, siteId, weekStart);
    const people = await workedOut(trx, siteId, weekStart);
    if (!people.length) throw httpError(409, siteId === null ? 'Nobody worked that week (or they are on a site payroll already).' : 'None of this site’s staff worked that week.');
    const { payDay } = weekDays(weekStart);
    const number = await nextNumber(trx, 'payroll', new Date(`${payDay}T12:00:00Z`));
    const [id] = await trx('payrolls').insert({ number, site_id: siteId, week_start: weekStart, pay_day: payDay, prepared_by: actor.user.id });
    await writeSlips(trx, id, people);
    await settlePayroll(trx, id);
    await audit(trx, actor, { entity: 'payroll', id, action: 'create', summary: `${number}: ${people.length} people, week of ${weekStart}` });
    return { id, number };
  });
}

/** After attendance was reopened and changed: days and rates again; adjustments stay. Draft only. */
export async function recalculate(payrollId, actor) {
  await db.transaction(async (trx) => {
    const p = await load(trx, payrollId, ['draft']);
    await requireConfirmed(trx, p.site_id, p.week_start);
    const people = await workedOut(trx, p.site_id, p.week_start, payrollId);
    await writeSlips(trx, payrollId, people);
    // Someone no longer on it: kept only if they have adjustments (then at 0 days).
    const keep = new Set(people.map((x) => x.employee_id));
    for (const slip of await trx('payslips').where({ payroll_id: payrollId }).select('id', 'employee_id')) {
      if (keep.has(slip.employee_id)) continue;
      const hasAdj = await trx('payslip_adjustments').where({ payslip_id: slip.id }).first('id');
      if (hasAdj) {
        await trx('payslips').where({ id: slip.id }).update({ days: 0, hours: 0, late_penalties: 0, overtime_hours: 0, days_detail: '{}' });
        await settle(trx, slip.id);
      } else {
        await trx('payslips').where({ id: slip.id }).delete();
      }
    }
    await settlePayroll(trx, payrollId);
    await trx('payrolls').where({ id: payrollId }).update({ recalc_needed: null }); // the reopened day is in it now
    await audit(trx, actor, { entity: 'payroll', id: payrollId, action: 'recalculated', summary: 'Worked out again from attendance' });
  });
}

// ---------- adjustments ----------

export async function addAdjustment(slipId, { amount, reason }, actor) {
  await db.transaction(async (trx) => {
    const slip = await trx('payslips as s').join('employees as e', 'e.id', 's.employee_id').where('s.id', slipId).first('s.id', 's.payroll_id', 'e.name');
    if (!slip) throw httpError(404, 'That payslip doesn’t exist.');
    await load(trx, slip.payroll_id, ['draft', 'checked']);
    await trx('payslip_adjustments').insert({ payslip_id: slipId, amount, reason, created_by: actor.user.id });
    await settle(trx, slipId);
    await settlePayroll(trx, slip.payroll_id);
    await audit(trx, actor, { entity: 'payroll', id: slip.payroll_id, action: 'adjusted', summary: `${slip.name}: ${amount > 0 ? '+' : ''}${kes(amount)} (${reason})` });
  });
}

export async function removeAdjustment(adjustmentId, actor) {
  await db.transaction(async (trx) => {
    const a = await trx('payslip_adjustments as a').join('payslips as s', 's.id', 'a.payslip_id').join('employees as e', 'e.id', 's.employee_id')
      .where('a.id', adjustmentId).first('a.id', 'a.amount', 'a.reason', 'a.payslip_id', 's.payroll_id', 'e.name');
    if (!a) throw httpError(404, 'That adjustment doesn’t exist.');
    await load(trx, a.payroll_id, ['draft', 'checked']);
    await trx('payslip_adjustments').where({ id: adjustmentId }).delete();
    await settle(trx, a.payslip_id);
    await settlePayroll(trx, a.payroll_id);
    await audit(trx, actor, { entity: 'payroll', id: a.payroll_id, action: 'adjusted', summary: `${a.name}: removed ${kes(a.amount)} (${a.reason})` });
  });
}

// ---------- the steps ----------

/** The supervisor confirms the days are right (they see days, not money). */
export async function markChecked(payrollId, actor) {
  await db.transaction(async (trx) => {
    const p = await load(trx, payrollId, ['draft']);
    if (p.recalc_needed) throw httpError(409, `Work it out again first: ${p.recalc_needed}.`);
    await trx('payrolls').where({ id: payrollId }).update({ status: 'checked', checked_at: trx.fn.now(), checked_by: actor.user.id });
    await audit(trx, actor, { entity: 'payroll', id: payrollId, action: 'payroll_checked', summary: 'Days checked' });
  });
}

/** Back to draft, to work it out again (after attendance was corrected). */
export async function backToDraft(payrollId, actor) {
  await db.transaction(async (trx) => {
    await load(trx, payrollId, ['checked']);
    await trx('payrolls').where({ id: payrollId }).update({ status: 'draft', checked_at: null, checked_by: null });
    await audit(trx, actor, { entity: 'payroll', id: payrollId, action: 'payroll_reopened', summary: 'Back to draft' });
  });
}

/** Locks it. Everyone must have an hourly rate and nobody can be owed less than nothing. */
export async function approve(payrollId, actor) {
  await db.transaction(async (trx) => {
    const p = await load(trx, payrollId, ['checked']);
    if (p.recalc_needed) throw httpError(409, `Work it out again first: ${p.recalc_needed}.`);
    const slips = await trx('payslips as s').join('employees as e', 'e.id', 's.employee_id').where('s.payroll_id', payrollId).select('e.name', 's.daily_rate', 's.hourly_rate', 's.net');
    const noRate = slips.filter((s) => s.hourly_rate === null && s.daily_rate === null);
    if (noRate.length) throw httpError(422, `Add an hourly rate first (Employees): ${noRate.map((s) => s.name).join(', ')}. Then put the payroll back to draft and work it out again.`);
    const negative = slips.filter((s) => Number(s.net) < 0);
    if (negative.length) throw httpError(422, `Pay can’t be below zero: ${negative.map((s) => s.name).join(', ')}. Reduce their deductions.`);
    await trx('payrolls').where({ id: payrollId }).update({ status: 'approved', approved_at: trx.fn.now(), approved_by: actor.user.id });
    await audit(trx, actor, { entity: 'payroll', id: payrollId, action: 'payroll_approved', summary: `Approved: ${kes(p.total)}` });
  });
}

/** One person paid, or (slipId null) everyone not yet paid. When nobody is left, the payroll is paid. */
export async function markPaid(payrollId, slipId, { method, reference }, actor) {
  await db.transaction(async (trx) => {
    await load(trx, payrollId, ['approved']);
    const q = trx('payslips').where({ payroll_id: payrollId }).whereNull('paid_at');
    if (slipId) q.where({ id: slipId });
    const n = await q.update({ paid_at: trx.fn.now(), paid_method: method, paid_reference: reference, paid_by: actor.user.id });
    if (!n) throw httpError(409, slipId ? 'That payslip is already paid.' : 'Everyone is already paid.');
    const left = await trx('payslips').where({ payroll_id: payrollId }).whereNull('paid_at').first('id');
    if (!left) await trx('payrolls').where({ id: payrollId }).update({ status: 'paid' });
    await audit(trx, actor, { entity: 'payroll', id: payrollId, action: 'payroll_paid', summary: `${n} ${n === 1 ? 'person' : 'people'} paid by ${METHODS[method]}${reference ? ` (${reference})` : ''}` });
  });
}

export async function close(payrollId, actor) {
  await db.transaction(async (trx) => {
    await load(trx, payrollId, ['paid']);
    await trx('payrolls').where({ id: payrollId }).update({ status: 'closed', closed_at: trx.fn.now(), closed_by: actor.user.id });
    await audit(trx, actor, { entity: 'payroll', id: payrollId, action: 'payroll_closed', summary: 'Closed' });
  });
}

// ---------- reading ----------

export async function getPayroll(id) {
  const p = await db('payrolls as p').leftJoin('sites as s', 's.id', 'p.site_id')
    .leftJoin('users as pu', 'pu.id', 'p.prepared_by').leftJoin('users as cu', 'cu.id', 'p.checked_by').leftJoin('users as au', 'au.id', 'p.approved_by')
    .where('p.id', id)
    .first('p.*', 's.name as site_name', 'pu.name as prepared_by_name', 'cu.name as checked_by_name', 'au.name as approved_by_name');
  if (!p) return null;
  p.company = p.site_id === null;
  if (p.company) p.site_name = 'All sites';
  p.days = weekDays(p.week_start).days;
  const sunday = sundayBefore(p.week_start);
  p.slips = await db('payslips as sl').join('employees as e', 'e.id', 'sl.employee_id').leftJoin('users as u', 'u.id', 'sl.paid_by')
    .leftJoin('sites as hs', 'hs.id', 'e.site_id')
    .where('sl.payroll_id', id).orderBy('e.name')
    .select('sl.*', 'e.name', 'e.number as employee_number', 'e.trade', 'e.phone', 'e.mpesa_phone', 'hs.name as home_site', 'u.name as paid_by_name');
  const adjustments = await db('payslip_adjustments').whereIn('payslip_id', p.slips.map((s) => s.id)).orderBy('id');
  for (const s of p.slips) {
    const stored = JSON.parse(s.days_detail || '{}');
    s.detail = Object.fromEntries(Object.entries(stored).map(([day, d]) => [day, d.status]));
    s.day_hours = Object.fromEntries(Object.entries(stored).filter(([, d]) => d.hours !== undefined).map(([day, d]) => [day, { hours: d.hours, late: d.late, overtime: d.overtime ?? 0, full: d.full ?? null, agreed: d.agreed ?? null }]));
    // Paid for more hours than worked when a short day (Saturday, Sunday) was worked: its share of a full day.
    s.paid_as = s.pay_hours !== null && Math.abs(Number(s.pay_hours) - Number(s.hours)) >= 0.005 ? Number(s.pay_hours) : null;
    s.hourly = s.hours !== null; // false: a payslip from before pay by the hour (days × daily rate)
    // Only the days worked away from their own site need saying.
    const own = p.company ? s.home_site : p.site_name;
    s.worked_at = Object.fromEntries(Object.entries(stored).filter(([, d]) => d.site !== own).map(([day, d]) => [day, d.site]));
    s.adjustment_lines = adjustments.filter((a) => a.payslip_id === s.id);
  }
  // A Sunday worked before the week is paid with it: shown as its first column.
  if (p.slips.some((s) => s.detail[sunday])) p.days = [sunday, ...p.days];
  p.paidCount = p.slips.filter((s) => s.paid_at).length;
  return p;
}

export function listPayrolls(siteIds) {
  return db('payrolls as p').leftJoin('sites as s', 's.id', 'p.site_id').where((w) => w.whereIn('p.site_id', siteIds).orWhereNull('p.site_id'))
    .orderBy('p.week_start', 'desc').orderBy('s.name').limit(100)
    .select('p.id', 'p.number', 'p.week_start', 'p.pay_day', 'p.status', 'p.total', db.raw("COALESCE(s.name, 'All sites') as site_name"),
      db('payslips').whereRaw('payroll_id = p.id').count().as('people'));
}

/** siteId null: the company payroll. */
export function payrollFor(siteId, weekStart) {
  const q = db('payrolls').where({ week_start: weekStart });
  return (siteId === null ? q.whereNull('site_id') : q.where({ site_id: siteId })).first('id', 'number', 'status');
}

/** Site payrolls from before the company payroll, for a week (shown so nobody looks for them). */
export function sitePayrollsFor(weekStart) {
  return db('payrolls as p').join('sites as s', 's.id', 'p.site_id').where('p.week_start', weekStart).orderBy('s.name').select('p.id', 'p.number', 'p.status', 's.name as site_name');
}
