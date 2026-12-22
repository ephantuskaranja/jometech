import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { db } from '../src/core/db.js';
import { makeUser, cleanup } from './helpers.js';

// scripts/fill-week.mjs: a week's attendance repaired from the paid sheet (user, 2026-12-22). People with no punches
// are marked as the sheet paid them; a clock ID held by someone made from the punches moves to the real person,
// with their days; someone missing is added and filled from the punches. A preview saves nothing.

const run = promisify(execFile);
const WEEK = ['2027-03-08', '2027-03-09', '2027-03-10', '2027-03-11', '2027-03-12', '2027-03-13'];
const SUNDAY = '2027-03-07';
let dir, sheet, phone, hq, device, ids = {};

before(async () => {
  phone = await makeUser(77, ['admin']);
  hq = (await db('sites').where({ code: 'HQ' }).first('id')).id;
  const admin = await db('users').where({ phone: `+254${phone.slice(1)}` }).first('id');
  [device] = await db('clock_devices').insert({ name: 'TEST-FILLWEEK', site_id: hq });
  const add = async (number, name, rate) => (await db('employees').insert({ number, name, site_id: hq, hourly_rate: rate, created_by: admin.id }))[0];
  ids.office = await add('EMP-TFW1', 'Tfw Office Kiai', 160);
  ids.real = await add('EMP-TFW2', 'Tfw Irungu Wambui Real', 200);
  ids.dup = await add('EMP-TFW3', 'Tfw Irungu Machine', null);
  await db('employee_clock_ids').insert({ clock_id: 'TFW7', employee_id: ids.dup });
  const punch = (clock, day, time) => ({ clock_id: clock, clock_name: 'x', day, time, device_id: device });
  for (const d of [SUNDAY, ...WEEK]) await db('attendance_punches').insert([punch('TFW7', d, '07:40:00'), punch('TFW7', d, '13:01:00'), punch('TFW7', d, '13:40:00'), punch('TFW7', d, d === WEEK[5] ? '17:05:00' : '18:40:00')]);
  for (const d of WEEK.slice(0, 2)) await db('attendance_punches').insert([punch('TFW8', d, '07:30:00'), punch('TFW8', d, '18:31:00')]);
  for (const d of WEEK) await db('attendance_days').insert([
    { employee_id: ids.office, day: d, site_id: hq, status: 'absent', updated_by: admin.id },
    { employee_id: ids.real, day: d, site_id: hq, status: 'absent', updated_by: admin.id },
    { employee_id: ids.dup, day: d, site_id: hq, status: 'present', paid_hours: 10, updated_by: admin.id }]);
  const book = new ExcelJS.Workbook();
  const ws = book.addWorksheet('daily');
  ws.addRow(['THE WEEK']);
  ws.addRow(['S/NO', 'NAME', 'AMOUNT PAID', ...[SUNDAY, ...WEEK].map((d) => new Date(`${d}T00:00:00Z`)), 'TOTAL']);
  ws.addRow([1, 'TFW OFFICE KIAI', 1600, null, 1600, 1600, 1600, 800, 1600, 1600]);
  ws.addRow([2, 'TFW IRUNGU WAMBUI REAL', 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000]);
  ws.addRow([3, 'TFW NEW KAMUTI', 1600, null, 1600, 1600]);
  ws.addRow([null, 'TOTAL', 0]);
  dir = mkdtempSync(join(tmpdir(), 'fillweek-'));
  sheet = join(dir, 'paid.xlsx');
  await book.xlsx.writeFile(sheet);
});

after(async () => {
  const people = await db('employees').where('name', 'like', 'Tfw %').pluck('id');
  await db('attendance_days').whereIn('employee_id', people).delete();
  await db('employee_clock_ids').whereIn('employee_id', people).delete();
  await db('audit_log').where('entity', 'employee').whereIn('entity_id', people).delete();
  await db('employees').whereIn('id', people).delete();
  await db('attendance_punches').where({ device_id: device }).delete();
  await db('clock_devices').where({ id: device }).delete();
  await db('working_sundays').where({ day: SUNDAY }).delete();
  rmSync(dir, { recursive: true, force: true });
  await cleanup();
});

const script = (...extra) => run(process.execPath, ['scripts/fill-week.mjs', '--week', WEEK[0], '--sheet', sheet, '--link', 'TFW7=Tfw Irungu Wambui Real',
  '--add', 'Tfw New Kamuti|HQ|TFW8|1600', '--by', phone, ...extra], { env: process.env });
const day = (id, d) => db('attendance_days').where({ employee_id: id, day: d }).first();

test('a preview shows what would change and saves nothing', async () => {
  const { stdout } = await script();
  assert.match(stdout, /Clock ID TFW7 moved from Tfw Irungu Machine \(EMP-TFW3\) to Tfw Irungu Wambui Real/);
  assert.match(stdout, /Added Tfw New Kamuti/);
  assert.match(stdout, /Preview only: nothing saved/);
  assert.equal((await day(ids.office, WEEK[0])).status, 'absent');
  assert.equal(await db('employees').where({ name: 'Tfw New Kamuti' }).first('id'), undefined);
});

test('applied: no-punch days from the sheet, the clock ID and its days moved, the missing person added; Sunday only once opened', async () => {
  const { stdout } = await script('--open-sunday', 'Urgent order, on the paid sheet', '--apply');
  assert.match(stdout, /Done: saved/);
  assert.deepEqual([(await day(ids.office, WEEK[0])).status, Number((await day(ids.office, WEEK[0])).paid_hours)], ['present', 10], 'Absent corrected: a full day');
  assert.equal(Number((await day(ids.office, WEEK[3])).paid_hours), 5, '800 of a 1,600 wage: half the day');
  assert.equal(Number((await day(ids.office, WEEK[5])).paid_hours), 8.5, 'a full Saturday');
  assert.equal((await db('employee_clock_ids').where({ clock_id: 'TFW7' }).first()).employee_id, ids.real);
  assert.equal(Number((await day(ids.real, WEEK[1])).paid_hours), 10, 'filled from the punches now they count');
  assert.equal(Number((await day(ids.real, SUNDAY)).paid_hours), 8.25, 'the opened Sunday, from the punches (08:00–17:00 less the break)');
  assert.equal(await db('attendance_days').where({ employee_id: ids.dup }).first('id'), undefined, 'the duplicate’s days are gone: not paid twice');
  assert.equal(Boolean((await db('employees').where({ id: ids.dup }).first()).is_active), false, 'marked as left');
  const added = await db('employees').where({ name: 'Tfw New Kamuti' }).first();
  assert.equal(Number(added.hourly_rate), 160);
  assert.equal(Number((await day(added.id, WEEK[0])).paid_hours), 10);
  assert.ok(await db('working_sundays').where({ day: SUNDAY, site_id: hq }).first(), 'Sunday opened, to be confirmed on Attendance');
  assert.ok(await db('audit_log').where({ entity: 'attendance' }).where('summary', 'like', `${WEEK[0]}: Tfw Office Kiai%`).first(), 'in the history');
});
