import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { httpError } from '../../core/validate.js';

// Running costs: the site's bills and expenses, entered by managers and admins as they are paid, each with its day.
// A month's entries together are shared across the site's jobs that month (service.js).

export const CATEGORIES = [
  { key: 'electricity', label: 'Electricity' },
  { key: 'rent', label: 'Rent' },
  { key: 'water', label: 'Water' },
  { key: 'internet', label: 'Internet & phone' },
  { key: 'fuel', label: 'Fuel & transport' },
  { key: 'vehicles', label: 'Vehicle maintenance' }, // our own vehicles: service, tyres, insurance (2026-12-15)
  { key: 'equipment', label: 'Equipment & repairs' },
  { key: 'other', label: 'Other' },
];
export const categoryLabel = (key) => CATEGORIES.find((c) => c.key === key)?.label ?? key;

/** Bills that come once a month: a second one in the same month is asked about, in case it is the same bill twice. */
const ONCE = ['rent', 'water', 'internet'];
/** Costs expected every month: the dashboard names those entered the month before but not last month. */
export const REGULAR = ['electricity', 'rent', 'water', 'internet', 'fuel'];

const kes = (n) => Number(n).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A month's running costs at a site: every entry, newest first, and the total of each cost that has any. */
export async function forMonth(siteId, month) {
  const rows = await db('running_costs as r').leftJoin('users as u', 'u.id', 'r.entered_by')
    .where({ 'r.site_id': siteId, 'r.month': month }).orderBy('r.spent_on', 'desc').orderBy('r.id', 'desc').select('r.*', 'u.name as entered_by_name');
  const entries = rows.map((r) => ({ ...r, amount: Number(r.amount), label: categoryLabel(r.category) }));
  const totals = CATEGORIES.map((c) => {
    const mine = entries.filter((e) => e.category === c.key);
    return { ...c, count: mine.length, amount: mine.reduce((n, e) => n + e.amount, 0) };
  }).filter((t) => t.count);
  return { entries, totals, total: entries.reduce((n, e) => n + e.amount, 0), entered: rows.length > 0 };
}

/** The month's total at a site, or null when nothing was entered for it. */
export async function monthTotal(q, siteId, month) {
  const row = await q('running_costs').where({ site_id: siteId, month }).count({ n: '*' }).sum({ total: 'amount' }).first();
  return Number(row.n) ? Number(row.total) : null;
}

/** One entry, with its site's name and who entered it. */
export async function getEntry(id) {
  const row = await db('running_costs as r').join('sites as s', 's.id', 'r.site_id').leftJoin('users as u', 'u.id', 'r.entered_by')
    .where('r.id', id).first('r.*', 's.name as site_name', 'u.name as entered_by_name');
  return row ? { ...row, amount: Number(row.amount) } : null;
}

/**
 * Why this entry may be one already made, or null: the same cost, day and amount, or a second rent, water
 * or internet bill in the month. @param {number|null} exceptId the entry being corrected
 */
export async function maybeTwice(siteId, { spent_on, category, amount }, exceptId = null) {
  const month = spent_on.slice(0, 7);
  const others = await db('running_costs').where({ site_id: siteId, month, category }).whereNot('id', exceptId ?? 0).orderBy('spent_on', 'desc').select('spent_on', 'amount');
  const day = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  if (others.some((o) => o.spent_on === spent_on && Number(o.amount) === amount)) return `${categoryLabel(category)} of KES ${kes(amount)} is already entered for ${day(spent_on)}.`;
  if (ONCE.includes(category) && others.length) return `${categoryLabel(category)} is already entered for ${monthLabel(month)}: KES ${kes(others[0].amount)} on ${day(others[0].spent_on)}.`;
  return null;
}

const described = (r) => ({ spent_on: r.spent_on, category: categoryLabel(r.category), amount: kes(r.amount), note: r.note });

/** Adds an entry (id null) or corrects one. The day decides the month it counts in. @returns {Promise<number>} its id */
export async function saveEntry(id, siteId, { spent_on, category, amount, note }, actor) {
  const row = { spent_on, month: spent_on.slice(0, 7), category, amount, note };
  return db.transaction(async (trx) => {
    if (!id) {
      const [newId] = await trx('running_costs').insert({ ...row, site_id: siteId, entered_by: actor.user.id });
      await audit(trx, actor, { entity: 'running_cost', id: newId, action: 'create', after: described(row) });
      return newId;
    }
    const before = await trx('running_costs').where({ id }).forUpdate().first();
    if (!before) throw httpError(404, 'That cost was deleted.');
    await trx('running_costs').where({ id }).update(row);
    await audit(trx, actor, { entity: 'running_cost', id, action: 'update', before: described(before), after: described(row) });
    return id;
  });
}

/** Deletes an entry. What it said stays in the site's history, at the foot of the Running costs page. */
export async function deleteEntry(id, actor) {
  await db.transaction(async (trx) => {
    const row = await trx('running_costs').where({ id }).forUpdate().first();
    if (!row) throw httpError(404, 'That cost was already deleted.');
    await trx('running_costs').where({ id }).delete();
    const d = described(row);
    await audit(trx, actor, { entity: 'running_costs', id: row.site_id, action: 'delete', summary: [d.spent_on, d.category, `KES ${d.amount}`, d.note].filter(Boolean).join(' · ') });
  });
}

/** Months as 'YYYY-MM'. */
export const isMonth = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
export function shiftMonth(month, by) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}
export const monthLabel = (month) => new Date(`${month}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
export const monthEnd = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

export function requireMonth(month) {
  if (!isMonth(month)) throw httpError(404, 'That month isn’t valid.');
  return month;
}
