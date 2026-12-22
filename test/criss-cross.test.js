import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { weekDays } from '../src/modules/payroll/service.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

// Staff criss-cross the sites: a day is marked where it was worked, and a person is paid once, through their home site.
// Two sites of its own (TSTATT and TSTAT2), so real staff are never on the days these tests mark.

const app = createApp();
let manager, supervisorA, supervisorB, managerId, siteA, siteB, leon, homeOnly;
const WEEK = '2026-02-02'; // a Monday, long past
const { days } = weekDays(WEEK);
const friday = days[4];

before(async () => {
  const [a] = await db('sites').insert({ code: 'TSTATT', name: 'Test Site A' });
  const [b] = await db('sites').insert({ code: 'TSTAT2', name: 'Test Site B' });
  siteA = await db('sites').where({ id: a }).first();
  siteB = await db('sites').where({ id: b }).first();
  manager = await loginAs(app, await makeUser(63, ['manager']));
  supervisorA = await loginAs(app, await makeUser(64, ['supervisor'], { siteIds: [siteA.id] }));
  supervisorB = await loginAs(app, await makeUser(74, ['supervisor'], { siteIds: [siteB.id] }));
  managerId = (await db('users').where({ phone: '+254700000063' }).first('id')).id;
  [leon] = await db('employees').insert({ number: 'EMP-T631', name: 'Test Crisscross Leon', site_id: siteB.id, hourly_rate: 100, created_by: managerId });
  [homeOnly] = await db('employees').insert({ number: 'EMP-T632', name: 'Test Stays Home', site_id: siteA.id, hourly_rate: 100, created_by: managerId });
  await db('employee_clock_ids').insert([{ clock_id: 'T631', employee_id: leon }, { clock_id: 'T632', employee_id: homeOnly }]);
  const [deviceA] = await db('clock_devices').insert({ name: 'TEST-CROSS-A', site_id: siteA.id });
  const [deviceB] = await db('clock_devices').insert({ name: 'TEST-CROSS-B', site_id: siteB.id });
  const [importId] = await db('attendance_imports').insert({ file_name: 'test', created_by: managerId });
  const punch = (clock_id, day, time, device_id) => ({ clock_id, day, time, device_id, import_id: importId });
  // Leon on Friday: first punch at Site A, last at Site B, a full day between the two.
  await db('attendance_punches').insert([
    punch('T631', friday, '07:30:00', deviceA), punch('T631', friday, '13:00:00', deviceA), punch('T631', friday, '13:45:00', deviceB), punch('T631', friday, '17:05:00', deviceB),
    punch('T632', friday, '07:30:00', deviceA), punch('T632', friday, '17:05:00', deviceA),
  ]);
});

after(async () => {
  await db('attendance_confirmations').whereIn('site_id', [siteA.id, siteB.id]).delete();
  await cleanup();
});

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/payroll')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const grid = (agent, site, day) => agent.get(`/attendance?site=${site.id}&day=${day}`).expect(200);
const save = (agent, site, day, rows, action = 'save') => post(agent, '/attendance', {
  site: site.id, day, action, row_employee: rows.map((r) => r[0]), row_status: rows.map((r) => r[1]), row_note: rows.map(() => ''), row_hours: rows.map((r) => r[2] ?? ''),
});

test('the day belongs to the site of the first punch; the other site sees it and can’t change it', async () => {
  const atA = (await grid(supervisorA, siteA, friday)).text;
  assert.match(atA, /Test Crisscross Leon/);
  assert.match(atA, new RegExp(`name="row_employee" value="${leon}"`), 'Site A marks him');
  assert.match(atA, />8\.83</, 'hours run across both machines, lunch excluded');

  const atB = (await grid(supervisorB, siteB, friday)).text;
  assert.match(atB, /Worked at Test Site A/);
  assert.doesNotMatch(atB, new RegExp(`name="row_employee" value="${leon}"`), 'nothing to post at his home site');

  // Even a form sent by hand can't move it.
  await save(supervisorB, siteB, friday, [[leon, 'absent']]);
  assert.equal(await db('attendance_days').where({ employee_id: leon, day: friday }).first(), undefined);
});

test('the site that worked him confirms; a saved day stays put; only one record per person per day', async () => {
  await save(supervisorA, siteA, friday, [[leon, 'present'], [homeOnly, 'present']], 'confirm');
  assert.ok(await db('attendance_confirmations').where({ site_id: siteA.id, day: friday }).first(), 'confirmed');
  await save(supervisorB, siteB, friday, [[leon, 'absent']]);
  const rows = await db('attendance_days').where({ employee_id: leon, day: friday });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].site_id, siteA.id);
  assert.equal(rows[0].status, 'present');
  assert.match((await grid(supervisorB, siteB, friday)).text, /Worked at Test Site A/);
});

test('he is paid once, on the company payroll, which waits for every site’s days', async () => {
  const others = days.filter((d) => d !== friday);
  // Leon's home site confirms its six days: he works there the other five.
  // No punches on those days: the supervisor types the paid hours (a full day: 10, Saturday 8.5).
  for (const day of others) await save(supervisorB, siteB, day, [[leon, 'present', day === days[5] ? '8.5' : '10']], 'confirm');
  await save(supervisorB, siteB, friday, [], 'confirm');
  for (const day of others) await save(supervisorA, siteA, day, [[homeOnly, 'off']], 'confirm');

  // Take back Site A's Friday: the payroll waits for it.
  await post(manager, '/attendance/reopen', { site: siteA.id, day: friday });
  let res = await post(manager, '/payroll', { week: WEEK });
  assert.match((await manager.get(res.headers.location)).text, new RegExp(`Not confirmed yet: Test Site A ${friday}`));
  assert.equal(await db('payrolls').where({ week_start: WEEK }).first(), undefined);
  const page = (await manager.get(`/payroll?week=${WEEK}`)).text;
  assert.match(page, /Test Site A/);
  assert.match(page, /Test Site B/);
  assert.match(page, /Every site’s days must be confirmed first \(1 not yet\)/);
  await save(supervisorA, siteA, friday, [[leon, 'present'], [homeOnly, 'present']], 'confirm');

  res = await post(manager, '/payroll', { week: WEEK });
  const payroll = await db('payrolls').where({ week_start: WEEK }).whereNull('site_id').first();
  assert.ok(payroll, 'one payroll for both sites');
  const slips = await db('payslips').where({ payroll_id: payroll.id }).select();
  assert.deepEqual(slips.map((x) => x.employee_id).sort(), [leon, homeOnly].sort(), 'both sites’ staff, Leon once');
  const slip = slips.find((x) => x.employee_id === leon);
  assert.equal(Number(slip.days), 6, 'five at home and Friday at Site A');
  assert.equal(Number(slip.hours), 57, '4 × 10, Saturday 8.5, and Friday 07:30–17:05 from 07:45 less the break: 8.5');
  assert.equal(Number(slip.net), 5850, 'Saturday’s 8.5 h pay a full day: 58.5 h × 100');
  assert.equal(JSON.parse(slip.days_detail)[friday].site, 'Test Site A');
  const shown = (await manager.get(`/payroll/${payroll.id}`)).text;
  assert.match(shown, /All sites/);
  assert.match(shown, /Test Site A/, 'Leon’s Friday says where');
});

test('once the payroll is approved, a day worked at either site can’t be reopened', async () => {
  const p = await db('payrolls').where({ week_start: WEEK }).whereNull('site_id').first();
  await post(supervisorB, `/payroll/${p.id}/check`);
  await post(manager, `/payroll/${p.id}/approve`);
  assert.equal((await db('payrolls').where({ id: p.id }).first()).status, 'approved');
  await post(manager, '/attendance/reopen', { site: siteA.id, day: friday });
  assert.ok(await db('attendance_confirmations').where({ site_id: siteA.id, day: friday }).first(), 'still confirmed');
});

test('someone already on a site payroll made before the company payroll stays there', async () => {
  const week = '2026-02-09';
  const [old] = await db('payrolls').insert({ number: 'PAY-T-CROSS', site_id: siteA.id, week_start: week, pay_day: '2026-02-14', prepared_by: managerId });
  await db('payslips').insert({ payroll_id: old, employee_id: homeOnly, days: 1, hours: 10, hourly_rate: 100, base: 1000, net: 1000, days_detail: '{}' });
  const mon = weekDays(week).days;
  await db('attendance_days').insert([{ employee_id: homeOnly, day: mon[0], site_id: siteA.id, status: 'present', paid_hours: 10 }, { employee_id: leon, day: mon[0], site_id: siteB.id, status: 'present', paid_hours: 10 }]);
  await db('attendance_confirmations').insert(mon.flatMap((day) => [siteA.id, siteB.id].map((site_id) => ({ site_id, day, confirmed_by: managerId }))));
  assert.match((await manager.get(`/payroll?week=${week}`)).text, /Made per site before the company payroll: .*PAY-T-CROSS/s);
  await post(manager, '/payroll', { week });
  const p = await db('payrolls').where({ week_start: week }).whereNull('site_id').first();
  assert.deepEqual(await db('payslips').where({ payroll_id: p.id }).pluck('employee_id'), [leon], 'not paid twice');
});

test('one site picker: opening another site’s day moves the app there, so the top bar and the page agree', async () => {
  await manager.get(`/attendance?site=${siteA.id}&day=${friday}`).expect(200);
  const page = (await manager.get(`/attendance?site=${siteB.id}&day=${friday}`).expect(200)).text;
  assert.match(page, /Now working at Test Site B\./);
  assert.doesNotMatch(page, /<select[^>]*name="site"/, 'no second site picker on the page');
  assert.match(page, /February 2026 · Test Site B<\/div>/, 'the date line names the site');
  const next = (await manager.get(`/attendance?day=${friday}`).expect(200)).text;
  assert.match(next, /<title>[^<]*<\/title>[\s\S]*Attendance · Test Site B/, 'the app stays at Site B');
  assert.doesNotMatch(next, /Now working at/, 'said once, when it moved');
});
