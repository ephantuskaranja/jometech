import { Router } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { can } from '../../core/auth.js';
import { check, httpError, optionalAmount, optionalText } from '../../core/validate.js';
import { db } from '../../core/db.js';
import { history } from '../../core/audit.js';
import { fmt } from '../../core/format.js';
import { isDay, localDay } from '../../core/dates.js';
import { listSites } from '../sites/service.js';
import * as costing from './service.js';
import { makeShares } from './service.js';
import * as running from './running-costs.js';
import { placesPerSite } from '../trips/service.js';
import { guide } from './pricing.js';
import { getSetting, setSetting } from '../../core/settings.js';

// System → Closed days: the days the workshop didn't work (Christmas …). Left out of a job's work days.
// Running costs: entered per site as they are paid; a month's total is shared across its jobs by work days.
export const router = Router();
router.use('/admin/closed-days', can('system.settings'));

const daySchema = z.object({
  day: z.string().trim().refine(isDay, 'Choose the day'),
  site_id: z.string().trim().optional().transform((v) => (v ? Number(v) : null)),
  reason: z.string().trim().min(2, 'Say why it was closed, e.g. Christmas').max(100, 'Use 100 characters or fewer'),
});

async function render(res, { status = 200, values = { day: '', site_id: '', reason: '' }, errors = {} } = {}) {
  const list = await costing.listClosedDays();
  const today = localDay();
  res.status(status).render('costing/views/closed-days', {
    title: 'Closed days', values, errors, today,
    coming: list.filter((d) => d.day >= today).reverse(), past: list.filter((d) => d.day < today),
    sites: (await listSites()).filter((s) => s.is_active),
  });
}

router.get('/admin/closed-days', (req, res) => render(res));

router.post('/admin/closed-days', async (req, res) => {
  const { data, errors } = check(daySchema, req.body);
  if (errors) return render(res, { status: 422, values: req.body, errors });
  try {
    await costing.addClosedDay(data, req);
  } catch (err) {
    if (!err.field) throw err;
    return render(res, { status: 422, values: req.body, errors: { [err.field]: err.message } });
  }
  req.session.flash = { type: 'success', text: `${data.day} marked as closed. Jobs don’t count it as a work day.` };
  res.redirect('/admin/closed-days');
});

router.post('/admin/closed-days/:id/delete', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw httpError(404, 'That closed day doesn’t exist.');
  await costing.removeClosedDay(id, req);
  req.session.flash = { type: 'success', text: 'Closed day removed. Jobs count it as a work day again.' };
  res.redirect('/admin/closed-days');
});

// ---------- running costs: as many entries a month as there were payments (managers and admins) ----------

const seeCosts = can('costing.view');

const runningSchema = z.object({
  spent_on: z.string().trim().refine(isDay, 'Choose the day').refine((d) => !isDay(d) || d <= localDay(), 'That day hasn’t come yet'),
  category: z.string().refine((k) => running.CATEGORIES.some((c) => c.key === k), 'Choose the cost'),
  amount: optionalAmount().refine((n) => n > 0, 'Enter the amount'),
  note: optionalText(150),
}).refine((d) => d.category !== 'other' || d.note, { path: ['note'], message: 'Say what it was' });

async function renderRunning(req, res, month) {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  const [saved, share, entries] = await Promise.all([running.forMonth(req.site.id, month), makeShares().period('month', req.site.id, month),
    history('running_costs', req.site.id)]);
  const jobIds = [...share.jobs.keys()];
  const jobs = jobIds.length ? await db('jobs as j').join('customers as c', 'c.id', 'j.customer_id').whereIn('j.id', jobIds)
    .select('j.id', 'j.number', 'j.status', 'c.name as customer_name') : [];
  res.render('costing/views/running-costs', {
    title: `Running costs · ${running.monthLabel(month)}`, month, label: running.monthLabel(month),
    prev: running.shiftMonth(month, -1), next: running.shiftMonth(month, 1), thisMonth: localDay().slice(0, 7),
    saved, share, entries, site: req.site, places: await placesPerSite(`${month}-01`, running.monthEnd(month)),
    jobs: jobs.map((j) => ({ ...j, days: share.jobs.get(j.id) })).sort((a, b) => b.days - a.days),
  });
}

router.get('/costing/running-costs', seeCosts, async (req, res) => {
  const month = req.query.month ? running.requireMonth(String(req.query.month)) : localDay().slice(0, 7);
  await renderRunning(req, res, month);
});

async function loadEntry(req) {
  const id = Number(req.params.id);
  const entry = Number.isInteger(id) && id > 0 ? await running.getEntry(id) : null;
  if (!entry || !req.user.sites.some((s) => s.id === entry.site_id)) throw httpError(404, 'That cost doesn’t exist.');
  return entry;
}

async function renderEntry(req, res, { status = 200, entry = null, values, errors = {}, twice = null }) {
  res.status(status).render('costing/views/running-cost', {
    title: entry ? 'Running cost' : 'Add a cost', entry, values, errors, twice, categories: running.CATEGORIES, today: localDay(),
    siteName: entry?.site_name ?? req.site.name, backMonth: entry?.month ?? (isDay(values.spent_on) ? values.spent_on.slice(0, 7) : localDay().slice(0, 7)),
    entries: entry ? await history('running_cost', entry.id) : [],
  });
}

async function saveEntry(req, res, entry) {
  if (!entry && !req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  const values = { spent_on: '', category: '', amount: '', note: '', ...req.body };
  const { data, errors } = check(runningSchema, req.body);
  if (errors) return renderEntry(req, res, { status: 422, entry, values, errors });
  const siteId = entry?.site_id ?? req.site.id;
  // Looks like one already entered: ask once. `again` holds what the question was about, so changing it asks afresh.
  const key = [data.spent_on, data.category, data.amount].join('|');
  const same = entry && key === [entry.spent_on, entry.category, entry.amount].join('|'); // only the note changed
  const why = same || req.body.again === key ? null : await running.maybeTwice(siteId, data, entry?.id);
  if (why) return renderEntry(req, res, { status: 422, entry, values, twice: { why, key } });
  await running.saveEntry(entry?.id ?? null, siteId, data, req);
  const month = data.spent_on.slice(0, 7);
  req.session.flash = { type: 'success', text: `${running.categoryLabel(data.category)}, KES ${fmt.money(data.amount)}: ${entry ? 'saved' : 'added'}. It counts in ${running.monthLabel(month)} at ${entry?.site_name ?? req.site.name}.` };
  res.redirect(`/costing/running-costs?month=${month}`);
}

// Today is filled in; from a past month's page (or the dashboard's reminder), that month's last day.
router.get('/costing/running-costs/new', seeCosts, async (req, res) => {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  const today = localDay();
  const month = running.isMonth(String(req.query.month ?? '')) ? String(req.query.month) : today.slice(0, 7);
  await renderEntry(req, res, { values: { spent_on: month < today.slice(0, 7) ? running.monthEnd(month) : today, category: '', amount: '', note: '' } });
});
router.post('/costing/running-costs', seeCosts, (req, res) => saveEntry(req, res, null));

router.get('/costing/running-costs/:id', seeCosts, async (req, res) => {
  const entry = await loadEntry(req);
  await renderEntry(req, res, { entry, values: { ...entry, amount: fmt.money(entry.amount), note: entry.note ?? '' } });
});
router.post('/costing/running-costs/:id', seeCosts, async (req, res) => saveEntry(req, res, await loadEntry(req)));
router.post('/costing/running-costs/:id/delete', seeCosts, async (req, res) => {
  const entry = await loadEntry(req);
  await running.deleteEntry(entry.id, req);
  req.session.flash = { type: 'success', text: `${running.categoryLabel(entry.category)}, KES ${fmt.money(entry.amount)}: deleted.` };
  res.redirect(`/costing/running-costs?month=${entry.month}`);
});

// ---------- Reports → Job costing ----------

function reportChoice(req) {
  const month = req.query.month && running.isMonth(String(req.query.month)) ? String(req.query.month) : localDay().slice(0, 7);
  const site = req.user.sites.find((s) => s.id === Number(req.query.site)) ?? null;
  const tab = req.query.show === 'open' ? 'open' : 'completed';
  const qs = new URLSearchParams({ month, show: tab, ...(site ? { site: site.id } : {}) }).toString();
  return { month, site, tab, qs, siteIds: site ? [site.id] : req.user.sites.map((s) => s.id) };
}

router.get('/reports/job-costing', seeCosts, async (req, res) => {
  const { month, site, tab, qs, siteIds } = reportChoice(req);
  const { jobs, totals } = await costing.report({ month, siteIds, tab });
  res.render('costing/views/report', {
    title: 'Job costing', month, label: running.monthLabel(month), prev: running.shiftMonth(month, -1), next: running.shiftMonth(month, 1),
    thisMonth: localDay().slice(0, 7), site, sites: req.user.sites, tab, qs, jobs, totals, missingText,
    target: await getSetting('costing.target_margin'),
  });
});

router.get('/reports/job-costing.xlsx', seeCosts, async (req, res) => {
  const { month, site, tab, siteIds } = reportChoice(req);
  const { jobs, totals } = await costing.report({ month, siteIds, tab });
  const book = new ExcelJS.Workbook();
  const ws = book.addWorksheet('Job costing');
  const MONEY = '#,##0.00';
  ws.columns = [
    { header: 'Job', key: 'number', width: 16 }, { header: 'Customer', key: 'customer', width: 28 }, { header: 'Site', key: 'site', width: 14 },
    { header: 'Job type', key: 'type', width: 18 }, { header: 'Work days', key: 'days', width: 10 },
    { header: 'Price without VAT', key: 'price', width: 18, style: { numFmt: MONEY } }, { header: 'Materials', key: 'materials', width: 16, style: { numFmt: MONEY } },
    { header: 'Wages', key: 'wages', width: 14, style: { numFmt: MONEY } }, { header: 'Running costs', key: 'running', width: 16, style: { numFmt: MONEY } },
    { header: 'Net profit', key: 'net', width: 16, style: { numFmt: MONEY } }, { header: 'Margin %', key: 'margin', width: 10 },
    { header: 'Not counted yet', key: 'missing', width: 34 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const j of jobs) {
    const c = j.costing;
    ws.addRow({
      number: j.number, customer: j.customer_name, site: j.site_name, type: j.job_type_name ?? '', days: c.days?.days ?? 0,
      price: c.price?.exVat ?? null, materials: c.materials, wages: c.wages?.amount ?? 0, running: c.running?.amount ?? 0,
      net: c.price ? c.net : null, margin: c.netMargin, missing: missingText(c),
    });
  }
  const t = ws.addRow({ number: 'Total', price: totals.price, materials: totals.materials, wages: totals.wages, running: totals.running, net: totals.net, margin: totals.margin });
  t.font = { bold: true };
  res.attachment(`job-costing-${month}${tab === 'open' ? '-in-progress' : ''}${site ? `-${site.code}` : ''}.xlsx`);
  await book.xlsx.write(res);
  res.end();
});

/** What a job's figures don't include yet (no approved payroll, running costs not entered, no price). */
export function missingText(c) {
  return [
    !c.price && 'no price',
    c.wages?.missing.length && `payroll for ${c.wages.missing.length} week${c.wages.missing.length === 1 ? '' : 's'}`,
    c.running?.missing.length && `running costs for ${c.running.missing.map(running.monthLabel).join(', ')}`,
  ].filter(Boolean).join('; ');
}

// ---------- pricing advice (proformas) and System → Pricing ----------

router.get('/api/pricing-guide', seeCosts, async (req, res) => {
  const jobTypeId = Number(req.query.type) || null;
  res.json(await guide({ jobTypeId, q: String(req.query.q ?? '').slice(0, 80), siteIds: req.user.sites.map((s) => s.id) }));
});

// System → Settings (was Pricing): the target margin for pricing advice, and parts of the app switched on
// or off (Enquiries: off until Jome-Tech is ready for them, client meeting 2026-11-29).
const settingsValues = async () => ({ target_margin: await getSetting('costing.target_margin'), use_enquiries: (await getSetting('features.enquiries')) ? '1' : '' });

router.get(['/admin/settings', '/admin/pricing'], can('system.settings'), async (req, res) => {
  res.render('costing/views/pricing', { title: 'Settings', values: await settingsValues(), errors: {} });
});

router.post(['/admin/settings', '/admin/pricing'], can('system.settings'), async (req, res) => {
  const margin = Number(String(req.body.target_margin ?? '').replace('%', '').trim());
  if (!Number.isFinite(margin) || margin < 0 || margin > 90 || String(req.body.target_margin ?? '').trim() === '') {
    return res.status(422).render('costing/views/pricing', { title: 'Settings', values: req.body, errors: { target_margin: 'Use a margin from 0 to 90%' } });
  }
  await setSetting('costing.target_margin', Math.round(margin * 10) / 10, req);
  const enquiriesOn = ['1', 'on'].includes(req.body.use_enquiries);
  await setSetting('features.enquiries', enquiriesOn ? 1 : 0, req);
  req.session.flash = { type: 'success', text: `Settings saved. Target margin ${Math.round(margin * 10) / 10}%; Enquiries ${enquiriesOn ? 'in use' : 'hidden'}.` };
  res.redirect('/admin/settings');
});
