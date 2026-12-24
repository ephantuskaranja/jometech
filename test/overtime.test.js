import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { clearSettingsCache } from '../src/core/settings.js';
import { payForDay, checkRules } from '../src/modules/attendance/pay.js';
import { getPayroll } from '../src/modules/payroll/service.js';
import { payslipXlsx } from '../src/modules/payroll/payslip-files.js';
import ExcelJS from 'exceljs';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

// Overtime (payroll personnel, 2026-12-21): only when they clock out more than an hour (pay rules) after the
// day's end, counted from the end; paid only once the supervisor approves it, at the hourly rate × the overtime rate.

const app = createApp();
const MONDAY = '2026-02-02';
const SATURDAY = '2026-02-07';
const rules = { day_start: '07:45', day_end: '18:30', saturday_end: '17:00', break_start: '13:00', break_end: '13:45', grace_until: '07:50', late_until: '08:30', late_penalty: 100, rounding: 10,
  sunday_start: '08:00', sunday_end: '17:00', sunday_grace_until: '08:05', sunday_late_until: '08:45', overtime_after: 60, overtime_rate: 1 };
const ot = (outAt, day = MONDAY, r = rules) => payForDay(day, '07:45', outAt, r).overtime;
let manager, supervisor, site, managerId, supervisorId, amina, brian, cate, keptSettings;

test('overtime is offered only past an hour after the end, counted from the end, rounded down to 10 minutes', () => {
  assert.equal(ot('19:30'), 0, 'exactly an hour after 18:30: not yet');
  assert.equal(ot('19:31'), 1, '61 minutes: counted from 18:30, rounded down to 1 h');
  assert.equal(ot('20:00'), 1.5);
  assert.equal(ot('19:45'), 1.17, '1 h 15 → 1 h 10');
  assert.equal(ot('18:05', SATURDAY), 1, 'Saturday ends at 17:00');
  assert.equal(ot('18:00', SATURDAY), 0);
  const sunday = (outAt) => payForDay('2026-02-01', '08:00', outAt, rules).overtime; // a Sunday opened for work ends at 17:00
  assert.equal(sunday('18:00'), 0, 'Sunday: exactly an hour after 17:00, not yet');
  assert.equal(sunday('18:30'), 1.5, 'Sunday: counted from 17:00');
  assert.equal(payForDay('2026-02-01', '08:00', '18:30', rules).paid_hours, 8.25, 'the Sunday itself stays 8.25 hours');
  assert.equal(ot('19:00', MONDAY, { ...rules, overtime_after: 0 }), 0.5, 'no wait when set to 0');
  assert.equal(payForDay(MONDAY, '07:45', null, rules).overtime, 0, 'no clock-out, no overtime');
  assert.equal(payForDay(MONDAY, '07:45', '20:00', rules).paid_hours, 10, 'the day itself stays 10 hours');
  assert.match(checkRules({ ...rules, overtime_after: '400' }).overtime_after, /0 to 360/);
  assert.match(checkRules({ ...rules, overtime_rate: '0.5' }).overtime_rate, /1 for the normal rate/);
  assert.equal(checkRules({ ...rules, overtime_rate: '1.5' }).overtime_rate, undefined);
});

before(async () => {
  keptSettings = await db('settings').where('key', 'like', 'pay.%').select();
  await db('settings').where('key', 'like', 'pay.%').delete(); // the defaults
  clearSettingsCache();
  const [id] = await db('sites').insert({ code: 'TSTAT4', name: 'Test Overtime Site' });
  site = await db('sites').where({ id }).first();
  manager = await loginAs(app, await makeUser(65, ['manager'], { siteIds: [site.id] }));
  supervisor = await loginAs(app, await makeUser(66, ['supervisor'], { siteIds: [site.id] }));
  managerId = (await db('users').where({ phone: '+254700000065' }).first('id')).id;
  supervisorId = (await db('users').where({ phone: '+254700000066' }).first('id')).id;
  const add = async (n, name) => (await db('employees').insert({ number: `EMP-T70${n}`, name, site_id: site.id, hourly_rate: 100, created_by: managerId }))[0];
  [amina, brian, cate] = [await add(1, 'Test OT Amina'), await add(2, 'Test OT Brian'), await add(3, 'Test OT Cate')];
  await db('employee_clock_ids').insert([{ clock_id: 'T701', employee_id: amina }, { clock_id: 'T702', employee_id: brian }, { clock_id: 'T703', employee_id: cate }]);
  const [device] = await db('clock_devices').insert({ name: 'TEST-OT', site_id: site.id });
  const [importId] = await db('attendance_imports').insert({ file_name: 'test', created_by: managerId });
  const punch = (clock_id, time, day = MONDAY) => ({ clock_id, day, time, device_id: device, import_id: importId });
  await db('attendance_punches').insert([
    punch('T701', '07:45:00'), punch('T701', '20:00:00'), // 1 h 30 overtime
    punch('T702', '07:45:00'), punch('T702', '19:30:00'), // exactly an hour after: none
    punch('T703', '07:45:00'), punch('T703', '19:45:00'), // 1 h 10, not approved
    punch('T701', '07:45:00', SATURDAY), punch('T701', '18:05:00', SATURDAY), // 1 h after 17:00
  ]);
});

after(async () => {
  await db('settings').where('key', 'like', 'pay.%').delete();
  if (keptSettings.length) await db('settings').insert(keptSettings);
  await db('audit_log').where({ entity: 'setting' }).whereIn('user_id', db('users').where('phone', 'in', ['+254700000065', '+254700000066']).select('id')).delete();
  clearSettingsCache();
  await db('attendance_confirmations').where({ site_id: site.id }).delete();
  await cleanup();
});

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/attendance')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const day = (employee_id, d = MONDAY) => db('attendance_days').where({ employee_id, day: d }).first();

test('the supervisor approves overtime on the attendance day; only what is approved is paid, at the overtime rate', async () => {
  let page = (await supervisor.get(`/attendance?site=${site.id}&day=${MONDAY}`).expect(200)).text;
  assert.match(page, /Approve 1 h 30 min overtime/);
  assert.match(page, /Approve 1 h 10 min overtime/);
  assert.equal(page.match(/name="row_overtime_/g).length, 2, 'Brian left exactly an hour after: nothing offered');

  const rows = { site: site.id, row_employee: [amina, brian, cate], row_status: ['present', 'present', 'present'], row_note: ['', '', ''], row_hours: ['', '', ''] };
  await post(supervisor, '/attendance', { ...rows, day: MONDAY, action: 'confirm', [`row_overtime_${amina}`]: '1' });
  const [a, b, c] = [await day(amina), await day(brian), await day(cate)];
  assert.deepEqual([Number(a.paid_hours), Number(a.overtime_offered), Number(a.overtime_hours), a.overtime_approved_by], [10, 1.5, 1.5, supervisorId]);
  assert.deepEqual([Number(b.overtime_offered), Number(b.overtime_hours)], [0, 0]);
  assert.deepEqual([Number(c.overtime_offered), Number(c.overtime_hours), c.overtime_approved_by], [1.17, 0, null], 'offered, not approved: not paid');
  page = (await supervisor.get(`/attendance?site=${site.id}&day=${MONDAY}`)).text;
  assert.match(page, /Overtime 1 h 30 min: approved/);
  assert.match(page, /Overtime 1 h 10 min: not approved/);

  await post(supervisor, '/attendance', { ...rows, day: SATURDAY, row_status: ['present', 'present', 'absent'], row_hours: ['', '6', ''], action: 'confirm', [`row_overtime_${amina}`]: '1' });
  assert.equal(Number((await day(amina, SATURDAY)).overtime_hours), 1);

  // Overtime at 1.5 × the hourly rate from now on (Pay rules).
  const values = { ...Object.fromEntries(Object.entries(rules).map(([k, v]) => [k, String(v)])), overtime_rate: '1.5' };
  assert.equal((await post(manager, '/payroll/rules', { ...values, overtime_after: '-1' })).status, 422);
  assert.equal((await post(manager, '/payroll/rules', values)).status, 302);
  assert.match((await manager.get('/payroll/rules')).text, /paid only when the supervisor approves it on the attendance page, at the hourly rate × 1\.5/);

  const rest = ['2026-02-03', '2026-02-04', '2026-02-05', '2026-02-06'];
  await db('attendance_confirmations').insert(rest.map((d) => ({ site_id: site.id, day: d, confirmed_by: managerId })));
  await post(manager, '/payroll', { week: MONDAY });
  const payroll = await db('payrolls').where({ week_start: MONDAY }).whereNull('site_id').first();
  assert.ok(payroll, 'prepared');
  const slip = async (id) => db('payslips').where({ payroll_id: payroll.id, employee_id: id }).first();
  const [sa, sb, sc] = [await slip(amina), await slip(brian), await slip(cate)];
  assert.deepEqual([Number(sa.hours), Number(sa.pay_hours), Number(sa.overtime_hours), Number(sa.overtime_rate), Number(sa.overtime_pay)], [18.5, 20, 2.5, 1.5, 375]);
  assert.equal(Number(sa.net), 2375, 'Saturday’s 8.5 h pay a full day: 20 h × 100 + 2.5 h overtime × 100 × 1.5');
  assert.deepEqual([Number(sb.hours), Number(sb.net)], [16, 1705.88], 'part of a Saturday, its share: 10 + 6 × 10 ÷ 8.5 h × 100');
  assert.deepEqual([Number(sc.overtime_hours), Number(sc.net)], [0, 1000], 'Cate’s overtime wasn’t approved');
  const shown = (await manager.get(`/payroll/${payroll.id}`).expect(200)).text;
  assert.match(shown, /\+2\.5 overtime<\/span>/, 'under the week’s hours');
  assert.match(shown, /incl\. 375\.00 overtime/, 'under what to pay');
  assert.match(shown, /\+1\.5 OT/);
  assert.match(shown, /placeholder="Find a name or number"/, 'a search box on the payroll');
  assert.match(shown, /<table class="table jt-table mb-0 align-middle" data-paginate="on"/, 'the slips in pages');
  assert.match(shown, /class="jt-slip-actions" data-page-with-prev/, 'each slip’s actions on the same page as the slip');
  assert.match(shown, /data-return-label="Payroll PAY-[^"]+ \([A-Za-z ]+\)"/, 'leaving it to fix a rate: “Back to Payroll PAY-… (Draft)” (return-bar.js)');
  await manager.get(`/payroll/${payroll.id}/register.xlsx`).expect(200);

  // The payslip: wages and overtime on lines of their own.
  const p = await getPayroll(payroll.id);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await payslipXlsx(p, p.slips.find((s) => s.employee_id === amina), { name: 'Test Co' }));
  const cells = [];
  book.worksheets[0].eachRow((row) => cells.push([row.getCell(1).value, row.getCell(2).value]));
  assert.ok(cells.some(([a, b]) => a === '18.5 h, paid as 20 h × KES 100.00' && b === 2000), JSON.stringify(cells));
  assert.ok(cells.some(([, b]) => b === '8.5 h (a full day), overtime 1 h'), 'Saturday worked in full');
  assert.ok(cells.some(([a, b]) => a === 'Overtime 2.5 h × KES 100.00 × 1.5' && b === 375));
  assert.ok(cells.some(([, b]) => /^10 h, overtime 1\.5 h$/.test(String(b))), 'Monday says its overtime');
});

test('someone who doesn’t clock in (office staff) is Present, a full day, without punches; the supervisor can change it', async () => {
  const MON = '2026-02-09';
  const SAT = '2026-02-14';
  const csrf = csrfFrom((await manager.get('/employees/new')).text);
  const made = await manager.post('/employees').type('form').send({ _csrf: csrf, name: 'Test Office Dana', site_id: site.id, category: 'permanent', hourly_rate: '200', no_clock: '1', joined_on: '2026-01-05' }); // counts from when they joined
  assert.equal(made.status, 302, made.text.slice(0, 300));
  const dana = await db('employees').where({ name: 'Test Office Dana' }).first();
  assert.equal(Boolean(dana.no_clock), true);
  const list = (await manager.get(`/employees?status=no_clock&site=${site.id}`).expect(200)).text;
  assert.match(list, /Test Office Dana/);
  assert.doesNotMatch(list, /Test OT Amina/, 'only those who don’t clock in');

  const page = (await supervisor.get(`/attendance?site=${site.id}&day=${MON}`).expect(200)).text;
  assert.match(page, /doesn’t clock in/);
  const rows = { site: site.id, row_employee: [amina, brian, cate, dana.id], row_status: ['absent', 'absent', 'absent', ''], row_note: ['', '', '', ''], row_hours: ['', '', '', ''] };
  const grid = await import('../src/modules/attendance/service.js').then((m) => m.dayGrid(site.id, MON));
  const row = grid.rows.find((r) => r.id === dana.id);
  assert.deepEqual([row.status, row.paid_hours, row.late_penalty], ['present', 10, 0], 'no punches, still a full day');
  const early = await import('../src/modules/attendance/service.js').then((m) => m.dayGrid(site.id, '2026-01-02'));
  assert.equal(early.rows.find((r) => r.id === dana.id).status, '', 'before she joined: not owed a day');

  await post(supervisor, '/attendance', { ...rows, row_status: ['absent', 'absent', 'absent', 'present'], day: MON, action: 'confirm' });
  assert.deepEqual([(await day(dana.id, MON)).status, Number((await day(dana.id, MON)).paid_hours)], ['present', 10]);
  await post(supervisor, '/attendance', { ...rows, row_status: ['absent', 'absent', 'absent', 'half'], day: SAT, action: 'save' });
  assert.equal(Number((await day(dana.id, SAT)).paid_hours), 4.25, 'half of Saturday’s 8.5 hours');

  // Unticked again: back to the punches.
  const edit = csrfFrom((await manager.get(`/employees/${dana.id}/edit`)).text);
  const r2 = await manager.post(`/employees/${dana.id}`).type('form').send({ _csrf: edit, name: 'Test Office Dana', site_id: site.id, category: 'permanent', hourly_rate: '200' });
  assert.equal(r2.status, 302);
  assert.equal(Boolean((await db('employees').where({ id: dana.id }).first()).no_clock), false);
});

test('days on a prepared payroll are locked: reopening needs a reason, then it must be worked out again before checking', async () => {
  const payroll = await db('payrolls').where({ week_start: MONDAY }).whereNull('site_id').first();
  assert.equal(payroll.status, 'draft');
  const page = (await manager.get(`/attendance?site=${site.id}&day=${MONDAY}`)).text;
  assert.match(page, new RegExp(`On payroll ${payroll.number}`));
  assert.match(page, /name="reason"/);
  assert.match(page, /Attendance · All sites/, 'the manager sees every site, this one confirmed and on payroll');
  assert.match(page, /data-return-label="Attendance · All sites, [A-Z][a-z]+day, \d+ [A-Z][a-z]+ \d{4}"/, 'the back bar names the day');
  const confirmed = () => db('attendance_confirmations').where({ site_id: site.id, day: MONDAY }).first();

  await post(manager, '/attendance/reopen', { site: site.id, day: MONDAY, reason: '' });
  assert.ok(await confirmed(), 'no reason: still locked');
  await post(supervisor, '/attendance/reopen', { site: site.id, day: MONDAY, reason: 'Cate left early' });
  assert.ok(await confirmed(), 'not for supervisors');
  await post(manager, '/attendance/reopen', { site: site.id, day: MONDAY, reason: 'Cate left early' });
  assert.equal(await confirmed(), undefined, 'reopened with the reason');
  let p = await db('payrolls').where({ id: payroll.id }).first();
  assert.match(p.recalc_needed, /Test Overtime Site 2026-02-02 reopened by .*: Cate left early/);
  assert.match((await manager.get(`/payroll/${payroll.id}`)).text, /can’t be checked or approved/);

  await post(supervisor, `/payroll/${payroll.id}/check`);
  assert.equal((await db('payrolls').where({ id: payroll.id }).first()).status, 'draft', 'not checked until worked out again');
  await post(manager, `/payroll/${payroll.id}/recalculate`);
  assert.ok((await db('payrolls').where({ id: payroll.id }).first()).recalc_needed, 'the day isn’t confirmed again yet');

  const dana = (await db('employees').where({ name: 'Test Office Dana' }).first('id')).id; // added by the test before
  const rows = { site: site.id, row_employee: [amina, brian, cate, dana], row_status: ['present', 'present', 'present', 'absent'], row_note: ['', '', '', ''], row_hours: ['', '', '8', ''] };
  await post(supervisor, '/attendance', { ...rows, day: MONDAY, action: 'confirm', [`row_overtime_${amina}`]: '1' });
  await post(manager, `/payroll/${payroll.id}/recalculate`);
  p = await db('payrolls').where({ id: payroll.id }).first();
  assert.equal(p.recalc_needed, null);
  assert.equal(Number((await db('payslips').where({ payroll_id: payroll.id, employee_id: cate }).first()).hours), 8, 'the change is in');
  await post(supervisor, `/payroll/${payroll.id}/check`);
  assert.equal((await db('payrolls').where({ id: payroll.id }).first()).status, 'checked');
});

test('a closed day (Settings → Closed days) is not marked or paid, and payroll doesn’t wait for it', async () => {
  const week = ['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19'];
  const [fri, sat] = ['2026-02-20', '2026-02-21'];
  await db('closed_days').insert([{ day: fri, reason: 'Test closed Christmas', created_by: managerId }, { day: sat, site_id: site.id, reason: 'Test closed Boxing Day', created_by: managerId }]);
  try {
    await db('attendance_days').insert({ employee_id: amina, day: fri, site_id: site.id, status: 'present', paid_hours: 10, late_penalty: 0, updated_by: supervisorId }); // saved before the day was closed
    const page = (await supervisor.get(`/attendance?site=${site.id}&day=${fri}`).expect(200)).text;
    assert.match(page, /The company is closed this day: <strong>Test closed Christmas<\/strong>/);
    assert.doesNotMatch(page, /Save &amp; lock for payroll/);
    const rows = { site: site.id, row_employee: [brian], row_status: ['present'], row_note: [''], row_hours: [''] };
    await post(supervisor, '/attendance', { ...rows, day: sat, action: 'save' });
    assert.equal(await db('attendance_days').where({ employee_id: brian, day: sat }).first(), undefined, 'nothing saved on a closed day');

    const dana = (await db('employees').where({ name: 'Test Office Dana' }).first('id')).id;
    for (const d of week) await post(supervisor, '/attendance', { site: site.id, row_employee: [amina, brian, cate, dana], row_status: ['present', 'absent', 'absent', 'absent'], row_note: ['', '', '', ''], row_hours: ['10', '', '', ''], day: d, action: 'confirm' });
    const index = (await manager.get(`/payroll?week=${week[0]}`).expect(200)).text;
    assert.match(index, /Fri 20: closed/);
    assert.doesNotMatch(index, /must be locked for payroll first/);
    await post(manager, '/payroll', { week: week[0] });
    const payroll = await db('payrolls').where({ week_start: week[0] }).whereNull('site_id').first();
    assert.ok(payroll, 'prepared without the closed days');
    const slip = await db('payslips').where({ payroll_id: payroll.id, employee_id: amina }).first();
    assert.equal(Number(slip.hours), 40, 'Monday to Thursday; the closed Friday isn’t paid');
    assert.equal(JSON.parse(slip.days_detail)[fri], undefined);
  } finally {
    await db('closed_days').where('reason', 'like', 'Test closed%').delete();
  }
});
