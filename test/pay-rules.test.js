import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { clearSettingsCache } from '../src/core/settings.js';
import { payForDay, fullHours, checkRules, payRules } from '../src/modules/attendance/pay.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

// Pay by the hour (payroll personnel, 2026-12-19): 07:45–18:30 (Saturday to 17:00), break 13:00–13:45,
// 5 minutes' grace, 100/- off up to 08:30, after that only the hours worked; rounded down to 10 minutes.

const app = createApp();
const MONDAY = '2026-01-12';
const SATURDAY = '2026-01-17';
const SUNDAY = '2026-01-11'; // the Sunday before MONDAY: paid with that week
const rules = { day_start: '07:45', day_end: '18:30', saturday_end: '17:00', break_start: '13:00', break_end: '13:45', grace_until: '07:50', late_until: '08:30', late_penalty: 100, rounding: 10,
  sunday_start: '08:00', sunday_end: '17:00', sunday_grace_until: '08:05', sunday_late_until: '08:45', overtime_after: 60, overtime_rate: 1 };
const pay = (inAt, outAt, day = MONDAY) => payForDay(day, inAt, outAt, rules);
let manager, supervisor, site, managerId, amina, brian, cate, keptSettings;

test('a full day is 10 hours, 8.5 on Saturday, 8.25 on a Sunday worked: the break isn’t paid', () => {
  assert.equal(fullHours(MONDAY, rules), 10);
  assert.equal(fullHours(SATURDAY, rules), 8.5);
  assert.equal(fullHours(SUNDAY, rules), 8.25);
});

test('Sunday: 08:00–17:00; in by 08:05 the full day, to 08:45 less 100/-, later the hours worked', () => {
  assert.deepEqual([pay('08:00', '17:00', SUNDAY).paid_hours, pay('08:05', '17:00', SUNDAY).late_penalty], [8.25, 0]);
  assert.deepEqual([pay('07:30', '17:00', SUNDAY).paid_hours], [8.25], 'nothing extra for coming early');
  const late = pay('08:06', '17:00', SUNDAY);
  assert.deepEqual([late.paid_hours, late.late_penalty, late.arrival], [8.25, 100, 'late']);
  const later = pay('08:46', '17:00', SUNDAY);
  assert.deepEqual([later.paid_hours, later.late_penalty, later.arrival], [7.33, 0, 'hours'], '08:46–17:00 less the break: 7 h 29 → 7 h 20');
  assert.equal(pay('08:00', '18:30', SUNDAY).paid_hours, 8.25);
});

test('clocking in: by 07:50 the full day; to 08:30 the full day less 100/-; later, the hours worked', () => {
  assert.deepEqual(pay('07:45', '18:30'), { paid_hours: 10, late_penalty: 0, arrival: 'on_time', full_hours: 10, overtime: 0 });
  assert.deepEqual([pay('07:50', '18:30').paid_hours, pay('07:50', '18:30').late_penalty], [10, 0], '5 minutes’ grace');
  assert.deepEqual([pay('07:51', '18:30').paid_hours, pay('07:51', '18:30').late_penalty, pay('07:51', '18:30').arrival], [10, 100, 'late']);
  assert.deepEqual([pay('08:30', '18:30').paid_hours, pay('08:30', '18:30').late_penalty], [10, 100]);
  const after = pay('08:31', '18:30');
  assert.deepEqual([after.paid_hours, after.late_penalty, after.arrival], [9.17, 0, 'hours'], '08:31–18:30 less the break: 9 h 14, rounded down to 9 h 10');
  assert.equal(pay('07:00', '18:30').paid_hours, 10, 'nothing extra for coming early');
});

test('leaving: early is the hours worked, rounded down to 10 minutes; within 10 minutes of the end is the end', () => {
  assert.equal(pay('07:45', '18:21').paid_hours, 10);
  assert.equal(pay('07:45', '18:19').paid_hours, 9.67, '9 h 49 → 9 h 40');
  assert.equal(pay('07:45', '12:00').paid_hours, 4.17, 'home before the break: no break taken off');
  assert.equal(pay('07:45', '20:00').paid_hours, 10, 'staying late isn’t overtime by itself');
  assert.equal(pay('07:45', '17:00', SATURDAY).paid_hours, 8.5);
  assert.equal(pay('07:45', '18:00', SATURDAY).paid_hours, 8.5);
  const noOut = pay('08:00', null);
  assert.deepEqual([noOut.paid_hours, noOut.late_penalty], [null, 100], 'no clock-out: the supervisor enters the hours; the penalty stands');
});

test('the rules are checked before they are saved', () => {
  assert.deepEqual(checkRules(rules), {});
  assert.equal(checkRules({ ...rules, day_start: '7.45' }).day_start, 'Enter a time like 07:45');
  assert.match(checkRules({ ...rules, day_end: '07:00' }).day_end, /end after it starts/);
  assert.match(checkRules({ ...rules, break_end: '12:00' }).break_end, /break must end after/);
  assert.match(checkRules({ ...rules, late_until: '07:48' }).late_until, /No earlier/);
  assert.match(checkRules({ ...rules, rounding: '0' }).rounding, /1 to 60/);
  assert.match(checkRules({ ...rules, late_penalty: '-5' }).late_penalty, /amount/);
  assert.match(checkRules({ ...rules, sunday_end: '08:00' }).sunday_end, /end after it starts/);
  assert.match(checkRules({ ...rules, sunday_start: '13:30' }).break_start, /Sunday too/);
  assert.match(checkRules({ ...rules, sunday_late_until: '08:01' }).sunday_late_until, /No earlier/);
});

before(async () => {
  keptSettings = await db('settings').where('key', 'like', 'pay.%').select();
  const [id] = await db('sites').insert({ code: 'TSTAT3', name: 'Test Pay Site' });
  site = await db('sites').where({ id }).first();
  manager = await loginAs(app, await makeUser(65, ['manager'], { siteIds: [site.id] }));
  supervisor = await loginAs(app, await makeUser(66, ['supervisor'], { siteIds: [site.id] }));
  managerId = (await db('users').where({ phone: '+254700000065' }).first('id')).id;
  const add = async (n, name) => (await db('employees').insert({ number: `EMP-T69${n}`, name, site_id: site.id, hourly_rate: 100, created_by: managerId }))[0];
  [amina, brian, cate] = [await add(1, 'Test Pay Amina'), await add(2, 'Test Pay Brian'), await add(3, 'Test Pay Cate')];
  await db('employee_clock_ids').insert([{ clock_id: 'T691', employee_id: amina }, { clock_id: 'T692', employee_id: brian }, { clock_id: 'T693', employee_id: cate }]);
  const [device] = await db('clock_devices').insert({ name: 'TEST-PAY', site_id: site.id });
  const [importId] = await db('attendance_imports').insert({ file_name: 'test', created_by: managerId });
  const punch = (clock_id, time) => ({ clock_id, day: MONDAY, time, device_id: device, import_id: importId });
  await db('attendance_punches').insert([
    punch('T691', '07:58:00'), punch('T691', '13:00:00'), punch('T691', '13:45:00'), punch('T691', '18:30:00'), // late: 100/- off
    punch('T692', '08:40:00'), punch('T692', '18:30:00'), // after 08:30: 9 h
    punch('T693', '07:40:00'), // no clock-out
    { ...punch('T691', '08:00:00'), day: SUNDAY }, { ...punch('T691', '17:00:00'), day: SUNDAY }, // Amina works the Sunday before
  ]);
});

after(async () => {
  await db('settings').where('key', 'like', 'pay.%').delete();
  if (keptSettings.length) await db('settings').insert(keptSettings);
  await db('audit_log').where({ entity: 'setting' }).whereIn('user_id', db('users').where('phone', 'in', ['+254700000065', '+254700000066']).select('id')).delete();
  clearSettingsCache();
  await db('attendance_confirmations').where({ site_id: site.id }).delete();
  await db('working_sundays').where({ site_id: site.id }).delete();
  await cleanup();
});

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/attendance')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const day = (employee_id) => db('attendance_days').where({ employee_id, day: MONDAY }).first();

test('attendance shows each person’s paid hours and lateness; no clock-out means typing the hours before confirming', async () => {
  const page = (await supervisor.get(`/attendance?site=${site.id}&day=${MONDAY}`).expect(200)).text;
  assert.match(page, /Paid by the hour: 07:45–18:30 \(Saturday to 17:00\), break 13:00–13:45, so 10 hours this day/);
  assert.match(page, /Late: 100\.00\/- less/);
  assert.match(page, /Late: paid by the hour/);
  assert.match(page, /name="row_hours" value="9"/, 'Brian: 08:40–18:30 less the break');
  assert.match(page, /Enter the hours/, 'Cate has no clock-out');
  assert.doesNotMatch(page, /<option value="half"/, 'no half days for new marking');
  assert.doesNotMatch(page, /Pay rules/, 'supervisors don’t change the rules');

  const rows = { site: site.id, day: MONDAY, row_employee: [amina, brian, cate], row_status: ['present', 'present', 'present'], row_note: ['', '', ''] };
  await post(supervisor, '/attendance', { ...rows, action: 'confirm', row_hours: ['10', '9', ''] });
  assert.equal(await db('attendance_confirmations').where({ site_id: site.id, day: MONDAY }).first(), undefined);
  const noOut = (await supervisor.get(`/attendance?site=${site.id}&day=${MONDAY}`)).text;
  assert.match(noOut, /Enter the paid hours before confirming \(no clock-out\): Test Pay Cate/);
  assert.equal((await day(cate)).paid_hours, null, 'saved without hours');
  assert.match(noOut, /Enter the hours/, 'still asked for: never shown as a full day');

  await post(supervisor, '/attendance', { ...rows, action: 'confirm', row_hours: ['10', '9', '11'] });
  const back = (await supervisor.get(`/attendance?site=${site.id}&day=${MONDAY}`)).text;
  assert.match(back, /Saved 2 people\. Not saved: Paid hours for Test Pay Cate: from 0 to 10\. The day isn’t confirmed yet/, 'the others are saved');
  assert.match(back, /value="11"/, 'what was typed stays, to correct');
  assert.match(back, /Not saved: up to 10 this day/);
  assert.match(back, /data-attn class="jt-row-attn"/, 'highlighted');
  assert.match(back, /; \$nextTick\(\(\) => nextInput\(\)\)"/, 'brought into view after the save');
  assert.match(back, /Next to fill \(1\)/);
  assert.match(back, /<strong class="text-nowrap">Monday 12 Jan · [^<]+:<\/strong>&nbsp;save as you go/, 'the save bar names the day and site');
  assert.match(back, /Paid hours<span class="jt-sub text-nowrap">Mon 12 Jan<\/span>/);
  assert.match(back, /placeholder="Find a name, number or trade"/, 'a search box');
  assert.equal(Number((await day(brian)).paid_hours), 9);
  assert.equal(await db('attendance_confirmations').where({ site_id: site.id, day: MONDAY }).first(), undefined);
  assert.doesNotMatch((await supervisor.get(`/attendance?site=${site.id}&day=${MONDAY}`)).text, /\$nextTick\(\(\) => nextInput/, 'only straight after saving');

  await post(supervisor, '/attendance', { ...rows, action: 'confirm', row_hours: ['10', '9', '9.5'] });
  assert.ok(await db('attendance_confirmations').where({ site_id: site.id, day: MONDAY }).first(), 'confirmed');
  const [a, b, c] = [await day(amina), await day(brian), await day(cate)];
  assert.deepEqual([Number(a.paid_hours), Number(a.late_penalty)], [10, 100]);
  assert.deepEqual([Number(b.paid_hours), Number(b.late_penalty)], [9, 0]);
  assert.deepEqual([Number(c.paid_hours), Number(c.late_penalty)], [9.5, 0]);
});

test('managers change the pay rules on their own page; supervisors can’t; days already saved keep theirs', async () => {
  await supervisor.get('/payroll/rules').expect(403);
  let page = (await manager.get('/payroll/rules').expect(200)).text;
  assert.match(page, /A full day is <strong>10 hours<\/strong> Monday to Friday and <strong>8\.5 hours<\/strong> on Saturday/);
  assert.match((await manager.get('/payroll').expect(200)).text, /href="\/payroll\/rules"/);

  const values = { day_start: '07:45', day_end: '18:30', saturday_end: '16:00', break_start: '13:00', break_end: '13:45', grace_until: '07:50', late_until: '08:30', late_penalty: '150', rounding: '15',
    sunday_start: '08:00', sunday_end: '17:00', sunday_grace_until: '08:05', sunday_late_until: '08:45', overtime_after: '60', overtime_rate: '1' };
  let res = await post(manager, '/payroll/rules', { ...values, late_until: '07:00' });
  assert.equal(res.status, 422);
  assert.match(res.text, /No earlier than the full-day time above/);
  res = await post(manager, '/payroll/rules', values);
  assert.equal(res.status, 302);
  const now = await payRules();
  assert.deepEqual([now.late_penalty, now.rounding, now.saturday_end], [150, 15, '16:00']);
  page = (await manager.get('/payroll/rules')).text;
  assert.match(page, /<strong>7\.5 hours<\/strong> on Saturday/);
  assert.ok(await db('audit_log').where({ entity: 'setting' }).where('changes', 'like', '%pay.late_penalty%').first(), 'the change is in the history');
  assert.equal(Number((await day(amina)).late_penalty), 100, 'a saved day keeps its penalty');
  await db('settings').where('key', 'like', 'pay.%').delete(); // back to the defaults for the Sunday tests
  clearSettingsCache();
});

test('a Sunday is worked only once a supervisor opens it, with the reason; it is paid with the following week', async () => {
  let page = (await supervisor.get(`/attendance?site=${site.id}&day=${SUNDAY}`).expect(200)).text;
  assert.match(page, /Sunday: not a working day at Test Pay Site/);
  assert.match(page, /Sunday not opened for work/, 'Amina clocked in: flagged');
  assert.doesNotMatch(page, /Save and confirm the day/, 'nothing to mark yet');
  const rows = { site: site.id, day: SUNDAY, row_employee: [amina, brian, cate], row_status: ['present', 'off', 'off'], row_note: ['', '', ''], row_hours: ['', '', ''] };
  await post(supervisor, '/attendance', { ...rows, action: 'save' });
  assert.equal(await day(amina).then(() => db('attendance_days').where({ employee_id: amina, day: SUNDAY }).first()), undefined, 'refused while closed');

  await post(supervisor, '/attendance/sunday', { site: site.id, day: SUNDAY, reason: '' });
  assert.match((await supervisor.get(`/attendance?site=${site.id}&day=${SUNDAY}`)).text, /Say why this Sunday is worked/);
  await post(supervisor, '/attendance/sunday', { site: site.id, day: MONDAY, reason: 'Not a Sunday' });
  assert.equal(await db('working_sundays').where({ site_id: site.id, day: MONDAY }).first(), undefined);
  await post(supervisor, '/attendance/sunday', { site: site.id, day: SUNDAY, reason: 'Urgent bus body for KBX 123A' });
  await post(supervisor, '/attendance/sunday', { site: site.id, day: SUNDAY, action: 'close' });
  assert.equal(await db('working_sundays').where({ site_id: site.id, day: SUNDAY }).first(), undefined, 'closed again while nobody is marked');
  await post(supervisor, '/attendance/sunday', { site: site.id, day: SUNDAY, reason: 'Urgent bus body for KBX 123A' });

  page = (await supervisor.get(`/attendance?site=${site.id}&day=${SUNDAY}`)).text;
  assert.match(page, /Sunday opened for work by .*Urgent bus body for KBX 123A/);
  assert.match(page, /08:00–17:00, break 13:00–13:45, so 8\.25 hours/);
  assert.match(page, /name="row_hours" value="8\.25"/);
  assert.doesNotMatch(page, /Fill the empty ones from it/, 'Saturday’s statuses never copied onto a Sunday');
  await post(supervisor, '/attendance', { ...rows, action: 'confirm' });
  assert.ok(await db('attendance_confirmations').where({ site_id: site.id, day: SUNDAY }).first(), 'confirmed');
  assert.equal(Number((await db('attendance_days').where({ employee_id: amina, day: SUNDAY }).first()).paid_hours), 8.25);
  await post(supervisor, '/attendance/sunday', { site: site.id, day: SUNDAY, action: 'close' });
  assert.ok(await db('working_sundays').where({ site_id: site.id, day: SUNDAY }).first(), 'can’t close once worked');

  // The week after: Monday was confirmed above; the rest of the week nobody worked.
  const rest = ['2026-01-13', '2026-01-14', '2026-01-15', '2026-01-16', SATURDAY];
  await db('attendance_confirmations').insert(rest.map((d) => ({ site_id: site.id, day: d, confirmed_by: managerId })));
  const res = await post(manager, '/payroll', { week: MONDAY });
  const payroll = await db('payrolls').where({ week_start: MONDAY }).whereNull('site_id').first();
  assert.ok(payroll, res.headers.location);
  const slip = await db('payslips').where({ payroll_id: payroll.id, employee_id: amina }).first();
  assert.equal(Number(slip.hours), 18.25, 'Sunday 8.25 + Monday 10');
  assert.equal(Number(slip.net), 1900, 'a full Sunday pays a full day: 20 h × 100, less 100 for Monday');
  assert.equal(JSON.parse(slip.days_detail)[SUNDAY].hours, 8.25);
  const shown = (await manager.get(`/payroll/${payroll.id}`)).text;
  assert.match(shown, /11 Jan – 17 Jan 2026/, 'the week starts at the Sunday worked');
  assert.match(shown, />Sun</);
});
