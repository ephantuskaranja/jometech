// One-off repair of a week's attendance from the paid sheet, for a payroll that went wrong because some
// people weren't on the clock-in machines (user, 2026-12-22). Run on the server; previews unless --apply.
//
//   node --env-file=.env scripts/fill-week.mjs --week 2026-12-14 --sheet /tmp/salary.xlsx \
//     [--link "7=Full Name"]… [--add "Full Name|Site or machine|clock IDs|daily wage"]… \
//     [--open-sunday "why it was worked"] [--by 07xxxxxxxx] [--apply]
//
// The sheet is the paid sheet's "daily" tab: a NAME column, an AMOUNT PAID (daily wage) column, then one column per
// date (headings are dates), the amount paid that day. Nothing from it is kept in the code or the repository.
//
// What it does, all in one transaction (a preview rolls it back), each change in the history:
//   --add    adds someone who isn't in the app (or, already there, links the clock IDs and sets the rate).
//   --link   links a clock ID to someone; if another (made from the punches) holds it, it moves, with their days.
//   Then, for each person on the sheet and each day of the week the sheet paid them:
//     no punches that day  → marked Present for the share of the day the sheet paid (1,500 of a 1,500 wage: a full
//                            day), unless the app already pays them that day. A day marked Absent is corrected.
//     punches, nothing saved or saved as not worked (their clock ID wasn't linked) → filled from the punches, as the
//                            Attendance page would.
//     punches and saved    → left as it is (one-punch days are for To check).
//   The Sunday before the week counts only once opened: --open-sunday opens it where they worked (then confirm it on
//   Attendance). The week's payroll goes back to draft with "Work it out again", like a reopened day.
import ExcelJS from 'exceljs';
import { db } from '../src/core/db.js';
import { config } from '../src/config.js';
import { audit } from '../src/core/audit.js';
import { normalizePhone } from '../src/core/phone.js';
import { summarize } from '../src/modules/attendance/day.js';
import { payForDay, payRules, fullHours, overtimeFor, isSunday } from '../src/modules/attendance/pay.js';
import { createEmployee, parseClockIds } from '../src/modules/employees/service.js';

// ---------- arguments ----------
const args = { link: [], add: [] };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  const value = () => process.argv[++i];
  if (a === '--week') args.week = value();
  else if (a === '--sheet') args.sheet = value();
  else if (a === '--link') args.link.push(value());
  else if (a === '--add') args.add.push(value());
  else if (a === '--open-sunday') args.openSunday = value();
  else if (a === '--by') args.by = value();
  else if (a === '--apply') args.apply = true;
  else { console.error(`Unknown: ${a}`); process.exit(2); }
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(args.week ?? '') || new Date(`${args.week}T12:00:00Z`).getUTCDay() !== 1 || !args.sheet) {
  console.error('Give --week (its Monday, e.g. 2026-12-14) and --sheet (the paid sheet .xlsx).');
  process.exit(2);
}
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const SUNDAY = addDays(args.week, -1);
const WEEK = [SUNDAY, ...[0, 1, 2, 3, 4, 5].map((n) => addDays(args.week, n))];

// ---------- names ----------
const tidy = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
const lev = (a, b) => { const d = [...Array(b.length + 1).keys()]; for (let i = 1; i <= a.length; i++) { let prev = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; } } return d[b.length]; };
const sameWord = (x, y) => x === y || (x.length > 4 && y.length > 4 && lev(x, y) <= 2);
/** The one employee this name is: the same name, else every word of the shorter name found in the other (spelling slips allowed). */
function find(name, people) {
  const n = tidy(name);
  const exact = people.filter((p) => tidy(p.name) === n);
  if (exact.length === 1) return { person: exact[0] };
  const words = n.split(' ');
  const close = people.filter((p) => { const w = tidy(p.name).split(' '); const [short, long] = words.length <= w.length ? [words, w] : [w, words]; return short.length >= 2 && short.every((x) => long.some((y) => sameWord(x, y))); });
  if (close.length === 1) return { person: close[0] };
  return { problem: close.length ? `more than one could be “${name}”: ${close.map((p) => `${p.name} (${p.number})`).join(', ')}` : `nobody in the app is “${name}”` };
}

// ---------- the sheet ----------
const cell = (c) => (c && typeof c === 'object' && !(c instanceof Date) ? (c.result ?? c.text ?? c.richText?.map((r) => r.text).join('')) : c);
async function readSheet(file) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(file);
  const ws = book.getWorksheet('daily') ?? book.worksheets.find((w) => /daily/i.test(w.name));
  if (!ws) throw new Error('No “daily” sheet in the file.');
  let head = null;
  const rows = [];
  ws.eachRow((row) => {
    const v = row.values.slice(1).map(cell);
    if (!head) {
      const name = v.findIndex((x) => /^NAMES?$/i.test(String(x ?? '').trim()));
      if (name < 0) return;
      const rate = v.findIndex((x) => /AMOUNT/i.test(String(x ?? '')));
      const dates = new Map();
      v.forEach((x, i) => { const d = x instanceof Date ? x.toISOString().slice(0, 10) : String(x ?? '').match(/^\d{4}-\d{2}-\d{2}/)?.[0]; if (d) dates.set(i, d); });
      head = { name, rate, dates };
      return;
    }
    const name = String(v[head.name] ?? '').trim();
    if (!name || /^TOTAL/i.test(name)) return;
    const days = {};
    for (const [i, d] of head.dates) if (v[i] !== null && v[i] !== undefined && v[i] !== '') days[d] = Number(v[i]) || 0;
    rows.push({ name, rate: Number(v[head.rate]) || null, days });
  });
  if (!head) throw new Error('No heading row with NAME and the dates found on the daily sheet.');
  return rows;
}

// ---------- run ----------
const sheet = await readSheet(args.sheet);
const phone = normalizePhone(args.by ?? process.env.SYSADMIN_PHONE ?? '');
const user = phone ? await db('users').where({ phone }).first('id', 'name') : null;
if (!user) { console.error('Who is doing this? Give --by with your phone number (your user account).'); process.exit(2); }
const actor = { user: { id: user.id }, ip: null };
const rules = await payRules();
const said = [];
const say = (s) => { said.push(s); console.log(s); };
const money = (n) => Number(n).toLocaleString('en-KE', { maximumFractionDigits: 2 });

class Preview extends Error {}
try {
  await db.transaction(async (trx) => {
    const sites = await trx('sites').where({ is_active: true }).select('id', 'name', 'code');
    const machines = await trx('clock_devices').whereNotNull('site_id').select('name', 'site_id');
    const key = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const siteOf = (s) => sites.find((x) => key(x.name) === key(s) || key(x.code) === key(s)) ?? sites.find((x) => x.id === machines.find((m) => key(m.name) === key(s))?.site_id);
    const people = () => trx('employees').where({ is_active: true }).select('id', 'name', 'number', 'site_id', 'hourly_rate');
    const touched = new Set(); // linked or added here: their punches now count

    // --add: Name|Site|clock IDs|daily wage
    for (const spec of args.add) {
      const [name, siteName, clocks, daily] = spec.split('|').map((s) => s?.trim());
      const site = siteOf(siteName);
      if (!name || !site) { say(`✗ --add “${spec}”: give Name|Site or machine|clock IDs|daily wage (no site “${siteName}”).`); continue; }
      const ids = parseClockIds(clocks ?? '');
      const rate = daily ? Math.round(Number(daily) * 10) / 100 : null;
      const found = find(name, await people());
      if (found.person) {
        const e = found.person;
        if (rate !== null && Number(e.hourly_rate) !== rate) await trx('employees').where({ id: e.id }).update({ hourly_rate: rate });
        for (const c of ids) await linkClock(c, e);
        touched.add(e.id);
        say(`= ${e.name} (${e.number}) is already in the app${rate !== null ? `: rate ${money(rate)} an hour` : ''}.`);
        continue;
      }
      const owned = await trx('employee_clock_ids as c').join('employees as e', 'e.id', 'c.employee_id').whereIn('c.clock_id', ids).first('c.clock_id', 'e.name');
      if (owned) { say(`✗ --add ${name}: clock ID ${owned.clock_id} is ${owned.name}’s. Use --link to move it.`); continue; }
      const { id, number } = await createEmployee({ name, site_id: site.id, category: 'casual', clock_ids: ids, hourly_rate: rate }, actor, { withRate: true }, trx);
      touched.add(id);
      say(`+ Added ${name} (${number}) at ${site.name}${ids.length ? `, clock ID ${ids.join(', ')}` : ''}${rate !== null ? `, ${money(rate)} an hour` : ''}.`);
    }

    // --link: clock=Name
    async function linkClock(clock, e) {
      const holder = await trx('employee_clock_ids as c').join('employees as x', 'x.id', 'c.employee_id').where('c.clock_id', clock).first('x.id', 'x.name', 'x.number');
      if (holder?.id === e.id) return;
      if (holder) {
        // Someone made from the punches holds it: the ID, and their days that week, move to the real person.
        await trx('employee_clock_ids').where({ clock_id: clock }).update({ employee_id: e.id });
        const theirs = await trx('attendance_days').where({ employee_id: holder.id }).whereIn('day', WEEK).select('id', 'day');
        const mine = new Set((await trx('attendance_days').where({ employee_id: e.id }).whereIn('day', WEEK).pluck('day')).map(String));
        // Where both have the day, the real person's stays (filled from these punches below if it wasn't worked).
        for (const d of theirs) await (mine.has(String(d.day)) ? trx('attendance_days').where({ id: d.id }).delete() : trx('attendance_days').where({ id: d.id }).update({ employee_id: e.id }));
        const left = await trx('employee_clock_ids').where({ employee_id: holder.id }).first('clock_id');
        if (!left) await trx('employees').where({ id: holder.id }).update({ is_active: false, notes: `Same person as ${e.name} (${e.number}): clock ID ${clock} moved there.` });
        await audit(trx, actor, { entity: 'employee', id: holder.id, action: 'update', summary: `Clock ID ${clock} moved to ${e.name} (${e.number})${left ? '' : '; marked as left (the same person)'}` });
        say(`→ Clock ID ${clock} moved from ${holder.name} (${holder.number}) to ${e.name} (${e.number})${left ? '' : `; ${holder.name} marked as left`}.`);
      } else {
        await trx('employee_clock_ids').insert({ clock_id: clock, employee_id: e.id });
        say(`→ Clock ID ${clock} linked to ${e.name} (${e.number}).`);
      }
      await audit(trx, actor, { entity: 'employee', id: e.id, action: 'update', summary: `Clock ID ${clock} linked (filling the week of ${args.week})` });
    }
    for (const spec of args.link) {
      const [clock, name] = spec.split('=').map((s) => s?.trim());
      const found = find(name, await people());
      if (!clock || !found.person) { say(`✗ --link “${spec}”: ${found.problem ?? 'give clockID=Full Name'}.`); continue; }
      await linkClock(clock, found.person);
      touched.add(found.person.id);
    }

    // --open-sunday
    const sundayOpen = new Set(await trx('working_sundays').where({ day: SUNDAY }).pluck('site_id'));
    const openSundayAt = async (siteId) => {
      if (sundayOpen.has(siteId) || !args.openSunday) return sundayOpen.has(siteId);
      await trx('working_sundays').insert({ site_id: siteId, day: SUNDAY, reason: args.openSunday.slice(0, 255), opened_by: actor.user.id });
      await audit(trx, actor, { entity: 'attendance', id: siteId, action: 'sunday_opened', summary: `Sunday ${SUNDAY} opened for work: ${args.openSunday}` });
      sundayOpen.add(siteId);
      say(`☀ Sunday ${SUNDAY} opened for work at ${sites.find((s) => s.id === siteId)?.name}: confirm it on Attendance.`);
      return true;
    };

    // The days
    const all = await people();
    const counts = { sheet: 0, punches: 0, kept: 0, sundaySkipped: 0, hours: 0 };
    const owed = [];
    for (const row of sheet) {
      const found = find(row.name, all);
      if (!found.person) { if (Object.values(row.days).some((a) => a > 0)) say(`✗ ${row.name}: ${found.problem}; not filled.`); continue; }
      const e = found.person;
      const clocks = await trx('employee_clock_ids').where({ employee_id: e.id }).pluck('clock_id');
      const daily = e.hourly_rate !== null ? Number(e.hourly_rate) * 10 : row.rate;
      if (e.hourly_rate === null) say(`! ${e.name} has no rate in the app: give one on Employees (the sheet says ${money(row.rate)} a day).`);
      for (const day of WEEK) {
        const amount = row.days[day] ?? 0;
        const punches = clocks.length ? await trx('attendance_punches as p').leftJoin('clock_devices as d', 'd.id', 'p.device_id').whereIn('p.clock_id', clocks).where('p.day', day).orderBy('p.time').select('p.time', 'p.state', 'd.site_id') : [];
        const saved = await trx('attendance_days').where({ employee_id: e.id, day }).first();
        const worked = saved && ['present', 'half'].includes(saved.status);
        if (!amount && !(punches.length && touched.has(e.id) && !worked)) continue;
        if (worked && (punches.length || Number(saved.paid_hours) > 0)) { counts.kept++; continue; } // the app has it already
        const siteId = (punches.find((p) => p.site_id)?.site_id) ?? saved?.site_id ?? e.site_id;
        if (isSunday(day) && !(await openSundayAt(siteId))) { counts.sundaySkipped += amount; continue; }
        const full = fullHours(day, rules);
        let values;
        if (punches.length) {
          const sum = summarize(punches, config.attendance);
          const pay = payForDay(day, sum?.first_in, sum?.last_out, rules);
          values = { status: 'present', paid_hours: pay.paid_hours, late_penalty: pay.late_penalty, overtime_offered: sum?.first_in ? overtimeFor(day, sum.last_out, rules) : 0, overtime_hours: 0,
            first_in: sum?.first_in ?? null, last_out: sum?.last_out ?? null, hours: sum?.hours ?? null, note: 'Filled from the punches once the clock ID was linked' };
          counts.punches++;
          if (pay.paid_hours === null) owed.push(`${e.name} ${day}: ${sum?.flag === 'no_in' ? 'no morning punch' : 'no evening punch'} (${sum?.punches.join(' ')}): fill in the hours on To check`);
        } else {
          const share = daily ? Math.min(1, amount / daily) : 1;
          values = { status: 'present', paid_hours: Math.round(share * full * 100) / 100, late_penalty: 0, overtime_offered: 0, overtime_hours: 0, first_in: null, last_out: null, hours: null,
            note: `No punches: from the paid sheet (${money(amount)})` };
          counts.sheet++;
        }
        counts.hours += Number(values.paid_hours ?? 0);
        const before = saved ? `${saved.status}${saved.paid_hours !== null ? ` ${Number(saved.paid_hours)} h` : ''}` : 'nothing';
        await trx('attendance_days').insert({ employee_id: e.id, day, site_id: siteId, updated_by: actor.user.id, ...values }).onConflict(['employee_id', 'day']).merge({ site_id: siteId, updated_by: actor.user.id, ...values });
        await audit(trx, actor, { entity: 'attendance', id: siteId, action: 'attendance_saved', summary: `${day}: ${e.name} ${values.paid_hours ?? '?'} h (was ${before}). ${values.note}` });
        console.log(`  ${day} ${e.name.padEnd(26)} was ${before.padEnd(12)} now ${values.paid_hours ?? 'hours to fill'}${values.paid_hours !== null ? ' h' : ''} · ${values.note}`);
      }
    }

    // The week's payroll: back to draft until it is worked out again.
    for (const payroll of await trx('payrolls').where({ week_start: args.week }).select('id', 'number', 'status')) {
      if (!['draft', 'checked'].includes(payroll.status)) { say(`! ${payroll.number} is ${payroll.status}: these days don’t change it.`); continue; }
      await trx('payrolls').where({ id: payroll.id }).update({ status: 'draft', checked_at: null, checked_by: null, recalc_needed: `days of the week filled from the paid sheet on ${new Date().toISOString().slice(0, 10)}` });
      await audit(trx, actor, { entity: 'payroll', id: payroll.id, action: 'update', summary: 'Days filled from the paid sheet (script): work it out again' });
      say(`↺ ${payroll.number} is back to draft: open it and click Work it out again.`);
    }

    say(`\n${counts.sheet} days filled from the sheet, ${counts.punches} from the punches (${money(counts.hours)} paid hours); ${counts.kept} days the app already had were left as they were.`);
    if (counts.sundaySkipped) say(`Sunday ${SUNDAY} not open for work: ${money(counts.sundaySkipped)} on the sheet not filled. Add --open-sunday "why" to include it.`);
    if (owed.length) say(`Still to fill in on Attendance → To check:\n  ${owed.join('\n  ')}`);
    if (!args.apply) throw new Preview();
  });
  console.log('\nDone: saved.');
} catch (err) {
  if (err instanceof Preview) console.log('\nPreview only: nothing saved. Run again with --apply to save it.');
  else { console.error(err); process.exitCode = 1; }
} finally {
  await db.destroy();
}
