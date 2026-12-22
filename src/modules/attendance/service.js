import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { httpError } from '../../core/validate.js';
import { config } from '../../config.js';
import { summarize } from './day.js';
import { payForDay, payRules, isSunday, fullHours as fullHoursOn } from './pay.js';
import { opening } from './sundays.js';
import { nextDay } from '../../core/dates.js';
import { createEmployee } from '../employees/service.js';

// Attendance: punches from the clock-in machines, and each day's attendance per site.
//
//   import (Excel/CSV) ──▶ attendance_punches (as they came; the same file twice adds nothing)
//   punches + employees' clock IDs ──▶ a suggested status per person and day ──▶ the supervisor saves, then confirms
//   confirmed days are locked for payroll; a manager can reopen one.

export const STATUSES = {
  present: { label: 'Present', short: 'P', tone: 'ok', days: 1 },
  half: { label: 'Half day', short: '½', tone: 'info', days: 0.5 },
  absent: { label: 'Absent', short: 'A', tone: 'bad', days: 0 },
  sick: { label: 'Sick', short: 'S', tone: 'warn', days: 0 },
  leave: { label: 'Leave', short: 'L', tone: 'neutral', days: 0 },
  off: { label: 'Off', short: 'O', tone: 'neutral', days: 0 },
  holiday: { label: 'Holiday', short: 'H', tone: 'neutral', days: 0 },
};

const CHUNK = 500;

// ---------- importing punches ----------

/**
 * @param {{ punches: object[], fileName: string }} input  from readPunchFile
 * @returns {Promise<{ id: number, rows: number, added: number, firstDay: string|null, lastDay: string|null }>}
 */
export async function importPunches({ punches, fileName }, actor) {
  return db.transaction(async (trx) => {
    const days = punches.map((p) => p.day).sort();
    const [id] = await trx('attendance_imports').insert({
      file_name: fileName.slice(0, 255), rows: punches.length, first_day: days[0] ?? null, last_day: days.at(-1) ?? null, created_by: actor.user.id,
    });
    // The machines, by name. A new one goes to the site of the same name ("JOMETECH 1" ↔ site "Jometech 1"),
    // else it waits for its site to be set.
    const devices = new Map();
    const siteList = await trx('sites').where({ is_active: true }).select('id', 'name', 'code');
    for (const p of punches.filter((x) => x.device)) {
      if (devices.has(p.device)) continue;
      const site = siteList.find((x) => [x.name, x.code].some((n) => machineKey(n) === machineKey(p.device)));
      await trx('clock_devices').insert({ name: p.device, serial: p.serial, site_id: site?.id ?? null }).onConflict('name').ignore();
      if (site) await trx('clock_devices').where({ name: p.device }).whereNull('site_id').update({ site_id: site.id }); // a site renamed to match since
      devices.set(p.device, (await trx('clock_devices').where({ name: p.device }).first('id')).id);
    }
    for (let i = 0; i < punches.length; i += CHUNK) {
      await trx('attendance_punches').insert(punches.slice(i, i + CHUNK).map((p) => ({
        clock_id: p.clock_id, clock_name: p.name, day: p.day, time: p.time, device_id: devices.get(p.device) ?? null, state: p.state, import_id: id,
      }))).onConflict().ignore();
    }
    const [{ added }] = await trx('attendance_punches').where({ import_id: id }).count({ added: '*' });
    await trx('attendance_imports').where({ id }).update({ added: Number(added), device_ids: [...devices.values()].join(',').slice(0, 255) || null });
    await audit(trx, actor, { entity: 'attendance_import', id, action: 'create', summary: `${fileName}: ${added} new punches of ${punches.length}` });
    return { id, rows: punches.length, added: Number(added), firstDay: days[0] ?? null, lastDay: days.at(-1) ?? null };
  });
}

/** "JOMETECH 1", "Jometech-1" and "jometech1" are the same name. */
export const machineKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * What the days of an import still need before they can be marked, and where they are (sheet row 56):
 * machines with no site, clock IDs nobody is linked to, and per site and day how many people punched.
 * The file's machines over the file's days, not only the punches it added: the same file imported twice adds
 * nothing but still leads on.
 */
export async function importStatus(importId) {
  const imp = await db('attendance_imports').where({ id: importId }).first();
  if (!imp?.first_day) return null;
  const deviceIds = String(imp.device_ids ?? '').split(',').map(Number).filter(Boolean);
  // Older imports didn't keep their machines: those of the punches they added.
  const inFile = (q) => (deviceIds.length ? q.whereIn('p.device_id', deviceIds) : q.where('p.import_id', importId));
  const punches = () => inFile(db('attendance_punches as p').whereBetween('p.day', [imp.first_day, imp.last_day]));
  const machines = await punches().join('clock_devices as d', 'd.id', 'p.device_id').leftJoin('sites as s', 's.id', 'd.site_id')
    .groupBy('d.id').orderBy('d.name')
    .select('d.id', 'd.name', 'd.site_id', db.raw('MAX(s.name) as site_name'), db.raw('COUNT(*) as punches'));
  const unknown = await punches().leftJoin('employee_clock_ids as c', 'c.clock_id', 'p.clock_id')
    .whereNull('c.clock_id').countDistinct({ n: 'p.clock_id' }).first();
  const days = await punches().join('clock_devices as d', 'd.id', 'p.device_id').join('employee_clock_ids as c', 'c.clock_id', 'p.clock_id')
    .whereNotNull('d.site_id')
    .groupBy('d.site_id', 'p.day').orderBy('p.day').select('d.site_id', 'p.day', db.raw('COUNT(DISTINCT c.employee_id) as people'));
  return {
    import: imp,
    machines: machines.map((m) => ({ ...m, punches: Number(m.punches) })),
    unsetMachines: machines.filter((m) => !m.site_id),
    unknown: Number(unknown?.n ?? 0),
    days: days.map((d) => ({ site_id: d.site_id, day: d.day, people: Number(d.people) })),
  };
}

export function recentImports() {
  return db('attendance_imports as i').leftJoin('users as u', 'u.id', 'i.created_by')
    .orderBy('i.id', 'desc').limit(10).select('i.*', 'u.name as by_name');
}

export function devices() {
  return db('clock_devices as d').leftJoin('sites as s', 's.id', 'd.site_id').orderBy('d.name')
    .select('d.id', 'd.name', 'd.serial', 'd.site_id', 's.name as site_name',
      db('attendance_punches as p').whereRaw('p.device_id = d.id').max('p.day').as('last_day'));
}

/** Supervisors set a new machine's site; once set, only a manager or admin (canChange) can move it. */
export async function setDeviceSite(deviceId, siteId, actor, { canChange = true } = {}) {
  await db.transaction(async (trx) => {
    const d = await trx('clock_devices').where({ id: deviceId }).forUpdate().first();
    if (!d) throw httpError(404, 'That machine doesn’t exist.');
    if (d.site_id && !canChange) throw httpError(403, 'This machine’s site is already set. A manager can change it.');
    if (siteId && !(await trx('sites').where({ id: siteId }).first('id'))) throw httpError(422, 'Choose a site.');
    await trx('clock_devices').where({ id: deviceId }).update({ site_id: siteId });
    const site = siteId ? await trx('sites').where({ id: siteId }).first('name') : null;
    await audit(trx, actor, { entity: 'clock_device', id: deviceId, action: 'update', summary: `${d.name} is at ${site?.name ?? 'no site'}` });
  });
}

// ---------- clock IDs nobody is linked to ----------

const nameKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

/** Clock IDs in the punches that no employee has, with the name the machine gives and where they punched. */
export async function unknownClockIds() {
  const rows = await db('attendance_punches as p')
    .leftJoin('employee_clock_ids as c', 'c.clock_id', 'p.clock_id')
    .leftJoin('clock_devices as d', 'd.id', 'p.device_id')
    .whereNull('c.clock_id')
    .groupBy('p.clock_id')
    .orderByRaw('MAX(p.clock_name)')
    .select('p.clock_id', db.raw('MAX(p.clock_name) as clock_name'), db.raw('COUNT(*) as punches'),
      db.raw('MIN(p.day) as first_day'), db.raw('MAX(p.day) as last_day'), db.raw('MAX(d.site_id) as site_id'));
  // Someone already on the staff list with that name is suggested; so is another unknown ID with the same name.
  const staff = await db('employees').where({ is_active: true }).select('id', 'name', 'number');
  const byName = new Map(staff.map((e) => [nameKey(e.name), e]));
  return rows.map((r) => ({ ...r, punches: Number(r.punches), match: byName.get(nameKey(r.clock_name)) ?? null,
    sameNameAs: rows.filter((o) => o !== r && nameKey(o.clock_name) && nameKey(o.clock_name) === nameKey(r.clock_name)).map((o) => o.clock_id) }));
}

/**
 * Links clock IDs to employees. Each choice: an employee id, or "new" (an employee is made from the machine's name;
 * several new IDs with the same name become one person with all of them).
 * A new person can come with an hourly rate (withRate: the actor sets pay).
 * @param {{ clock_id: string, choice: string, name: string|null, site_id: number, hourly_rate?: number|null }[]} choices
 * @returns {Promise<{ linked: number, created: number, noRate: number }>}
 */
export async function linkClockIds(choices, actor, { withRate = false } = {}) {
  return db.transaction(async (trx) => {
    let linked = 0;
    let created = 0;
    let noRate = 0;
    const fresh = new Map(); // name → ids for new employees
    for (const c of choices) {
      if (await trx('employee_clock_ids').where({ clock_id: c.clock_id }).first('clock_id')) continue; // linked meanwhile
      if (c.choice === 'new') {
        const key = nameKey(c.name) || `id:${c.clock_id}`;
        const entry = fresh.get(key) ?? { name: c.name || `Clock ID ${c.clock_id}`, site_id: c.site_id, ids: [], hourly_rate: null };
        entry.ids.push(c.clock_id);
        entry.hourly_rate ??= c.hourly_rate ?? null;
        fresh.set(key, entry);
      } else {
        const employee = await trx('employees').where({ id: Number(c.choice) }).first('id', 'name');
        if (!employee) continue;
        await trx('employee_clock_ids').insert({ clock_id: c.clock_id, employee_id: employee.id });
        await audit(trx, actor, { entity: 'employee', id: employee.id, action: 'update', summary: `Clock ID ${c.clock_id} linked` });
        linked++;
      }
    }
    for (const e of fresh.values()) {
      const rate = withRate ? e.hourly_rate : null;
      await createEmployee({ name: e.name.trim().replace(/\s+/g, ' ').replace(/\b([A-Z])([A-Z]+)\b/g, (_, a, b) => a + b.toLowerCase()), site_id: e.site_id, category: 'casual', clock_ids: e.ids, hourly_rate: rate }, actor, { withRate }, trx);
      created++;
      if (rate === null) noRate++;
      linked += e.ids.length;
    }
    return { linked, created, noRate };
  });
}

// ---------- a site's day ----------

/**
 * Staff criss-cross the sites, so a person's day belongs to the site of their first punch that day (on a machine
 * whose site is set): that site marks and confirms it. Pay still goes through their home site (payroll/service.js).
 * @returns {Promise<Map<string, number>>} `${employee_id}|${day}` → site id
 */
export async function firstPunchSites(q, employeeIds, days) {
  const rows = await q('attendance_punches as p').join('employee_clock_ids as c', 'c.clock_id', 'p.clock_id').join('clock_devices as d', 'd.id', 'p.device_id')
    .whereIn('c.employee_id', employeeIds).whereIn('p.day', days).whereNotNull('d.site_id')
    .orderBy('p.day').orderBy('p.time').select('c.employee_id', 'p.day', 'd.site_id');
  const first = new Map();
  for (const r of rows) {
    const key = `${r.employee_id}|${r.day}`;
    if (!first.has(key)) first.set(key, r.site_id);
  }
  return first;
}

/**
 * Everyone who counts at a site on a day: its staff, anyone who punched on its machine, anyone saved there.
 * Each row has the saved status (if any), the suggestion from the punches, and the punches. A person whose day
 * belongs to another site is `elsewhere`: shown, but only that site can mark them.
 */
export async function dayGrid(siteId, day) {
  const confirmation = await db('attendance_confirmations as c').leftJoin('users as u', 'u.id', 'c.confirmed_by')
    .where({ 'c.site_id': siteId, 'c.day': day }).first('c.confirmed_at', 'u.name as confirmed_by_name');
  const savedHere = db('attendance_days').where({ site_id: siteId, day }).select('employee_id');
  const punchedHere = db('attendance_punches as p').join('clock_devices as d', 'd.id', 'p.device_id').join('employee_clock_ids as c', 'c.clock_id', 'p.clock_id')
    .where({ 'p.day': day, 'd.site_id': siteId }).distinct('c.employee_id');
  const people = await db('employees as e')
    .where((w) => w.where((x) => x.where('e.site_id', siteId).where('e.is_active', true))
      .orWhereIn('e.id', punchedHere)
      .orWhereIn('e.id', savedHere))
    .orderBy('e.name')
    .select('e.id', 'e.name', 'e.number', 'e.trade', 'e.site_id', 'e.is_active', 'e.no_clock', db.raw('COALESCE(e.joined_on, DATE(e.created_at)) as counts_from'));
  const ids = people.map((p) => p.id);
  const saved = await db('attendance_days').where({ day }).whereIn('employee_id', ids).select();
  const punches = await db('attendance_punches as p').join('employee_clock_ids as c', 'c.clock_id', 'p.clock_id')
    .where('p.day', day).whereIn('c.employee_id', ids).select('c.employee_id', 'p.time', 'p.state');
  const first = await firstPunchSites(db, ids, [day]);
  const siteNames = new Map((await db('sites').select('id', 'name')).map((s) => [s.id, s.name]));
  // Did the machines' data cover this day? Then no punch means absent; otherwise nothing is suggested.
  const covered = Boolean(await db('attendance_punches as p').join('clock_devices as d', 'd.id', 'p.device_id').where({ 'p.day': day, 'd.site_id': siteId }).first('p.id'));
  const rules = config.attendance;
  const payRule = await payRules();
  // A Sunday counts only once opened for work: until then, punches on it are flagged and nothing is suggested.
  const sunday = isSunday(day) ? { open: null } : null;
  if (sunday) sunday.open = (await opening(siteId, day)) ?? null;
  const closedSunday = Boolean(sunday && !sunday.open);
  // The company closed that day (Settings → Closed days): nothing is marked or paid; payroll doesn't wait for it.
  const closed = (await db('closed_days').where({ day }).where((w) => w.whereNull('site_id').orWhere('site_id', siteId)).first('reason')) ?? null;
  const rows = people.map((e) => {
    const summary = summarize(punches.filter((p) => p.employee_id === e.id), rules);
    const record = saved.find((s) => s.employee_id === e.id) ?? null;
    // Pay from the punches under today's rules; once saved, what was saved. Someone who doesn't clock in (office
    // staff): a full day, no penalty, no overtime, whatever the machine shows.
    const noClock = Boolean(e.no_clock) && (!e.counts_from || e.counts_from <= day); // from when they joined (or were added)
    const pay = noClock ? { ...payForDay(day, null, null, payRule), paid_hours: payForDayFull(day, payRule) } : payForDay(day, summary?.first_in, summary?.last_out, payRule);
    // Saved before pay by the hour (no paid hours): what payroll counts for it, a full or half day.
    // Only on a confirmed day: confirming now needs the hours, so a confirmed day without them is from before. A day
    // saved without hours (no clock-out) still needs them typed: never shown as a full day.
    const before = confirmation && record && record.paid_hours === null && WORKED.has(record.status) ? STATUSES[record.status].days * pay.full_hours : null;
    const paidHours = record ? (record.paid_hours === null ? before : Number(record.paid_hours)) : pay.paid_hours;
    const latePenalty = record ? Number(record.late_penalty) : pay.late_penalty;
    // Once saved it stays where it was saved; before that, the first punch decides, else their home site.
    const owner = record?.site_id ?? (noClock ? e.site_id : first.get(`${e.id}|${day}`)) ?? e.site_id;
    // Nobody owes a Sunday; someone who doesn't clock in is Present every working day unless the supervisor says not.
    const suggestion = closedSunday || closed ? null : sunday ? (noClock ? 'off' : summary ? summary.status : 'off') : noClock ? 'present' : summary ? summary.status : covered ? 'absent' : null;
    if (closedSunday && summary) summary.flag = 'sunday_closed';
    return {
      ...e, summary, record, suggestion, status: record?.status ?? suggestion ?? '', note: record?.note ?? '',
      pay, paid_hours: paidHours, late_penalty: latePenalty,
      // Overtime the punches qualify for (or what was saved), and whether the supervisor approved it.
      overtime_offered: summary ? pay.overtime : Number(record?.overtime_offered ?? 0), overtime_hours: Number(record?.overtime_hours ?? 0),
      visiting: e.site_id !== siteId, elsewhere: owner !== siteId, owner_name: siteNames.get(owner), no_clock: noClock,
    };
  });
  const fullDay = payForDayFull(day, payRule);
  // Payroll prepared from this day (not approved yet): reopening it needs a reason.
  const prepared = confirmation ? await payrollsOfDay(db, siteId, day, ['draft', 'checked']).pluck('p.number') : [];
  return { rows, confirmation: confirmation ?? null, covered, closed, prepared, fullHours: fullDay, shortDay: !sunday && fullDay < fullHoursOn('2026-12-14', payRule), sunday };
}

async function lockedCheck(trx, siteId, day) {
  if (await trx('attendance_confirmations').where({ site_id: siteId, day }).first('day')) {
    throw httpError(409, 'This day has been confirmed. A manager can reopen it.');
  }
}

/** Statuses that are paid by the hour (the rest are not paid). */
export const WORKED = new Set(['present', 'half']);
const payForDayFull = (day, rules) => payForDay(day, null, null, rules).full_hours;

/**
 * Saves the day as the supervisor set it. Rows with no status are left unsaved.
 * Paid hours: as the supervisor typed them, else from the punches; the late penalty always from the punches.
 * Overtime: what the punches qualify for is kept; it is paid only when `overtime` is ticked (approved).
 * A row whose typed hours can't be right (more than the day's full hours) is left unsaved and returned in
 * `problems` with what was typed; the other rows are still saved. Confirming waits until nothing is wrong:
 * `confirmError` says why it didn't (the saves stay).
 * @param {{ employee_id: number, status: string, note: string|null, paid_hours?: string, overtime?: boolean }[]} rows
 * @returns {Promise<{ saved: number, problems: { employee_id: number, value: string, message: string }[], confirmError: string|null }>}
 */
export async function saveDay(siteId, day, rows, actor, { confirm = false } = {}) {
  return db.transaction(async (trx) => {
    await lockedCheck(trx, siteId, day);
    const grid = await dayGrid(siteId, day);
    if (grid.sunday && !grid.sunday.open) throw httpError(409, 'This Sunday isn’t open for work. Open it first, with the reason.');
    if (grid.closed) throw httpError(409, `The company is closed this day (${grid.closed.reason}): nothing is marked or paid. If work did happen, an admin removes it from Settings → Closed days first.`);
    const allowed = new Map(grid.rows.map((r) => [r.id, r]));
    let saved = 0;
    const problems = [];
    const dayName = isSunday(day) ? 'Sunday' : grid.shortDay ? 'Saturday' : null;
    for (const r of rows) {
      const g = allowed.get(r.employee_id);
      if (!g || g.elsewhere || !STATUSES[r.status]) continue; // another site's day is never moved here
      const worked = WORKED.has(r.status);
      const typed = String(r.paid_hours ?? '').trim();
      let paid = null;
      if (worked && typed !== '') {
        paid = Number(typed);
        if (!(paid >= 0 && paid <= grid.fullHours)) {
          problems.push({ employee_id: r.employee_id, value: typed, message: `Paid hours for ${g.name}: from 0 to ${grid.fullHours}${dayName ? ` (a full ${dayName} is ${grid.fullHours} h and pays a full day)` : ''}.` });
          continue; // left as it was; the others are saved
        }
        paid = Math.round(paid * 100) / 100;
      } else if (worked) paid = g.no_clock && r.status === 'half' ? Math.round((grid.fullHours / 2) * 100) / 100 : g.pay.paid_hours;
      const offered = worked ? g.overtime_offered : 0;
      const approved = offered > 0 && Boolean(r.overtime);
      const values = {
        status: r.status, note: r.note, site_id: siteId, paid_hours: worked ? paid : null, late_penalty: worked ? g.pay.late_penalty : 0,
        overtime_offered: offered, overtime_hours: approved ? offered : 0, overtime_approved_by: approved ? (g.record?.overtime_approved_by ?? actor.user.id) : null, // who first approved it
        first_in: g.summary?.first_in ?? null, last_out: g.summary?.last_out ?? null, hours: g.summary?.hours ?? null, updated_by: actor.user.id,
      };
      await trx('attendance_days').insert({ employee_id: r.employee_id, day, ...values }).onConflict(['employee_id', 'day']).merge(values);
      saved++;
    }
    let confirmError = null;
    if (confirm && problems.length) confirmError = 'Not confirmed: correct the highlighted hours first.';
    else if (confirm) {
      const marked = new Set(await trx('attendance_days').where({ site_id: siteId, day }).pluck('employee_id'));
      const missing = grid.rows.filter((r) => !r.elsewhere && !marked.has(r.id));
      const noHours = await trx('attendance_days as a').join('employees as e', 'e.id', 'a.employee_id')
        .where({ 'a.site_id': siteId, 'a.day': day }).whereIn('a.status', [...WORKED]).whereNull('a.paid_hours').pluck('e.name');
      if (missing.length) confirmError = `Mark everyone before confirming: ${missing.slice(0, 5).map((m) => m.name).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}.`;
      else if (noHours.length) confirmError = `Enter the paid hours before confirming (no clock-out): ${noHours.slice(0, 5).join(', ')}${noHours.length > 5 ? ` and ${noHours.length - 5} more` : ''}.`;
      else await trx('attendance_confirmations').insert({ site_id: siteId, day, confirmed_by: actor.user.id });
    }
    const confirmed = confirm && !confirmError;
    await audit(trx, actor, { entity: 'attendance', id: siteId, action: confirmed ? 'attendance_confirmed' : 'attendance_saved', summary: `${day}: ${saved} people${confirmed ? ', confirmed' : ''}` });
    return { saved, problems, confirmError };
  });
}

/**
 * Payrolls worked out from this site's day: the company payroll of that week (a Sunday: the following week's),
 * this site's own, and any other site's that pays someone who worked here that day.
 */
export function payrollsOfDay(trx, siteId, day, statuses) {
  return trx('payrolls as p')
    .where((w) => (isSunday(day) ? w.where('p.week_start', nextDay(day)) : w.where('p.week_start', '<=', day).where('p.pay_day', '>=', day)))
    .whereIn('p.status', statuses)
    .where((w) => w.whereNull('p.site_id').orWhere('p.site_id', siteId).orWhereExists(trx('payslips as s').join('attendance_days as a', 'a.employee_id', 's.employee_id')
      .whereRaw('s.payroll_id = p.id').where({ 'a.site_id': siteId, 'a.day': day })));
}

/**
 * Reopens a confirmed day. Approved payroll can't change, so neither can the days it was worked out from.
 * A day on a payroll still being prepared (draft or checked) is locked too: reopening it needs a reason, and that
 * payroll goes back to draft and can't be checked or approved until it is worked out again.
 */
export async function reopenDay(siteId, day, actor, { reason = '' } = {}) {
  await db.transaction(async (trx) => {
    const paidFrom = await payrollsOfDay(trx, siteId, day, ['approved', 'paid', 'closed']).first('p.number');
    if (paidFrom) throw httpError(409, `This day is on approved payroll ${paidFrom.number}, so it can’t be reopened. Correct it with an adjustment on next week’s payroll.`);
    const prepared = await payrollsOfDay(trx, siteId, day, ['draft', 'checked']).select('p.id', 'p.number');
    const why = String(reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 150);
    if (prepared.length && why.length < 3) throw httpError(422, `This day is on payroll ${prepared.map((p) => p.number).join(', ')}, which has been prepared. Give the reason for reopening it.`);
    const n = await trx('attendance_confirmations').where({ site_id: siteId, day }).delete();
    if (!n) return;
    const site = await trx('sites').where({ id: siteId }).first('name');
    for (const p of prepared) {
      const note = `${site?.name ?? 'A site'} ${day} reopened by ${actor.user.name}: ${why}`.slice(0, 255);
      await trx('payrolls').where({ id: p.id }).update({ status: 'draft', checked_at: null, checked_by: null, recalc_needed: note });
      await audit(trx, actor, { entity: 'payroll', id: p.id, action: 'payroll_reopened', summary: note });
    }
    await audit(trx, actor, { entity: 'attendance', id: siteId, action: 'attendance_reopened', summary: `${day} reopened${why ? `: ${why}` : ''}` });
  });
}

/** The statuses of the last saved day before this one, for "Copy the last day". */
export async function lastDayBefore(siteId, day) {
  const prev = await db('attendance_days').where({ site_id: siteId }).where('day', '<', day).max({ day: 'day' }).first();
  if (!prev?.day) return null;
  return { day: prev.day, rows: await db('attendance_days').where({ site_id: siteId, day: prev.day }).select('employee_id', 'status') };
}

/** An employee's attendance for the last few weeks, for their page. */
export function recentFor(employeeId, days = 42) {
  return db('attendance_days as a').join('sites as s', 's.id', 'a.site_id')
    .where('a.employee_id', employeeId).where('a.day', '>=', db.raw('DATE_SUB(CURDATE(), INTERVAL ? DAY)', [days]))
    .orderBy('a.day', 'desc').select('a.day', 'a.site_id', 'a.status', 'a.first_in', 'a.last_out', 'a.hours', 'a.paid_hours', 'a.late_penalty', 'a.overtime_hours', 'a.note', 's.name as site_name');
}
