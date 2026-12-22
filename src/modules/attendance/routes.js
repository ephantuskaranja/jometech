import { Router } from 'express';
import multer from 'multer';
import { canAny } from '../../core/auth.js';
import { httpError } from '../../core/validate.js';
import { isDay, localDay } from '../../core/dates.js';
import * as attendance from './service.js';
import { FLAGS } from './day.js';
import { payRules, ARRIVAL } from './pay.js';
import { openSunday, closeSunday } from './sundays.js';
import { readPunchFile } from './read-punches.js';
import { listEmployees } from '../employees/service.js';

// Attendance: import the clock-in machines' export, link unknown clock IDs, and mark each site's day.

export const router = Router();
const manage = canAny('attendance.manage');
const reopen = canAny('payroll.manage', 'payroll.approve'); // managers and admins
export const canSetPayRules = (req) => req.user.can('payroll.manage') || req.user.can('system.settings');
const setsPay = (req) => req.user.can('payroll.manage') || req.user.can('payroll.approve'); // as on Employees
const canMoveMachines = (req) => req.user.can('payroll.manage') || req.user.can('system.settings');
const longDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * Where to go after an import, or after a step of it (sheet row 56): a machine without a site first, then
 * clock IDs to link, then the day to mark, at the user's own site if it punched there.
 */
function nextStep(req, status) {
  if (!status) return { go: '/attendance/import' };
  if (status.unsetMachines.length) return { go: '/attendance/import#machines', step: 'machines' };
  if (status.unknown) return { go: '/attendance/import#unknown', step: 'unknown' };
  const mine = status.days.filter((d) => req.user.sites.some((s) => s.id === d.site_id));
  const last = status.import.last_day;
  const pick = mine.find((d) => d.day === last && d.site_id === req.site?.id) ?? mine.findLast((d) => d.day === last) ?? mine.at(-1);
  return pick ? { go: `/attendance?site=${pick.site_id}&day=${pick.day}`, step: 'day', site_id: pick.site_id, day: pick.day } : { go: '/attendance/import' };
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } }).single('file');
const receiveFile = (req, res) => new Promise((resolve, reject) => upload(req, res, (err) => (err ? reject(err) : resolve(req.file))));

/** The site and day being looked at: ?site (one of the user's sites, else the current one) and ?day (not in the future). */
function choice(req, source = req.query) {
  const today = localDay();
  const site = req.user.sites.find((s) => s.id === Number(source.site)) ?? req.site;
  if (!site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  const day = isDay(String(source.day ?? '')) && source.day <= today ? source.day : today;
  return { site, day, today };
}

const shiftDay = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

router.get('/attendance', manage, async (req, res) => {
  const { site, day, today } = choice(req);
  // One site picker, the top bar's: a day of another site (from Payroll, or after an import) moves the app there,
  // so the top bar and the page agree. Someone whose site was fixed at login just looks.
  if (site.id !== req.site?.id && !req.session.siteLocked) {
    req.session.siteId = site.id;
    req.site = res.locals.site = site;
    res.locals.flash ??= { type: 'success', text: `Now working at ${site.name}.` };
  }
  const grid = await attendance.dayGrid(site.id, day);
  // Just saved this day: rows that weren't saved, and bring the next row needing input into view.
  const after = req.session.attendanceIssues;
  delete req.session.attendanceIssues;
  const justSaved = after && after.site === site.id && after.day === day;
  res.render('attendance/views/day', {
    title: 'Attendance', site, day, today, grid,
    prev: shiftDay(day, -1), next: day < today ? shiftDay(day, 1) : null,
    statuses: attendance.STATUSES, flags: FLAGS, rules: await payRules(), arrival: ARRIVAL,
    canSetRules: canSetPayRules(req),
    last: grid.confirmation || grid.sunday ? null : await attendance.lastDayBefore(site.id, day), // never Saturday's statuses onto a Sunday
    canReopen: req.user.can('payroll.manage') || req.user.can('payroll.approve'),
    issues: justSaved ? after.rows : {}, focusNext: Boolean(justSaved),
    unknown: (await attendance.unknownClockIds()).length,
  });
});

router.post('/attendance', manage, async (req, res) => {
  const { site, day } = choice(req, req.body);
  const list = (key) => [].concat(req.body[key] ?? []).map((v) => String(v ?? ''));
  const [ids, statuses, notes, hours] = ['row_employee', 'row_status', 'row_note', 'row_hours'].map(list);
  // Overtime is a tick per person (row_overtime_<id>), so an unticked box doesn't shift the other rows.
  const rows = ids.map((id, i) => ({ employee_id: Number(id), status: statuses[i] ?? '', note: (notes[i] ?? '').trim().slice(0, 255) || null, paid_hours: hours[i] ?? '', overtime: req.body[`row_overtime_${id}`] === '1' }));
  const confirm = req.body.action === 'confirm';
  try {
    const { saved, problems, confirmError } = await attendance.saveDay(site.id, day, rows, req, { confirm });
    const savedText = `Saved ${saved} ${saved === 1 ? 'person' : 'people'}.`;
    if (problems.length) {
      req.session.flash = { type: 'warning', text: `${savedText} Not saved: ${problems.map((p) => p.message).join(' ')}${confirm ? ' The day isn’t confirmed yet.' : ''}` };
    } else if (confirmError) {
      req.session.flash = { type: 'warning', text: `${savedText} ${confirmError}` };
    } else {
      req.session.flash = { type: 'success', text: confirm ? `${site.name}, ${res.locals.fmt.date(`${day}T12:00:00Z`)}: confirmed. It is now ready for payroll.` : `${savedText} Confirm the day when everyone is marked.` };
    }
    // Back on the page: the rows not saved keep what was typed, and the next row needing input is brought into view.
    req.session.attendanceIssues = { site: site.id, day, rows: Object.fromEntries(problems.map((p) => [p.employee_id, { value: p.value, message: p.message }])) };
  } catch (err) {
    if (!err.expose) throw err;
    req.session.flash = { type: 'warning', text: err.message };
  }
  res.redirect(`/attendance?site=${site.id}&day=${day}`);
});

// Sunday work (special occasions): a supervisor or manager opens the site's Sunday, with the reason; closed again
// only while nobody is marked as working it.
router.post('/attendance/sunday', manage, async (req, res) => {
  const { site, day } = choice(req, req.body);
  try {
    if (req.body.action === 'close') {
      await closeSunday(site.id, day, req);
      req.session.flash = { type: 'success', text: 'This Sunday is closed again: not a working day.' };
    } else {
      await openSunday(site.id, day, req.body.reason, req);
      req.session.flash = { type: 'success', text: 'Sunday opened for work. Mark it like any other day and confirm it; it is paid with next week’s payroll.' };
    }
  } catch (err) {
    if (!err.expose) throw err;
    req.session.flash = { type: 'warning', text: err.message };
  }
  res.redirect(`/attendance?site=${site.id}&day=${day}`);
});

router.post('/attendance/reopen', reopen, async (req, res) => {
  const { site, day } = choice(req, req.body);
  try {
    await attendance.reopenDay(site.id, day, req, { reason: req.body.reason });
    req.session.flash = { type: 'warning', text: 'Reopened: the day can be changed again. Confirm it when done.' };
  } catch (err) {
    if (!err.expose) throw err;
    req.session.flash = { type: 'warning', text: err.message };
  }
  res.redirect(`/attendance?site=${site.id}&day=${day}`);
});

// ---------- importing ----------

router.get('/attendance/import', manage, async (req, res) => {
  const imports = await attendance.recentImports();
  const status = imports[0] ? await attendance.importStatus(imports[0].id) : null;
  res.render('attendance/views/import', {
    title: 'Import attendance',
    status, next: nextStep(req, status), siteNames: new Map(req.user.sites.map((s) => [s.id, s.name])), longDay,
    imports,
    devices: await attendance.devices(),
    unknown: await attendance.unknownClockIds(),
    staff: await listEmployees({ siteIds: req.user.sites.map((s) => s.id) }),
    currentSiteId: req.site?.id ?? req.user.sites[0]?.id,
    sites: req.user.sites, canMoveMachines: canMoveMachines(req), canSetPay: setsPay(req),
  });
});

// Sent by the page with fetch (the CSRF token goes in a header, as the body is a file); answers with where to go next.
router.post('/attendance/import', manage, async (req, res) => {
  let file;
  try {
    file = await receiveFile(req, res);
  } catch (err) {
    req.session.flash = { type: 'warning', text: err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large (over 10 MB).' : 'The file didn’t come through. Try again.' };
    return res.json({ go: '/attendance/import' });
  }
  if (!file) {
    req.session.flash = { type: 'warning', text: 'Choose the file exported from the clock-in machine first.' };
    return res.json({ go: '/attendance/import' });
  }
  const { punches, skipped, error } = await readPunchFile(file.buffer, file.originalname);
  if (error || !punches.length) {
    req.session.flash = { type: 'warning', text: error ?? 'No punches were found in that file.' };
    return res.json({ go: '/attendance/import' });
  }
  const r = await attendance.importPunches({ punches, fileName: file.originalname }, req);
  const span = r.firstDay === r.lastDay ? longDay(r.firstDay) : `${longDay(r.firstDay)} to ${longDay(r.lastDay)}`;
  const status = await attendance.importStatus(r.id);
  const next = nextStep(req, status);
  const then = { machines: ' Next: say where each machine is.', unknown: ` Next: link ${status.unknown} clock ${status.unknown === 1 ? 'ID' : 'IDs'} to employees.`,
    day: ' Everyone without a punch is marked Absent: check the day and save it.' }[next.step] ?? '';
  req.session.flash = { type: 'success', text: `${r.added} new punches imported (${span}).${r.rows - r.added ? ` ${r.rows - r.added} were already in.` : ''}${skipped ? ` ${skipped} rows couldn’t be read.` : ''}${then}` };
  res.json({ go: next.go });
});

router.post('/attendance/clock-ids', manage, async (req, res) => {
  const list = (key) => [].concat(req.body[key] ?? []).map((v) => String(v ?? ''));
  const [ids, choices, names, siteIds, rates] = ['clock_id', 'choice', 'clock_name', 'site_id', 'hourly_rate'].map(list);
  const mySites = new Set(req.user.sites.map((s) => s.id));
  const withRate = setsPay(req);
  // A new person's hourly rate can be given here (by those who set pay), so 50 people don't need opening one by one.
  const rateOf = (v) => {
    const s = String(v ?? '').replace(/[,\s]/g, '');
    if (!withRate || s === '') return null;
    const n = Number(s);
    return n > 0 && n <= 100000 ? Math.round(n * 100) / 100 : NaN;
  };
  const picked = ids.map((clock_id, i) => ({ clock_id, choice: choices[i], name: names[i] || null, site_id: Number(siteIds[i]), hourly_rate: rateOf(rates[i]) }))
    .filter((c) => c.choice && (c.choice !== 'new' || mySites.has(c.site_id)));
  const badRate = picked.find((c) => Number.isNaN(c.hourly_rate));
  if (badRate) {
    req.session.flash = { type: 'warning', text: `Clock ID ${badRate.clock_id}: the hourly rate should be an amount such as 120. Nothing was saved.` };
    return res.redirect('/attendance/import#unknown');
  }
  if (!picked.length) {
    req.session.flash = { type: 'warning', text: 'Nothing chosen: pick an employee, or “Add as new”, for at least one clock ID.' };
    return res.redirect('/attendance/import#unknown');
  }
  const { linked, created, noRate } = await attendance.linkClockIds(picked, req, { withRate });
  const rest = created ? `, ${created} new ${created === 1 ? 'employee' : 'employees'} added.${noRate ? ` ${noRate} still ${noRate === 1 ? 'needs an hourly rate' : 'need an hourly rate'} (Employees) before payroll.` : ''} Add trades on the Employees page` : '';
  req.session.flash = { type: 'success', text: `${linked} clock ${linked === 1 ? 'ID' : 'IDs'} linked${rest}.` };
  res.redirect('/attendance/import#unknown');
});

// Supervisors set a new machine's site (one of their own sites); changing it later is for managers and admins.
router.post('/attendance/machines/:id', manage, async (req, res) => {
  const siteId = Number(req.body.site_id) || null;
  const canChange = canMoveMachines(req);
  if (siteId && !canChange && !req.user.sites.some((s) => s.id === siteId)) throw httpError(403, 'Choose one of your sites.');
  await attendance.setDeviceSite(Number(req.params.id), siteId, req, { canChange });
  req.session.flash = { type: 'success', text: 'Machine’s site saved. Its punches now count for that site.' };
  res.redirect('/attendance/import#machines');
});
