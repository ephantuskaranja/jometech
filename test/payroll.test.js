import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { weekStartOf, weekDays } from '../src/modules/payroll/service.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
let manager, supervisor, sales, managerId, hq, welder, painter, payrollId;
const WEEK = '2026-03-02'; // a Monday, long past
const { days, payDay } = weekDays(WEEK);

before(async () => {
  hq = await db('sites').where({ code: 'HQ' }).first();
  manager = await loginAs(app, await makeUser(68, ['manager']));
  supervisor = await loginAs(app, await makeUser(69, ['supervisor']));
  sales = await loginAs(app, await makeUser(70, ['sales']));
  managerId = (await db('users').where({ phone: '+254700000068' }).first('id')).id;
  [welder] = await db('employees').insert({ number: 'EMP-T681', name: 'Test Payroll Welder', site_id: hq.id, hourly_rate: 200, mpesa_phone: '+254700000681', created_by: managerId });
  [painter] = await db('employees').insert({ number: 'EMP-T682', name: 'Test Payroll Painter', site_id: hq.id, created_by: managerId }); // no rate yet
  // [status, paid hours, late penalty]. Wednesday: a half day saved before pay by the hour (no paid hours → 5 of 10).
  const week = {
    [welder]: [['present', 10, 0], ['present', 10, 100], ['half', null, 0], ['present', 10, 0], ['present', 7.5, 0], ['present', 8.5, 0]],
    [painter]: [['present', 10, 0], ['absent', null, 0], ['absent', null, 0], ['absent', null, 0], ['absent', null, 0], ['off', null, 0]],
  };
  for (const [employee_id, list] of Object.entries(week)) {
    await db('attendance_days').insert(list.map(([status, paid_hours, late_penalty], i) => ({ employee_id: Number(employee_id), day: days[i], site_id: hq.id, status, paid_hours, late_penalty })));
  }
  // Five of the six days confirmed: Saturday still open.
  await db('attendance_confirmations').insert(days.slice(0, 5).map((day) => ({ site_id: hq.id, day, confirmed_by: managerId })));
});
after(async () => {
  await db('attendance_confirmations').where({ site_id: hq.id }).whereIn('day', days).delete();
  await cleanup();
});

async function post(agent, url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/payroll')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}
const status = async () => (await db('payrolls').where({ id: payrollId }).first()).status;
const slip = (employee_id) => db('payslips').where({ payroll_id: payrollId, employee_id }).first();
const binary = (req) => req.buffer(true).parse((r, cb) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });

test('weeks run Monday to Saturday, paid on the Saturday', () => {
  assert.equal(weekStartOf('2026-03-04'), WEEK, 'a Wednesday');
  assert.equal(weekStartOf('2026-03-07'), WEEK, 'the Saturday');
  assert.equal(weekStartOf('2026-03-08'), WEEK, 'the Sunday belongs to the same Monday');
  assert.equal(weekStartOf(WEEK), WEEK);
  assert.equal(days.length, 6);
  assert.equal(payDay, '2026-03-07');
});

test('who can open payroll, and that every day must be confirmed first', async () => {
  await sales.get('/payroll').expect(403);
  await supervisor.get('/payroll').expect(200);
  assert.equal((await post(supervisor, '/payroll', { week: WEEK })).status, 403, 'supervisors don’t prepare');

  const res = await post(manager, '/payroll', { week: WEEK });
  assert.equal(res.status, 302);
  assert.match((await manager.get(res.headers.location)).text, new RegExp(`Not locked yet: ${hq.name} ${payDay}`), 'the site and its day still open');
  assert.equal(await db('payrolls').where({ week_start: WEEK }).first(), undefined);
});

test('prepared from confirmed attendance: paid hours × hourly rate less late penalties; the rate is copied', async () => {
  await db('attendance_confirmations').insert({ site_id: hq.id, day: days[5], confirmed_by: managerId });
  const res = await post(manager, '/payroll', { week: days[2] }); // any day of the week finds its Monday
  assert.equal(res.status, 302);
  payrollId = Number(res.headers.location.split('/')[2]);
  const p = await db('payrolls').where({ id: payrollId }).first();
  assert.equal(p.site_id, null, 'one payroll for the whole company');
  assert.match(p.number, /^PAY-2026-\d{4}$/);
  assert.equal(p.week_start, WEEK);
  assert.equal(p.pay_day, payDay);
  assert.equal(p.status, 'draft');

  const w = await slip(welder);
  assert.equal(Number(w.hours), 51, '10 + 10 + 5 (old half day) + 10 + 7.5 + 8.5');
  assert.equal(Number(w.hourly_rate), 200);
  assert.equal(Number(w.late_penalties), 100);
  assert.equal(Number(w.base), 10400, '51 h worked, Saturday’s 8.5 paid as a full 10: 52.5 h × 200, less 100 for Tuesday');
  assert.equal(Number(w.net), 10400);
  assert.deepEqual(JSON.parse(w.days_detail)[days[1]], { status: 'present', site: hq.name, hours: 10, late: 100 });
  assert.equal(JSON.parse(w.days_detail)[days[2]].hours, 5);
  assert.equal((await slip(painter)).hourly_rate, null);
  assert.equal(Number(p.total), 10400);

  assert.match((await post(manager, '/payroll', { week: WEEK })).headers.location, /\/payroll\?/, 'one payroll a week');
});

test('adjustments need a reason; supervisors see the days and no money, and check them', async () => {
  let res = await post(manager, `/payroll/${payrollId}/slips/${(await slip(welder)).id}/adjustments`, { direction: 'deduct', amount: '500', reason: '' });
  assert.equal(Number((await slip(welder)).adjustments), 0, 'no reason, not saved');
  await post(manager, `/payroll/${payrollId}/slips/${(await slip(welder)).id}/adjustments`, { direction: 'deduct', amount: '1,500', reason: 'Advance 3 Mar' });
  await post(manager, `/payroll/${payrollId}/slips/${(await slip(welder)).id}/adjustments`, { direction: 'add', amount: '300', reason: 'Sunday work' });
  let w = await slip(welder);
  assert.equal(Number(w.adjustments), -1200);
  assert.equal(Number(w.net), 9200);
  assert.equal(Number((await db('payrolls').where({ id: payrollId }).first()).total), 9200);

  const page = (await supervisor.get(`/payroll/${payrollId}`).expect(200)).text;
  assert.match(page, /Test Payroll Welder/);
  assert.match(page, />51</, 'the week’s hours');
  assert.match(page, />7\.5</, 'each day’s hours');
  assert.doesNotMatch(page, /200\.00|9,200|10,400|Late</, 'no money for supervisors');
  assert.doesNotMatch(page, /Advance 3 Mar/);
  assert.equal((await post(supervisor, `/payroll/${payrollId}/approve`)).status, 403);
  await supervisor.get(`/payroll/${payrollId}/register.xlsx`).expect(403);
  await supervisor.get(`/payroll/${payrollId}/register.pdf`).expect(403);
  assert.match((await manager.get(`/payroll/${payrollId}/register.pdf`).expect(409)).text, /The payroll PDF is ready once the payroll is approved/, 'no stamped PDF before approval');
  assert.doesNotMatch((await manager.get(`/payroll/${payrollId}`)).text, /Download PDF/);

  res = await post(supervisor, `/payroll/${payrollId}/check`);
  assert.equal(res.status, 302);
  assert.equal(await status(), 'checked');
});

test('approval needs everyone to have a rate; then it is locked', async () => {
  await post(manager, `/payroll/${payrollId}/approve`);
  assert.equal(await status(), 'checked', 'the painter has no rate');
  const shown = (await manager.get(`/payroll/${payrollId}`)).text;
  assert.match(shown, /Add an hourly rate first/);
  assert.match(shown, /200\.00\/h/);
  assert.match(shown, /−100\.00/, 'the late penalty');

  // Rate added, back to draft, worked out again: the adjustments stay.
  await db('employees').where({ id: painter }).update({ hourly_rate: 150 });
  await post(manager, `/payroll/${payrollId}/draft`);
  await post(manager, `/payroll/${payrollId}/recalculate`);
  assert.equal(Number((await slip(painter)).net), 1500);
  assert.equal(Number((await slip(welder)).net), 9200, 'adjustments kept');
  assert.equal(Number((await db('payrolls').where({ id: payrollId }).first()).total), 10700);

  await manager.get(`/payroll/${payrollId}/slips/${(await slip(welder)).id}.pdf`).expect(409);
  await post(supervisor, `/payroll/${payrollId}/check`);
  await post(manager, `/payroll/${payrollId}/approve`);
  assert.equal(await status(), 'approved');

  // Locked: no adjustments, no recalculating; a later rate change doesn't touch it.
  await post(manager, `/payroll/${payrollId}/slips/${(await slip(welder)).id}/adjustments`, { direction: 'add', amount: '100', reason: 'Too late' });
  assert.equal(Number((await slip(welder)).net), 9200);
  await post(manager, `/payroll/${payrollId}/recalculate`);
  await db('employees').where({ id: welder }).update({ hourly_rate: 999 });
  assert.equal(Number((await slip(welder)).hourly_rate), 200);

  // Nor can the attendance it came from be reopened.
  await post(manager, '/attendance/reopen', { site: hq.id, day: days[1] });
  assert.ok(await db('attendance_confirmations').where({ site_id: hq.id, day: days[1] }).first(), 'still confirmed');
  assert.match((await manager.get(`/attendance?site=${hq.id}&day=${days[1]}`)).text, /on approved payroll PAY-/);
});

test('payslips: a small PDF and an Excel file; the register; for managers only', async () => {
  const w = await slip(welder);
  await supervisor.get(`/payroll/${payrollId}/slips/${w.id}.pdf`).expect(403);
  const pdf = await binary(manager.get(`/payroll/${payrollId}/slips/${w.id}.pdf`)).expect(200);
  assert.match(pdf.headers['content-type'], /pdf/);
  assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
  assert.match(pdf.headers['content-disposition'], /Payslip 2026-03-02 - Test Payroll Welder\.pdf/);

  const xlsx = await binary(manager.get(`/payroll/${payrollId}/slips/${w.id}.xlsx`)).expect(200);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(xlsx.body);
  const cells = book.worksheets[0].getSheetValues().flat().map(String);
  assert.ok(cells.includes('Test Payroll Welder'));
  assert.ok(cells.includes('Advance 3 Mar'));
  assert.ok(cells.includes('9200'));
  assert.ok(cells.includes('10 h, late −100.00'), cells.join('|'));
  assert.ok(cells.includes('8.5 h (a full day)'), 'Saturday worked in full');
  assert.ok(cells.includes('51 h, paid as 52.5 h × KES 200.00, less late 100.00'));

  const reg = await binary(manager.get(`/payroll/${payrollId}/register.xlsx`)).expect(200);
  const regBook = new ExcelJS.Workbook();
  await regBook.xlsx.load(reg.body);
  const regCells = regBook.worksheets[0].getSheetValues().flat().map(String);
  assert.ok(regCells.includes('Test Payroll Painter'));
  assert.ok(regCells.includes('10700'), 'the total');
  const shown = (await manager.get(`/payroll/${payrollId}`)).text;
  assert.match(shown, /Send on WhatsApp/);
  assert.match(shown, new RegExp(`href="/payroll/${payrollId}/register\\.pdf"[^>]*>.*Download PDF`), 'approved: the payroll as a PDF too');
  const regPdf = await binary(manager.get(`/payroll/${payrollId}/register.pdf`)).expect(200);
  assert.equal(regPdf.body.subarray(0, 4).toString(), '%PDF');
  assert.match(regPdf.headers['content-disposition'], /Payroll .+\.pdf/);
  assert.doesNotMatch(regPdf.headers['content-disposition'], /not approved/);

  // Reports → Labour: the month's payrolls with the approved register to download, and each person's pay.
  const labour = (await manager.get('/reports/labour?month=2026-03').expect(200)).text;
  assert.match(labour, new RegExp(`/payroll/${payrollId}/register\\.pdf`));
  assert.match(labour, new RegExp(`/payroll/${payrollId}/register\\.xlsx`));
  assert.match(labour, /Wages by person \(approved payrolls\)/);
  assert.match(labour, /Test Payroll Welder[\s\S]*9,200\.00/);
});

test('paid one by one or all at once; then closed', async () => {
  await post(manager, `/payroll/${payrollId}/pay`, { slip: (await slip(welder)).id, method: 'mpesa', reference: 'TKX123' });
  const w = await slip(welder);
  assert.equal(w.paid_method, 'mpesa');
  assert.equal(w.paid_reference, 'TKX123');
  assert.equal(await status(), 'approved', 'the painter is still to be paid');

  await post(manager, `/payroll/${payrollId}/close`);
  assert.equal(await status(), 'approved', 'can’t close before everyone is paid');

  await post(manager, `/payroll/${payrollId}/pay`, { method: 'cash' });
  assert.equal((await slip(painter)).paid_method, 'cash');
  assert.equal((await slip(welder)).paid_method, 'mpesa', 'already paid: left alone');
  assert.equal(await status(), 'paid');

  await post(manager, `/payroll/${payrollId}/close`);
  assert.equal(await status(), 'closed');
  const list = (await manager.get('/payroll')).text;
  assert.match(list, /10,700\.00/);
  assert.doesNotMatch((await supervisor.get('/payroll')).text, /10,700/);
});

test('Staff is one menu item: Attendance · Payroll · Employees as tabs, lit on each', async () => {
  const menuLinks = (html) => [...html.matchAll(/class="jt-nav-link[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
  const activeLink = (html) => [...html.matchAll(/class="jt-nav-link active" href="([^"]+)"/g)].map((m) => m[1]);
  const tabs = (html) => [...html.matchAll(/<nav class="nav nav-tabs jt-tabs[^"]*" aria-label="Staff">[\s\S]*?<\/nav>/g)].map((m) => [...m[0].matchAll(/<span>([^<]+)<\/span>/g)].map((x) => x[1]));
  const home = (await supervisor.get('/').expect(200)).text;
  assert.ok(menuLinks(home).includes('/attendance'), 'Staff opens on Attendance for those who mark it');
  for (const old of ['/employees', '/payroll']) assert.ok(!menuLinks(home).includes(old), old);
  assert.match(home, /href="\/attendance"[^>]*>\s*<i[^>]*><\/i><span>Staff<\/span>/);
  for (const url of ['/attendance', '/payroll', '/employees']) {
    const html = (await manager.get(url).expect(200)).text;
    assert.deepEqual(tabs(html), [['Attendance', 'Payroll', 'Employees']], url);
    assert.deepEqual(activeLink(html), ['/attendance'], url);
  }
  assert.ok(!menuLinks((await sales.get('/').expect(200)).text).includes('/attendance'), 'not for sales');
});
