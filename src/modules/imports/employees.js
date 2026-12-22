import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { normalizePhone, formatPhone } from '../../core/phone.js';
import { tidyIdNo } from '../../core/validate.js';
import { isDay } from '../../core/dates.js';
import { CATEGORIES, TRADES, createEmployee, parseClockIds } from '../employees/service.js';
import { template as makeTemplate } from './sheet.js';

// Import: employees, with their clock IDs and hourly rates. Same rules as the form: one ID number per
// person, a clock ID belongs to one person. Someone already on file (same ID number, or same phone)
// (or the same name) is skipped, so the file can be imported again after adding people to it. Admins import,
// so the pay is set too: an hourly rate, or a daily wage (÷ 10, a weekday's full hours). The site can be
// named by its clock-in machine (e.g. JOMETECH 1), so a staff list made from the punches matches.
// Someone already in the app (found by clock ID first, as the punch import added them, then ID number, phone or
// name) whose row gives a different rate, or Doesn't clock in, is updated instead (shown as Update in the
// preview, applied only by Import): a staff list with the pay fills in the rates of people added from the punches.

export const KIND = 'employees';
export const TITLE = 'Employees';

const FIELDS = { name: 'Name', site: 'Site', category: 'Category', trade: 'Trade', phone: 'Phone', id_no: 'ID number', clock_ids: 'Clock IDs',
  hourly_rate: 'Hourly rate', daily_wage: 'Daily wage', no_clock: 'Doesn’t clock in', joined_on: 'Joined on', mpesa_phone: 'M-Pesa phone', emergency_name: 'Emergency contact', emergency_phone: 'Emergency phone', notes: 'Notes' };
export const SHEETS = [{ name: 'Employees', fields: FIELDS }];

export function template() {
  return makeTemplate([
    { name: 'Employees', columns: [['Name', 26, true], ['Site', 12, true], ['Category', 12], ['Trade', 16], ['Phone', 15, false, true], ['ID number', 14, false, true], ['Clock IDs', 12, false, true],
      ['Hourly rate', 11], ['Daily wage', 11], ['Doesn’t clock in', 14], ['Joined on', 12, false, true], ['M-Pesa phone', 15, false, true], ['Emergency contact', 22], ['Emergency phone', 16, false, true], ['Notes', 30]],
      example: ['John Otieno', 'HQ', 'Casual', 'Welder', '0712 345 678', '29967996', '61', '', '1200', 'No', '2025-03-01', '', 'Mary Otieno', '0722 000 111', ''] },
  ], [
    ['Employees', 'One row per person. Name and site are needed. Someone already in the app (same clock ID, ID number, phone, or the same name) isn’t added again: their hourly rate (or daily wage) and Doesn’t clock in are updated from the file if they differ, so the file can be imported again.'],
    ['Site', 'The site name or code where they normally work, e.g. HQ, or the name of the clock-in machine they use, e.g. JOMETECH 1 (once its site is set under Attendance → Import punches).'],
    ['Category', `${Object.values(CATEGORIES).join(' or ')}. Empty = Casual.`],
    ['Trade', `e.g. ${TRADES.slice(0, 6).join(', ')} …`],
    ['Clock IDs', 'Their number(s) on the clock-in machine, e.g. 61, or 61, 67 if they have two. Each belongs to one person.'],
    ['Hourly rate', 'KES per hour, used by payroll (a full day is 10 hours). Only managers and admins see it in the app.'],
    ['Daily wage', 'Or their pay for a full day, e.g. 1200: the hourly rate is worked out as daily wage ÷ 10. Leave Hourly rate empty when you fill this.'],
    ['Doesn’t clock in', 'Yes for office staff who don’t use the clock-in machine: each working day they come already marked Present, a full day. Empty = No.'],
    ['Joined on', 'A date, e.g. 2025-03-01 or 01/03/2025.'],
  ]);
}

/** 2025-03-01, 01/03/2025 or 1-3-2025 (day first, as in Kenya) → '2025-03-01'; '' → null. */
function dayOf(text) {
  const t = String(text ?? '').trim();
  if (!t) return { value: null };
  if (isDay(t)) return { value: t };
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  const day = m && `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return day && isDay(day) ? { value: day } : { error: `Check the date “${t}”` };
}

export async function check(sheets) {
  const sites = await db('sites').where({ is_active: true }).select('id', 'name', 'code');
  const machineKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const machines = await db('clock_devices').whereNotNull('site_id').select('name', 'site_id');
  const people = await db('employees').select('id', 'name', 'number', 'hourly_rate', 'no_clock');
  const named = new Map(people.map((e) => [e.name.replace(/\s+/g, ' ').trim().toLowerCase(), e]));
  const byId = new Map(people.map((e) => [e.id, e]));
  const clockOwner = new Map((await db('employee_clock_ids').select('clock_id', 'employee_id')).map((c) => [String(c.clock_id), byId.get(c.employee_id)]));
  const PEOPLE = 'id, name, number, hourly_rate, no_clock';
  const rows = [];
  const seen = { id: new Map(), phone: new Map(), clock: new Map() };
  for (const r of sheets.Employees ?? []) {
    const problems = [];
    const name = r.name.replace(/\s+/g, ' ').trim();
    if (name.length < 2) problems.push('Name is missing');
    const machine = machines.find((m) => machineKey(m.name) === machineKey(r.site));
    const site = sites.find((s) => s.name.toLowerCase() === r.site.trim().toLowerCase() || s.code.toLowerCase() === r.site.trim().toLowerCase())
      ?? (machine && sites.find((s) => s.id === machine.site_id));
    if (!site) problems.push(r.site ? `No site or clock-in machine “${r.site}” (a machine needs its site set first, under Attendance → Import punches)` : 'Site is missing');
    const c = r.category.trim().toLowerCase();
    const category = !c ? 'casual' : Object.keys(CATEGORIES).find((k) => k === c || CATEGORIES[k].toLowerCase() === c);
    if (!category) problems.push(`Category “${r.category}”: use Casual or Permanent`);
    const phoneOf = (field, label) => {
      if (!r[field]) return null;
      const p = normalizePhone(r[field]);
      if (!p) problems.push(`${label} “${r[field]}” isn’t a phone number`);
      return p;
    };
    const phone = phoneOf('phone', 'Phone');
    const mpesa = phoneOf('mpesa_phone', 'M-Pesa phone');
    const emergencyPhone = phoneOf('emergency_phone', 'Emergency phone');
    const idNo = r.id_no ? tidyIdNo(r.id_no) : null;
    if (idNo && !/^[A-Z0-9]{5,20}$/.test(idNo)) problems.push(`Check the ID number “${r.id_no}”`);
    const clockIds = parseClockIds(r.clock_ids);
    const daily = r.daily_wage ? Number(String(r.daily_wage).replace(/[,\s]/g, '')) : null;
    if (r.daily_wage && !(daily >= 0 && daily <= 999_990)) problems.push(`Check the daily wage “${r.daily_wage}”`);
    const rate = r.hourly_rate ? Number(String(r.hourly_rate).replace(/[,\s]/g, '')) : daily !== null ? Math.round(daily * 10) / 100 : null; // daily ÷ 10
    if (r.hourly_rate && !(rate >= 0 && rate <= 99_999)) problems.push(`Check the hourly rate “${r.hourly_rate}”`);
    const nc = String(r.no_clock ?? '').trim().toLowerCase();
    const noClock = ['yes', 'y', 'true', '1', 'x', '✓'].includes(nc);
    if (nc && !noClock && !['no', 'n', 'false', '0'].includes(nc)) problems.push(`Doesn’t clock in “${r.no_clock}”: use Yes or No`);
    const joined = dayOf(r.joined_on);
    if (joined.error) problems.push(joined.error);
    const data = { name: name.slice(0, 100), site_id: site?.id ?? null, category: category ?? 'casual', trade: r.trade.trim().slice(0, 40) || null, phone, id_no: idNo,
      clock_ids: clockIds, hourly_rate: rate, no_clock: noClock, joined_on: joined.value ?? null, mpesa_phone: mpesa, emergency_name: r.emergency_name.trim().slice(0, 100) || null,
      emergency_phone: emergencyPhone, notes: r.notes ? r.notes.slice(0, 2000) : null };

    let status = 'add';
    let message = '';
    if (problems.length) { status = 'error'; message = problems.join('; '); }
    else {
      const twice = (idNo && seen.id.get(idNo)) || (phone && seen.phone.get(phone));
      const clockTwice = clockIds.find((id) => seen.clock.has(id));
      if (twice) { status = 'error'; message = `Same person as row ${twice} of this sheet`; }
      else if (clockTwice) { status = 'error'; message = `Clock ID ${clockTwice} is also on row ${seen.clock.get(clockTwice)}`; }
      else {
        const owners = [...new Set(clockIds.map((id) => clockOwner.get(id)).filter(Boolean))];
        const existing = (owners.length === 1 ? owners[0] : null)
          || (idNo && await db('employees').where({ id_no: idNo }).first(PEOPLE.split(', ')))
          || (phone && await db('employees').where({ phone }).first(PEOPLE.split(', ')))
          || named.get(name.toLowerCase());
        if (existing) {
          // Already here: the pay from the file, where it differs; nothing else is changed.
          const update = {};
          const was = existing.hourly_rate === null ? null : Number(existing.hourly_rate);
          if (rate !== null && rate !== was) update.hourly_rate = rate;
          if (noClock && !existing.no_clock) update.no_clock = true;
          const said = [update.hourly_rate !== undefined && `rate ${was === null ? 'none' : was.toFixed(2)} → ${rate.toFixed(2)} an hour`, update.no_clock && 'doesn’t clock in'].filter(Boolean);
          if (said.length) { status = 'update'; message = `${existing.name} (${existing.number}): ${said.join('; ')}`; data.update = { id: existing.id, ...update }; }
          else { status = 'skip'; message = `Already in the app: ${existing.name} (${existing.number})`; }
        } else if (clockIds.length) {
          const taken = await db('employee_clock_ids as c').join('employees as e', 'e.id', 'c.employee_id').whereIn('c.clock_id', clockIds).first('c.clock_id', 'e.name');
          if (taken) { status = 'error'; message = `Clock ID ${taken.clock_id} is already ${taken.name}’s`; }
        }
      }
    }
    if (idNo && !seen.id.has(idNo)) seen.id.set(idNo, r.row);
    if (phone && !seen.phone.has(phone)) seen.phone.set(phone, r.row);
    for (const id of clockIds) if (!seen.clock.has(id)) seen.clock.set(id, r.row);
    rows.push({ row: r.row, status, message, data,
      show: [name, site?.name ?? r.site, [CATEGORIES[data.category], data.trade].filter(Boolean).join(' · '), phone ? formatPhone(phone) : '', clockIds.length ? `clock ${clockIds.join(', ')}` : noClock ? 'doesn’t clock in' : ''] });
  }
  return { Employees: rows };
}

export async function run(sheets, actor) {
  const failed = [];
  let added = 0;
  let updated = 0;
  for (const e of sheets.Employees) {
    if (e.status === 'update') {
      try {
        const { id, ...changes } = e.data.update;
        await db.transaction(async (trx) => {
          const before = await trx('employees').where({ id }).forUpdate().first('name', 'number', 'hourly_rate', 'no_clock');
          if (!before) throw new Error('no longer in the app');
          await trx('employees').where({ id }).update(changes);
          await audit(trx, actor, { entity: 'employee', id, action: 'update', summary: `From the staff import: ${e.message}`,
            before: { hourly_rate: before.hourly_rate, no_clock: Boolean(before.no_clock) }, after: { hourly_rate: changes.hourly_rate ?? before.hourly_rate, no_clock: changes.no_clock ?? Boolean(before.no_clock) } });
        });
        updated++;
      } catch (err) {
        failed.push(`Employees row ${e.row}: ${err.message}`);
      }
      continue;
    }
    if (e.status !== 'add') continue;
    try {
      await createEmployee(e.data, actor, { withRate: true });
      added++;
    } catch (err) {
      failed.push(`Employees row ${e.row}: ${err.message}`);
    }
  }
  return { summary: `${added} employee${added === 1 ? '' : 's'} added${updated ? `, ${updated} updated` : ''}`, failed };
}
