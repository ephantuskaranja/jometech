import { db } from '../../core/db.js';
import { localDay, dayStart } from '../../core/dates.js';

// The dashboard's charts (client meeting 2026-11-29, item 5). Each returns what the chart partials draw:
// columns (partials/chart-columns) or rows (partials/chart-rows). Figures are whole numbers or KES.

const DAY = 86_400_000;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const short = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const monthName = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A tidy top for the value axis, and the ticks under it (0, half, top). */
export function scale(max) {
  if (max <= 0) return { top: 1, ticks: [1, 0.5, 0] };
  const step = 10 ** Math.floor(Math.log10(max));
  const top = [1, 2, 2.5, 5, 10].map((m) => m * step).find((t) => t >= max);
  return { top, ticks: [top, top / 2, 0] };
}

/** For counts: no half-job tick. */
const wholeScale = (max) => { const s = scale(Math.max(max, 1)); return { top: s.top, ticks: s.ticks.filter(Number.isInteger) }; };

/** Jobs completed at a site in each of the last 8 weeks (Monday to Sunday), on time or late. */
export async function jobsByWeek(siteId, today = localDay()) {
  const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const first = addDays(today, -weekday - 7 * 7);
  const rows = await db('jobs').where({ site_id: siteId }).whereNotNull('completed_at').whereNot('status', 'cancelled')
    .where('completed_at', '>=', dayStart(first)).select('completed_at', 'due_on');
  const weeks = Array.from({ length: 8 }, (_, i) => ({ start: addDays(first, i * 7), onTime: 0, late: 0 }));
  for (const r of rows) {
    const day = localDay(new Date(r.completed_at));
    const i = Math.floor((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / (7 * DAY));
    if (!weeks[i]) continue;
    if (r.due_on && day > String(r.due_on).slice(0, 10)) weeks[i].late += 1; else weeks[i].onTime += 1;
  }
  const done = weeks.reduce((s, w) => s + w.onTime + w.late, 0);
  const late = weeks.reduce((s, w) => s + w.late, 0);
  return {
    stacked: true,
    series: [{ label: 'On time', slot: 1 }, { label: 'Late', slot: 2 }],
    ...wholeScale(Math.max(...weeks.map((w) => w.onTime + w.late))),
    columns: weeks.map((w) => ({
      label: short(w.start), total: w.onTime + w.late, values: [w.onTime, w.late], href: '/jobs?show=completed',
      tip: `Week of ${short(w.start)}: ${w.onTime} on time, ${w.late} late`,
    })),
    note: done ? `${plural(done, 'job')} completed, ${late} late (${Math.round((late / done) * 100)}%).` : 'No jobs completed in the last 8 weeks.',
  };
}

/** Active jobs at a site by where they are: not started, the next step to do, or all steps done. */
export async function jobsByStage(siteId) {
  const rows = await db('jobs as j').where('j.site_id', siteId).whereIn('j.status', ['open', 'in_progress'])
    .select('j.status', db('job_steps').where('job_id', db.ref('j.id')).where('status', 'pending').orderBy('sort_order').limit(1).select('name').as('step'));
  const counts = new Map();
  for (const r of rows) {
    const stage = r.status === 'open' ? 'Not started' : r.step ?? 'All steps done';
    counts.set(stage, (counts.get(stage) ?? 0) + 1);
  }
  let list = [...counts].sort((a, b) => b[1] - a[1]);
  if (list.length > 6) list = [...list.slice(0, 5), ['Other steps', list.slice(5).reduce((s, [, n]) => s + n, 0)]];
  const max = Math.max(1, ...list.map(([, n]) => n));
  return {
    rows: list.map(([label, n]) => ({ label, value: n, shown: String(n), pct: (n / max) * 100, href: '/jobs', tip: `${label}: ${plural(n, 'job')}` })),
    note: `${plural(rows.length, 'active job')}.`,
  };
}

/** Issued invoices (incl. VAT) and payments received, each of the last 6 months, company-wide. */
export async function moneyByMonth(today = localDay()) {
  const [y, m] = today.split('-').map(Number);
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - (5 - i), 1));
    return d.toISOString().slice(0, 7);
  });
  const from = `${months[0]}-01`;
  // One query: invoices and payments side by side.
  const [rows] = await db.raw(
    `SELECT 'inv' AS k, DATE_FORMAT(invoice_date, '%Y-%m') AS ym, SUM(total) AS v FROM invoices WHERE status = 'issued' AND invoice_date >= ? GROUP BY ym
     UNION ALL SELECT 'pay', DATE_FORMAT(paid_on, '%Y-%m'), SUM(amount) FROM payments WHERE voided_at IS NULL AND method <> 'credit' AND paid_on >= ? GROUP BY 2`, [from, from]);
  const by = (k) => Object.fromEntries(rows.filter((r) => r.k === k).map((r) => [r.ym, Number(r.v)]));
  const inv = by('inv'), pay = by('pay');
  const values = months.map((ym) => [inv[ym] ?? 0, pay[ym] ?? 0]);
  const { top, ticks } = scale(Math.max(...values.flat()) / 1e6);
  const kes = (v) => `KES ${Math.round(v).toLocaleString('en-KE')}`;
  return {
    stacked: false, unit: 'KES million',
    series: [{ label: 'Invoiced', slot: 1 }, { label: 'Paid', slot: 3 }],
    top, ticks: ticks.map((t) => Number(t.toFixed(2))),
    columns: months.map((ym, i) => ({
      label: monthName(ym), values: values[i].map((v) => v / 1e6), href: '/invoices',
      tip: `${monthName(ym)}: invoiced ${kes(values[i][0])}, paid ${kes(values[i][1])}`,
    })),
  };
}

/** What is on the racks, at average cost, by category; the sheets out at bending as a note. */
export async function stockByCategory() {
  // One query: each category's value, and the sheets out at bending as one more row.
  const [rows] = await db.raw(
    `SELECT c.name AS name, SUM(i.stock_value) AS v, 0 AS bending FROM items i JOIN item_categories c ON c.id = i.category_id WHERE i.stock_value > 0 GROUP BY c.id, c.name
     UNION ALL SELECT '', COALESCE(SUM(sheets_value), 0), 1 FROM bending_runs WHERE status = 'at_bending'`);
  let list = rows.filter((r) => !Number(r.bending)).map((r) => [r.name, Number(r.v)]).sort((a, b) => b[1] - a[1]);
  const atBending = Number(rows.find((r) => Number(r.bending))?.v ?? 0);
  if (list.length > 6) list = [...list.slice(0, 5), ['Other', list.slice(5).reduce((s, [, v]) => s + v, 0)]];
  const total = list.reduce((s, [, v]) => s + v, 0);
  const max = Math.max(1, ...list.map(([, v]) => v));
  const kes = (v) => Math.round(v).toLocaleString('en-KE');
  return {
    rows: list.map(([label, v]) => ({ label, value: v, shown: kes(v), pct: (v / max) * 100, href: '/inventory', tip: `${label}: KES ${kes(v)}` })),
    note: `Total KES ${kes(total)}${atBending ? `, plus KES ${kes(atBending)} of sheets out at bending` : ''}.`,
  };
}
