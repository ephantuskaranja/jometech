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
  assert.match((await manager.get(res.headers.location)).text, new RegExp(`Not locked yet: Test Site A ${friday}`));
  assert.equal(await db('payrolls').where({ week_start: WEEK }).first(), undefined);
  const page = (await manager.get(`/payroll?week=${WEEK}`)).text;
  assert.match(page, /Test Site A/);
  assert.match(page, /Test Site B/);
  assert.match(page, /Every site’s days must be locked for payroll first \(1 not yet\)/);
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

test('admins and managers mark every site on one list, with a Site column; the app’s site doesn’t change', async () => {
  const page = (await manager.get(`/attendance?site=${siteB.id}&day=${friday}`).expect(200)).text;
  assert.match(page, /Attendance · All sites/);
  assert.doesNotMatch(page, /Now working at/, 'nothing moves');
  assert.match(page, /<th>Site<\/th>/);
  assert.match(page, new RegExp(`<option value="${siteB.id}">Test Site B \\(\\d+\\)</option>`), 'narrow it to one site');
  assert.match(page, new RegExp(`x-data="[^"]*only: '${siteB.id}'`), 'the site asked for (e.g. from Payroll) is picked');
  assert.match(page, /Save &amp; lock for payroll<small>Every site · can’t be edited unless reopened<\/small>/);
  assert.match(page, /Save for now<small>You can edit and save again<\/small>/);
  assert.match(page, /type="button" @click="askLock\(\)"><i class="bi bi-lock"><\/i><span>Save &amp; lock for payroll/, 'asks before locking');
  assert.match(page, /id="lock-day"[\s\S]*Save and lock for payroll\?[\s\S]*Everything on this page is saved, then the day is locked at every site: it goes to payroll and <strong>can’t be edited<\/strong> unless a manager reopens it, with a reason\.[\s\S]*name="action" value="confirm"><i class="bi bi-lock"><\/i>Save &amp; lock<\/button>/, 'in the app’s own modal, saying it saves too');
  for (const tab of ['All', 'To fill', 'To check', 'Present', 'Not in']) assert.match(page, new RegExp(`@click="tab = '[a-z]+'">${tab} \\(`), `${tab} tab`);
  assert.match(page, /data-tags="[a-z ]*"/, 'each row tagged for the tabs');
  assert.match(page, /data-paginate="on" x-effect="q; only; tab; bump;/, 'in pages, made from what the tabs and search leave');
  assert.equal((page.match(/name="row_employee"/g) ?? []).length, (page.match(/<tr data-row=/g) ?? []).length, 'every row is in the form, whatever page it is on');
  assert.match(page, /Not locked yet this week:/, 'the week’s other days still to confirm');
  const leonRow = page.slice(page.indexOf('Test Crisscross Leon'));
  assert.match(leonRow.slice(0, 2000), /Test Site A/, 'Leon on the site of his first punch');
  assert.equal((page.match(/>Test Crisscross Leon</g) ?? []).length, 1, 'each person once');
  const sup = (await supervisorA.get(`/attendance?day=${friday}`).expect(200)).text;
  assert.match(sup, /Attendance · Test Site A/, 'a supervisor still sees their own site');
  assert.doesNotMatch(sup, /<th>Site<\/th>/);
});

test('one list, every site: confirming waits for every site, then confirms them all; reopening reopens them all', async () => {
  const svc = await import('../src/modules/attendance/service.js');
  const thursday = '2026-02-19'; // a week the tests above don't use
  const actor = { user: { id: managerId, name: 'Test manager' }, ip: '127.0.0.1' };
  const sites = [siteA, siteB];
  const grid = await svc.allSitesGrid(sites, thursday);
  assert.deepEqual(grid.rows.map((r) => [r.name, r.site_name]).sort(), [['Test Crisscross Leon', 'Test Site B'], ['Test Stays Home', 'Test Site A']], 'each on their own site, once');
  const confirmedSites = () => db('attendance_confirmations').where({ day: thursday }).whereIn('site_id', [siteA.id, siteB.id]).pluck('site_id');

  let res = await svc.saveAllSites(sites, thursday, [{ employee_id: homeOnly, status: 'absent', note: null }], actor, { confirm: true });
  assert.equal(res.saved, 1, 'Site A saved');
  assert.match(res.confirmError, /Test Site B: Mark everyone before locking the day: Test Crisscross Leon/);
  assert.deepEqual(await confirmedSites(), [], 'none confirmed while one site isn’t ready');

  res = await svc.saveAllSites(sites, thursday, [{ employee_id: homeOnly, status: 'absent', note: null }, { employee_id: leon, status: 'present', note: null, paid_hours: '10' }], actor, { confirm: true });
  assert.equal(res.confirmError, null);
  assert.deepEqual((await confirmedSites()).sort(), [siteA.id, siteB.id].sort(), 'both confirmed at once');
  assert.equal((await db('attendance_days').where({ employee_id: leon, day: thursday }).first()).site_id, siteB.id, 'saved to his own site');
  assert.ok((await svc.allSitesGrid(sites, thursday)).confirmation, 'the list shows it confirmed');
  const waiting = await svc.unconfirmedThisWeek(sites, '2026-02-20', '2026-02-20');
  assert.deepEqual(waiting.map((w) => w.day), ['2026-02-16', '2026-02-17', '2026-02-18'], 'Thursday is done; Friday is the day open');
  assert.deepEqual(waiting[0].sites.sort(), ['Test Site A', 'Test Site B']);

  await svc.reopenAllSites(sites, thursday, actor);
  assert.deepEqual(await confirmedSites(), [], 'both reopened');
});

test('To check has actions: fill a missing punch, excuse a late arrival (with the reason), mark a row checked', async () => {
  const svc = await import('../src/modules/attendance/service.js');
  const MON2 = '2026-02-23';
  const actor = { user: { id: managerId, name: 'Test manager' }, ip: '127.0.0.1' };
  const device = (await db('clock_devices').where({ name: 'TEST-CROSS-A' }).first('id')).id;
  const importId = (await db('attendance_imports').where({ created_by: managerId }).first('id')).id;
  await db('attendance_punches').insert([
    { clock_id: 'T632', day: MON2, time: '07:55:00', device_id: device, import_id: importId }, // late: the deduction
    { clock_id: 'T632', day: MON2, time: '18:35:00', device_id: device, import_id: importId },
    { clock_id: 'T631', day: MON2, time: '08:40:00', device_id: device, import_id: importId }, // no evening punch
  ]);
  let grid = await svc.dayGrid(siteA.id, MON2);
  const late = grid.rows.find((r) => r.id === homeOnly);
  const noOut = grid.rows.find((r) => r.id === leon);
  assert.ok(late.pay.late_penalty > 0, 'late, with the deduction');
  assert.equal(noOut.summary.flag, 'no_out');
  assert.ok(noOut.fill_hours > 0 && noOut.fill_hours < grid.fullHours, `same as punches: from 08:40 to the end (${noOut.fill_hours} h)`);

  const page = (await supervisorA.get(`/attendance?day=${MON2}`).expect(200)).text;
  assert.match(page, />Excuse late</);
  assert.match(page, />Full day</);
  assert.match(page, new RegExp(`Same as punches \\(${noOut.fill_hours} h\\)`));
  assert.match(page, /Looks fine/);
  // A tap shows on the row at once (Checked · Undo), the bar counts unsaved changes, leaving asks first.
  assert.match(page, /x-show="!done" @click="looksFine\(/, 'Looks fine goes once tapped');
  assert.match(page, /x-show="done" x-cloak><i class="bi bi-check2"><\/i> Checked · <button[^>]*@click="undo\(/, 'Checked, with Undo, until Save');
  assert.match(page, /changes not saved/, 'the bar counts what isn’t saved');
  assert.match(page, /beforeunload/, 'leaving with unsaved changes asks first');
  assert.match(page, /@submit="saving = true"/, 'saving doesn’t ask');
  assert.match(page, /this\.looksFine\(id\); this\.reattn\(\); \}/, 'Full day clears the needs-input highlight at once');
  assert.match(page, /@change="recount\(\); reattn\(\)"/, 'typed hours or a status clear it too');

  let res = await svc.saveDay(siteA.id, MON2, [{ employee_id: homeOnly, status: 'present', note: null, excuse: true }], actor);
  assert.match(res.problems[0]?.message ?? '', /Say why Test Stays Home’s lateness is excused/, 'a reason is needed');
  res = await svc.saveDay(siteA.id, MON2, [
    { employee_id: homeOnly, status: 'present', note: 'Sent to buy paint', excuse: true },
    { employee_id: leon, status: 'present', note: null, paid_hours: String(noOut.fill_hours), checked: true },
  ], actor);
  assert.deepEqual(res.problems, []);
  const saved = await db('attendance_days').where({ employee_id: homeOnly, day: MON2 }).first();
  assert.deepEqual([Number(saved.late_penalty), Boolean(saved.late_excused), saved.late_excused_by], [0, true, managerId], 'no deduction; who excused it');
  const checked = await db('attendance_days').where({ employee_id: leon, day: MON2 }).first();
  assert.equal(checked.checked_by, managerId);
  grid = await svc.dayGrid(siteA.id, MON2);
  assert.ok(grid.rows.find((r) => r.id === leon).checked, 'off To check');
  const after = (await supervisorA.get(`/attendance?day=${MON2}`).expect(200)).text;
  assert.match(after, /Late: excused/);
  assert.match(after, new RegExp(`data-row="${leon}" data-tags="present"`), 'checked: no longer on To check');
});

test('To check → Pay full day: fewer hours worked, paid in full as agreed (with the reason); the worked hours stay beside it', async () => {
  const svc = await import('../src/modules/attendance/service.js');
  const TUE = '2026-02-24';
  const actor = { user: { id: managerId, name: 'Test manager' }, ip: '127.0.0.1' };
  const device = (await db('clock_devices').where({ name: 'TEST-CROSS-A' }).first('id')).id;
  const importId = (await db('attendance_imports').where({ created_by: managerId }).first('id')).id;
  await db('attendance_punches').insert([
    { clock_id: 'T632', day: TUE, time: '07:55:00', device_id: device, import_id: importId }, // late too: 100/- off
    { clock_id: 'T632', day: TUE, time: '15:00:00', device_id: device, import_id: importId }, // left early
  ]);
  let grid = await svc.dayGrid(siteA.id, TUE);
  const short = grid.rows.find((r) => r.id === homeOnly);
  assert.ok(short.pay.paid_hours < grid.fullHours, `from the punches: ${short.pay.paid_hours} h of ${grid.fullHours}`);
  const page = (await supervisorA.get(`/attendance?day=${TUE}`).expect(200)).text;
  assert.match(page, new RegExp(`name="row_fullday_${homeOnly}"`), 'offered on the short day');
  assert.match(page, new RegExp(`data-row="${homeOnly}" data-tags="[^"]*check`), 'on To check');

  let res = await svc.saveDay(siteA.id, TUE, [{ employee_id: homeOnly, status: 'present', note: null, full_day: true }], actor);
  assert.match(res.problems[0]?.message ?? '', /Say why Test Stays Home is paid a full day/, 'a reason is needed');
  res = await svc.saveDay(siteA.id, TUE, [{ employee_id: homeOnly, status: 'present', note: 'Agreed: hospital visit', full_day: true, paid_hours: '6' }], actor);
  assert.deepEqual(res.problems, []);
  const saved = await db('attendance_days').where({ employee_id: homeOnly, day: TUE }).first();
  assert.equal(Number(saved.paid_hours), grid.fullHours, 'the full day, whatever was typed');
  assert.deepEqual([Boolean(saved.full_day), saved.full_day_by], [true, managerId]);
  assert.ok(Number(saved.hours) < grid.fullHours, `the punches’ hours kept (${saved.hours} h)`);
  assert.ok(Number(saved.late_penalty) > 0, 'the late deduction stays unless excused too');
  grid = await svc.dayGrid(siteA.id, TUE);
  assert.ok(grid.rows.find((r) => r.id === homeOnly).full_day);
  const after = (await supervisorA.get(`/attendance?day=${TUE}`).expect(200)).text;
  assert.match(after, /Full day agreed/);
  assert.match(after, /worked \d+(\.\d+)? h/);
  await db('attendance_days').where({ day: TUE }).delete();
  await db('attendance_punches').where({ day: TUE }).delete();
});
