import { db } from '../../core/db.js';
import { fmt } from '../../core/format.js';
import { localDay } from '../../core/dates.js';
import { METHODS } from '../invoices/service.js';
import { vehicleLabel } from '../../core/vehicle-format.js';

// Reports → Sales, Stock value, Purchases and Labour. Each returns the same shape, shown by one page
// (views/table-report.ejs) and written by one Excel writer (routes):
//
//   { kpis: [{ label, value, foot }], tables: [{ title, columns: [{ key, label, type }], rows, total }], note }
//   type: 'money' | 'qty' | 'text' (default) | 'date' | 'link' (row[key] = { text, href })
//         | 'files' (row[key] = [{ text, href, icon }], downloads; left out of the Excel)
//
// Sales, purchases and labour are for a month; stock value is as of now. All for one site or all of
// the person's sites.

const round = (n) => Math.round(n * 100) / 100;
const sum = (rows, key) => round(rows.reduce((n, r) => n + Number(r[key] ?? 0), 0));
export const monthEnd = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
const range = (month) => ({ from: `${month}-01`, to: monthEnd(month) });

// ---------- sales: invoiced, received, still owed ----------

export async function sales({ month, siteIds }) {
  const { from, to } = range(month);
  const paid = db('payments').whereRaw('payments.job_id = i.job_id').whereNull('voided_at').select(db.raw('COALESCE(SUM(amount), 0)'));
  const invoices = (await db('invoices as i').join('customers as c', 'c.id', 'i.customer_id').join('jobs as j', 'j.id', 'i.job_id')
    .where('i.status', 'issued').whereBetween('i.invoice_date', [from, to]).whereIn('i.site_id', siteIds)
    .orderBy('i.invoice_date').orderBy('i.id')
    .select('i.id', 'i.number', 'i.invoice_date', 'i.total', 'c.id as customer_id', 'c.name as customer_name', 'j.number as job_number', paid.as('paid')))
    .map((i) => ({ ...i, total: Number(i.total), paid: Math.min(Number(i.paid), Number(i.total)), owed: round(Math.max(Number(i.total) - Number(i.paid), 0)) }));
  const received = await db('payments as p').join('jobs as j', 'j.id', 'p.job_id').whereNull('p.voided_at').whereNot('p.method', 'credit').whereBetween('p.paid_on', [from, to]).whereIn('j.site_id', siteIds)
    .groupBy('p.method').select('p.method', db.raw('SUM(p.amount) AS amount'), db.raw('COUNT(*) AS n'));

  const byCustomer = new Map();
  for (const i of invoices) {
    const c = byCustomer.get(i.customer_id) ?? { customer: { text: i.customer_name, href: `/customers/${i.customer_id}` }, invoices: 0, total: 0, paid: 0, owed: 0 };
    Object.assign(c, { invoices: c.invoices + 1, total: round(c.total + i.total), paid: round(c.paid + i.paid), owed: round(c.owed + i.owed) });
    byCustomer.set(i.customer_id, c);
  }
  const customers = [...byCustomer.values()].sort((a, b) => b.total - a.total);
  const receivedTotal = round(received.reduce((n, r) => n + Number(r.amount), 0));
  return {
    kpis: [
      { label: 'Invoiced', value: `KES ${fmt.money(sum(invoices, 'total'))}`, foot: `${invoices.length} invoice${invoices.length === 1 ? '' : 's'} issued` },
      { label: 'Received in the month', value: `KES ${fmt.money(receivedTotal)}`, foot: received.map((r) => `${METHODS[r.method] ?? r.method} ${fmt.money(r.amount)}`).join(' · ') || 'no payments' },
      { label: 'Still owed on these', value: `KES ${fmt.money(sum(invoices, 'owed'))}`, foot: `${invoices.filter((i) => i.owed > 0).length} not fully paid`, tone: sum(invoices, 'owed') > 0 ? 'warn' : null },
      { label: 'Customers', value: customers.length, foot: 'invoiced in the month' },
    ],
    tables: [
      { title: 'By customer', columns: [{ key: 'customer', label: 'Customer', type: 'link' }, { key: 'invoices', label: 'Invoices', type: 'qty' }, { key: 'total', label: 'Invoiced', type: 'money' }, { key: 'paid', label: 'Paid', type: 'money' }, { key: 'owed', label: 'Owed', type: 'money' }],
        rows: customers, total: { customer: 'Total', invoices: invoices.length, total: sum(invoices, 'total'), paid: sum(invoices, 'paid'), owed: sum(invoices, 'owed') } },
      { title: 'Invoices issued', columns: [{ key: 'number', label: 'Invoice', type: 'link' }, { key: 'invoice_date', label: 'Date', type: 'date' }, { key: 'customer', label: 'Customer' }, { key: 'job_number', label: 'Job' }, { key: 'total', label: 'Total', type: 'money' }, { key: 'paid', label: 'Paid', type: 'money' }, { key: 'owed', label: 'Owed', type: 'money' }],
        rows: invoices.map((i) => ({ ...i, number: { text: i.number, href: `/invoices/${i.id}` }, customer: i.customer_name })), total: { number: 'Total', total: sum(invoices, 'total'), paid: sum(invoices, 'paid'), owed: sum(invoices, 'owed') } },
    ],
    note: 'Invoices issued in the month (prices include VAT); paid and owed as of today. “Received in the month” is every payment dated in the month, whichever invoice it was for.',
  };
}

// ---------- stock value: what is on the racks now ----------

/**
 * Stock builds still waiting for a buyer (sheet row 58): bodies built for stock, with what has gone into
 * them from the stores so far (net of returns). Ready = the job is complete.
 */
export async function stockBuilds(siteIds, today = localDay()) {
  const materials = db('material_issue_lines as l').join('material_issues as m', 'm.id', 'l.issue_id')
    .whereRaw('m.job_id = j.id').select(db.raw('COALESCE(SUM(l.value - l.returned_value), 0) - (SELECT COALESCE(SUM(o.value), 0) FROM offcuts o WHERE o.from_job_id = j.id) + (SELECT COALESCE(SUM(CASE WHEN br.status = ? THEN br.parts_value ELSE br.sheets_value END), 0) FROM bending_runs br WHERE br.job_id = j.id AND br.status <> ?)', ['returned', 'cancelled']));
  const rows = await db('jobs as j').join('customers as c', 'c.id', 'j.customer_id').join('sites as s', 's.id', 'j.site_id')
    .leftJoin('vehicles as v', 'v.id', 'j.vehicle_id')
    .where({ 'j.stock_build': true, 'c.is_stock': true }).whereNot('j.status', 'cancelled').whereIn('j.site_id', siteIds)
    .orderBy('j.created_at').orderBy('j.id')
    .select('j.id', 'j.number', 'j.status', 'j.created_at', 'j.completed_at', 'j.vehicle_description', 's.name as site_name', 'v.reg_no', 'v.chassis_no', 'v.temp_tag', 'v.make', 'v.model',
      materials.as('materials'),
      db('job_lines').where('job_id', db.ref('j.id')).orderBy('sort_order').limit(1).select('description').as('work'));
  return rows.map((j) => ({
    job: { text: j.number, href: `/jobs/${j.id}` },
    vehicle: [j.reg_no || j.chassis_no || j.temp_tag ? vehicleLabel(j) : null, [j.make, j.model].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || j.vehicle_description || '—',
    work: j.work ?? '', site: j.site_name,
    state: j.status === 'completed' ? 'Ready' : 'Being built',
    started: localDay(j.created_at),
    days: Math.max(0, Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${localDay(j.created_at)}T12:00:00Z`)) / 86400000)),
    materials: round(Number(j.materials ?? 0)),
  }));
}

export async function stock({ siteIds }) {
  const rows = (await db('stock_balances as b').join('items as i', 'i.id', 'b.item_id').join('sites as s', 's.id', 'b.site_id')
    .leftJoin('item_categories as c', 'c.id', 'i.category_id')
    .whereIn('b.site_id', siteIds).where('b.quantity', '>', 0)
    .orderBy('c.sort_order').orderBy('i.name').orderBy('s.name').orderBy('b.area_sq_ft', 'desc')
    .select('i.id', 'i.name', 'i.unit', 'i.priced_by', 'i.avg_cost', 'i.on_hand_qty', 'i.reorder_level', 'b.quantity', 'b.length', 'b.width', 'b.size_unit', 'b.area_sq_ft',
      's.name as site_name', 'c.name as category'))
    .map((r) => {
      const qty = r.area_sq_ft === null ? Number(r.quantity) : Number(r.quantity) * Number(r.area_sq_ft);
      const low = r.reorder_level !== null && Number(r.on_hand_qty) <= Number(r.reorder_level);
      return {
        item: { text: r.name, href: `/items/${r.id}` }, category: r.category ?? 'No category', site: r.site_name,
        size: r.size_unit ? `${Number(r.quantity)} × ${Number(r.length)} × ${Number(r.width)} ${r.size_unit}` : '',
        qty: Math.round(qty * 1000) / 1000, unit: r.unit, cost: Number(r.avg_cost ?? 0), value: round(qty * Number(r.avg_cost ?? 0)), low: low ? 'Low' : '',
      };
    });
  const byCategory = new Map();
  for (const r of rows) {
    const k = `${r.category}|${r.site}`;
    const c = byCategory.get(k) ?? { category: r.category, site: r.site, lines: 0, value: 0 };
    Object.assign(c, { lines: c.lines + 1, value: round(c.value + r.value) });
    byCategory.set(k, c);
  }
  const lowItems = new Set(rows.filter((r) => r.low).map((r) => r.item.text));
  const builds = await stockBuilds(siteIds);
  const ready = builds.filter((b) => b.state === 'Ready').length;
  // Offcuts in stock (already counted in the stock value above) and sheets out at bending (not in it).
  const offcutsIn = (await db('offcuts as o').join('items as i', 'i.id', 'o.item_id').join('sites as s', 's.id', 'o.site_id')
    .leftJoin('jobs as fj', 'fj.id', 'o.from_job_id').leftJoin('bending_runs as br', 'br.id', 'o.bending_run_id')
    .whereIn('o.site_id', siteIds).where('o.status', 'in_stock').orderBy('o.id', 'desc')
    .select('o.number', 'o.length', 'o.width', 'o.size_unit', 'o.area_sq_ft', 'o.value', 'o.source', 'o.from_job_id', 'o.bending_run_id', 'o.coming_from', 'i.name as plate', 's.name as site_name',
      'fj.number as job_number', 'br.number as run_number'))
    .map((o) => ({
      number: { text: o.number, href: `/inventory/offcuts?q=${o.number}&show=all` }, plate: o.plate, size: `${Number(o.length)} × ${Number(o.width)} ${o.size_unit}`, site: o.site_name,
      area: Number(o.area_sq_ft), value: Number(o.value), from: cameFrom(o),
    }));
  const atBending = (await db('bending_runs as r').join('sites as s', 's.id', 'r.site_id').leftJoin('jobs as j', 'j.id', 'r.job_id')
    .whereIn('r.site_id', siteIds).where('r.status', 'at_bending').orderBy('r.sent_at')
    .select('r.id', 'r.number', 'r.bender', 'r.sent_at', 'r.sheets_value', 'r.job_id', 'j.number as job_number', 's.name as site_name'))
    .map((r) => ({ run: { text: r.number, href: `/inventory/bending/${r.id}` }, for: r.job_id ? r.job_number : 'Stock', bender: r.bender, site: r.site_name, sent: localDay(r.sent_at), value: Number(r.sheets_value) }));
  return {
    kpis: [
      { label: 'Stock value', value: `KES ${fmt.money(sum(rows, 'value'))}`, foot: 'at average cost, excluding VAT' },
      { label: 'Items in stock', value: new Set(rows.map((r) => r.item.text)).size, foot: `${rows.length} line${rows.length === 1 ? '' : 's'} by site and size` },
      { label: 'Low stock', value: lowItems.size, foot: 'at or below the reorder level', tone: lowItems.size ? 'warn' : null },
      { label: 'Offcuts in stock', value: offcutsIn.length, foot: offcutsIn.length ? `KES ${fmt.money(sum(offcutsIn, 'value'))}, ${fmt.qty(sum(offcutsIn, 'area'))} sq ft (in the value above)` : 'none' },
      { label: 'At bending', value: atBending.length, foot: atBending.length ? `sheets worth KES ${fmt.money(sum(atBending, 'value'))} out (not in the value above)` : 'nothing out', tone: atBending.length ? 'warn' : null },
      { label: 'Stock builds', value: builds.length, foot: builds.length ? `${ready} ready, ${builds.length - ready} being built; materials KES ${fmt.money(sum(builds, 'materials'))}` : 'none waiting for a buyer' },
    ],
    tables: [
      { title: 'Offcuts in stock', columns: [{ key: 'number', label: 'Offcut', type: 'link' }, { key: 'plate', label: 'Plate' }, { key: 'size', label: 'Size' }, { key: 'site', label: 'Site' },
        { key: 'area', label: 'Sq ft', type: 'qty' }, { key: 'value', label: 'Value', type: 'money' }, { key: 'from', label: 'Came from', type: 'link' }],
        rows: offcutsIn, total: offcutsIn.length ? { number: 'Total', area: sum(offcutsIn, 'area'), value: sum(offcutsIn, 'value') } : null },
      { title: 'Sheets at bending', columns: [{ key: 'run', label: 'Run', type: 'link' }, { key: 'for', label: 'For' }, { key: 'bender', label: 'Bender' }, { key: 'site', label: 'Site' },
        { key: 'sent', label: 'Sent', type: 'date' }, { key: 'value', label: 'Sheets', type: 'money' }],
        rows: atBending, total: atBending.length ? { run: 'Total', value: sum(atBending, 'value') } : null },
      { title: 'Stock builds awaiting a customer', columns: [{ key: 'job', label: 'Job', type: 'link' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'work', label: 'Work' }, { key: 'site', label: 'Site' },
        { key: 'state', label: 'State' }, { key: 'started', label: 'Started', type: 'date' }, { key: 'days', label: 'Days', type: 'qty' }, { key: 'materials', label: 'Materials so far', type: 'money' }],
        rows: builds, total: builds.length ? { job: 'Total', materials: sum(builds, 'materials') } : null },
      { title: 'By category', columns: [{ key: 'category', label: 'Category' }, { key: 'site', label: 'Site' }, { key: 'lines', label: 'Lines', type: 'qty' }, { key: 'value', label: 'Value', type: 'money' }],
        rows: [...byCategory.values()], total: { category: 'Total', lines: rows.length, value: sum(rows, 'value') } },
      { title: 'Items', columns: [{ key: 'item', label: 'Item', type: 'link' }, { key: 'site', label: 'Site' }, { key: 'size', label: 'Sheets' }, { key: 'qty', label: 'Quantity', type: 'qty' }, { key: 'unit', label: 'Unit' },
        { key: 'cost', label: 'Average cost', type: 'money' }, { key: 'value', label: 'Value', type: 'money' }, { key: 'low', label: '' }],
        rows, total: { item: 'Total', value: sum(rows, 'value') } },
    ],
    note: `As of ${fmt.dateTime(new Date())}. Value = quantity × the item’s average cost (one average across all sites, transport included, VAT excluded). Plates are counted in sq ft. Stock builds: bodies built for stock with no buyer yet; their materials are no longer in the stock value above.`,
  };
}

// ---------- purchases: goods received, by supplier ----------

export async function purchases({ month, siteIds }) {
  const { from, to } = range(month);
  const receipts = (await db('goods_receipts as g').join('purchase_orders as o', 'o.id', 'g.order_id').join('suppliers as s', 's.id', 'o.supplier_id').join('sites as site', 'site.id', 'g.site_id')
    .whereNull('g.reversed_at').whereBetween('g.received_on', [from, to]).whereIn('g.site_id', siteIds)
    .orderBy('g.received_on').orderBy('g.id')
    .select('g.id', 'g.number', 'g.received_on', 'g.goods_total', 'g.transport_cost', 'g.invoice_ref', 'o.number as order_number', 's.id as supplier_id', 's.name as supplier_name', 'site.name as site_name'))
    .map((g) => ({ ...g, goods: Number(g.goods_total), transport: Number(g.transport_cost), total: round(Number(g.goods_total) + Number(g.transport_cost)) }));
  const bySupplier = new Map();
  for (const g of receipts) {
    const s = bySupplier.get(g.supplier_id) ?? { supplier: { text: g.supplier_name, href: `/suppliers/${g.supplier_id}` }, deliveries: 0, goods: 0, transport: 0, total: 0 };
    Object.assign(s, { deliveries: s.deliveries + 1, goods: round(s.goods + g.goods), transport: round(s.transport + g.transport), total: round(s.total + g.total) });
    bySupplier.set(g.supplier_id, s);
  }
  return {
    kpis: [
      { label: 'Bought', value: `KES ${fmt.money(sum(receipts, 'total'))}`, foot: 'goods and transport, excluding VAT' },
      { label: 'Goods', value: `KES ${fmt.money(sum(receipts, 'goods'))}`, foot: `${receipts.length} deliver${receipts.length === 1 ? 'y' : 'ies'} received` },
      { label: 'Transport', value: `KES ${fmt.money(sum(receipts, 'transport'))}`, foot: 'shared into item costs' },
      { label: 'Suppliers', value: bySupplier.size, foot: 'delivered in the month' },
    ],
    tables: [
      { title: 'By supplier', columns: [{ key: 'supplier', label: 'Supplier', type: 'link' }, { key: 'deliveries', label: 'Deliveries', type: 'qty' }, { key: 'goods', label: 'Goods', type: 'money' }, { key: 'transport', label: 'Transport', type: 'money' }, { key: 'total', label: 'Total', type: 'money' }],
        rows: [...bySupplier.values()].sort((a, b) => b.total - a.total), total: { supplier: 'Total', deliveries: receipts.length, goods: sum(receipts, 'goods'), transport: sum(receipts, 'transport'), total: sum(receipts, 'total') } },
      { title: 'Goods received', columns: [{ key: 'number', label: 'Received', type: 'link' }, { key: 'received_on', label: 'Date', type: 'date' }, { key: 'supplier', label: 'Supplier' }, { key: 'order_number', label: 'Order' }, { key: 'site_name', label: 'Site' },
        { key: 'invoice_ref', label: 'Their receipt' }, { key: 'goods', label: 'Goods', type: 'money' }, { key: 'transport', label: 'Transport', type: 'money' }, { key: 'total', label: 'Total', type: 'money' }],
        rows: receipts.map((g) => ({ ...g, number: { text: g.number, href: `/goods-received/${g.id}` }, supplier: g.supplier_name })), total: { number: 'Total', goods: sum(receipts, 'goods'), transport: sum(receipts, 'transport'), total: sum(receipts, 'total') } },
    ],
    note: 'Goods received in the month at what they cost (from the supplier’s receipt, excluding VAT); deliveries taken back are left out.',
  };
}

// ---------- labour: attendance and wages ----------

export async function labour({ month, siteIds, user }) {
  const { from, to } = range(month);
  const payrolls = (await db('payrolls as p').leftJoin('sites as s', 's.id', 'p.site_id').where((w) => w.whereIn('p.site_id', siteIds).orWhereNull('p.site_id')).whereBetween('p.pay_day', [from, to])
    .orderBy('p.week_start').orderBy('s.name')
    .select('p.id', 'p.number', 'p.week_start', 'p.pay_day', 'p.status', 'p.total', db.raw("COALESCE(s.name, 'All sites') as site_name"),
      db('payslips').whereRaw('payslips.payroll_id = p.id').count('*').as('staff'),
      db('payslips').whereRaw('payslips.payroll_id = p.id').sum('days').as('days')))
    .map((p) => ({ ...p, total: Number(p.total), staff: Number(p.staff), days: Number(p.days ?? 0) }));
  const counted = payrolls.filter((p) => ['approved', 'paid', 'closed'].includes(p.status));
  const attendance = await db('attendance_days as a').join('sites as s', 's.id', 'a.site_id').whereIn('a.site_id', siteIds).whereBetween('a.day', [from, to])
    .groupBy('s.id', 's.name').orderBy('s.name')
    .select('s.name as site', db.raw("SUM(a.status = 'present') AS present"), db.raw("SUM(a.status = 'half') AS half"), db.raw("SUM(a.status = 'absent') AS absent"),
      db.raw("SUM(a.status IN ('sick', 'leave')) AS away"), db.raw('COUNT(DISTINCT a.employee_id) AS people'));
  const att = attendance.map((a) => ({ site: a.site, people: Number(a.people), present: Number(a.present), half: Number(a.half), absent: Number(a.absent), away: Number(a.away),
    worked: Number(a.present) + Number(a.half) / 2 }));
  const STATUS = { draft: 'Draft', checked: 'Checked', approved: 'Approved', paid: 'Paid', closed: 'Closed' };
  // An approved payroll (everyone's days and pay) to download: for those who prepare or approve payroll.
  const downloads = user?.can('payroll.manage') || user?.can('payroll.approve');
  const files = (p) => (counted.includes(p) ? [{ text: 'Excel', href: `/payroll/${p.id}/register.xlsx`, icon: 'file-earmark-spreadsheet' }, { text: 'PDF', href: `/payroll/${p.id}/register.pdf`, icon: 'file-earmark-pdf' }] : []);
  // Each person's pay over the month's approved payrolls.
  const people = counted.length ? (await db('payslips as sl').join('employees as e', 'e.id', 'sl.employee_id').whereIn('sl.payroll_id', counted.map((p) => p.id))
    .groupBy('e.id', 'e.name', 'e.number').orderBy('e.name')
    .select('e.name', 'e.number', db.raw('COUNT(*) AS weeks'), db.raw('SUM(COALESCE(sl.pay_hours, sl.hours)) AS hours'), db.raw('SUM(sl.overtime_pay) AS overtime'),
      db.raw('SUM(sl.late_penalties) AS late'), db.raw('SUM(sl.adjustments) AS adjustments'), db.raw('SUM(sl.net) AS net'), db.raw('SUM(sl.paid_at IS NOT NULL) AS paid')))
    .map((r) => ({ name: r.name, number: r.number, weeks: Number(r.weeks), hours: round(Number(r.hours ?? 0)), overtime: Number(r.overtime ?? 0), late: Number(r.late ?? 0),
      adjustments: Number(r.adjustments ?? 0), net: Number(r.net), paid: `${Number(r.paid)} of ${Number(r.weeks)}` })) : [];
  return {
    kpis: [
      { label: 'Wages', value: `KES ${fmt.money(sum(counted, 'total'))}`, foot: `${counted.length} approved payroll${counted.length === 1 ? '' : 's'}` },
      { label: 'Days worked', value: fmt.qty(att.reduce((n, a) => n + a.worked, 0)), foot: 'present, half days as ½' },
      { label: 'Not yet approved', value: payrolls.length - counted.length, foot: `KES ${fmt.money(sum(payrolls.filter((p) => !counted.includes(p)), 'total'))}`, tone: payrolls.length > counted.length ? 'warn' : null },
    ],
    tables: [
      { title: 'Payrolls (paid in the month)', columns: [{ key: 'number', label: 'Payroll', type: 'link' }, { key: 'site_name', label: 'Site' }, { key: 'week_start', label: 'Week of', type: 'date' }, { key: 'status', label: 'Status' },
        { key: 'staff', label: 'Staff', type: 'qty' }, { key: 'days', label: 'Days', type: 'qty' }, { key: 'total', label: 'Total', type: 'money' }, ...(downloads ? [{ key: 'files', label: 'Download', type: 'files' }] : [])],
        rows: payrolls.map((p) => ({ ...p, number: { text: p.number, href: `/payroll/${p.id}` }, status: STATUS[p.status] ?? p.status, files: files(p) })), total: { number: 'Total', staff: sum(payrolls, 'staff'), days: sum(payrolls, 'days'), total: sum(payrolls, 'total') } },
      { title: 'Wages by person (approved payrolls)', columns: [{ key: 'name', label: 'Name' }, { key: 'number', label: 'Number' }, { key: 'weeks', label: 'Weeks', type: 'qty' }, { key: 'hours', label: 'Hours paid', type: 'qty' },
        { key: 'overtime', label: 'Overtime', type: 'money' }, { key: 'late', label: 'Late', type: 'money' }, { key: 'adjustments', label: 'Adjustments', type: 'money' }, { key: 'net', label: 'To pay', type: 'money' }, { key: 'paid', label: 'Paid' }],
        rows: people, total: { name: 'Total', weeks: sum(people, 'weeks'), hours: sum(people, 'hours'), overtime: sum(people, 'overtime'), late: sum(people, 'late'), adjustments: sum(people, 'adjustments'), net: sum(people, 'net') } },
      { title: 'Attendance by site', columns: [{ key: 'site', label: 'Site' }, { key: 'people', label: 'People', type: 'qty' }, { key: 'present', label: 'Present', type: 'qty' }, { key: 'half', label: 'Half days', type: 'qty' },
        { key: 'absent', label: 'Absent', type: 'qty' }, { key: 'away', label: 'Sick / leave', type: 'qty' }, { key: 'worked', label: 'Days worked', type: 'qty' }],
        rows: att, total: { site: 'Total', present: sum(att, 'present'), half: sum(att, 'half'), absent: sum(att, 'absent'), away: sum(att, 'away'), worked: sum(att, 'worked') } },
    ],
    note: 'Payrolls paid (Saturday pay day) in the month; “Wages” counts approved, paid and closed ones. Attendance as marked for each day of the month.',
  };
}

// ---------- offcuts and bending: what comes back from plates, and what is lost (client meeting 2026-11-29) ----------

/** Where an offcut came from, as a link: its bending run or its job (with the storekeeper's words, if any), or those words alone. */
function cameFrom(o) {
  const words = o.coming_from ? ` · ${o.coming_from}` : '';
  if (o.bending_run_id) return { text: `${o.run_number}${words}`, href: `/inventory/bending/${o.bending_run_id}` };
  if (o.from_job_id) return { text: `${o.job_number}${words}`, href: `/jobs/${o.from_job_id}` };
  return { text: o.coming_from ?? 'Already in the store', href: '' };
}

export async function offcutsBending({ month, siteIds }) {
  const { from, to } = range(month);
  const until = `${to} 23:59:59`;
  const pctOf = (part, whole) => (whole ? round((part / whole) * 100) : 0);
  const runs = (await db('bending_runs as r').leftJoin('jobs as j', 'j.id', 'r.job_id')
    .whereIn('r.site_id', siteIds).where('r.status', 'returned').whereBetween('r.returned_at', [from, until]).orderBy('r.returned_at')
    .select('r.*', 'j.number as job_number',
      db('bending_run_sheets').whereRaw('bending_run_sheets.run_id = r.id').sum('stock_qty').as('sheet_area'),
      db('offcuts').whereRaw('offcuts.bending_run_id = r.id').sum('area_sq_ft').as('offcut_area')))
    .map((r) => {
      const sheets = Number(r.sheet_area ?? 0);
      const waste = Number(r.waste_sq_ft);
      return {
        run: { text: r.number, href: `/inventory/bending/${r.id}` }, for: r.job_id ? { text: r.job_number, href: `/jobs/${r.job_id}` } : { text: 'Stock', href: '' },
        bender: r.bender, sheets, offcuts: Number(r.offcut_area ?? 0), waste, wastePct: pctOf(waste, sheets),
        charge: Number(r.bending_charge), parts: Number(r.parts_value), job_id: r.job_id, job_number: r.job_number,
      };
    });
  // Waste per job, from its bending runs back this month: most lost first.
  const byJob = new Map();
  for (const r of runs.filter((x) => x.job_id)) {
    const j = byJob.get(r.job_id) ?? { job: { text: r.job_number, href: `/jobs/${r.job_id}` }, runs: 0, sheets: 0, waste: 0 };
    Object.assign(j, { runs: j.runs + 1, sheets: j.sheets + r.sheets, waste: j.waste + r.waste });
    byJob.set(r.job_id, j);
  }
  const jobs = [...byJob.values()].map((j) => ({ ...j, wastePct: pctOf(j.waste, j.sheets) })).sort((a, b) => b.waste - a.waste);
  const cols = ['o.id', 'o.number', 'o.length', 'o.width', 'o.size_unit', 'o.area_sq_ft', 'o.value', 'i.name as plate'];
  const piece = (o) => ({ number: o.number, plate: o.plate, size: `${Number(o.length)} × ${Number(o.width)} ${o.size_unit}`, area: Number(o.area_sq_ft), value: Number(o.value) });
  const back = (await db('offcuts as o').join('items as i', 'i.id', 'o.item_id').leftJoin('jobs as fj', 'fj.id', 'o.from_job_id').leftJoin('bending_runs as br', 'br.id', 'o.bending_run_id')
    .whereIn('o.site_id', siteIds).whereBetween('o.created_at', [from, until]).orderBy('o.id')
    .select(...cols, 'o.from_job_id', 'o.bending_run_id', 'o.coming_from', 'fj.number as job_number', 'br.number as run_number'))
    .map((o) => ({ ...piece(o), from: cameFrom(o) }));
  const used = (await db('offcuts as o').join('items as i', 'i.id', 'o.item_id').join('jobs as uj', 'uj.id', 'o.used_job_id')
    .whereIn('o.site_id', siteIds).where('o.status', 'used').whereBetween('o.used_at', [from, until]).orderBy('o.used_at')
    .select(...cols, 'o.used_job_id', 'uj.number as job_number'))
    .map((o) => ({ ...piece(o), job: { text: o.job_number, href: `/jobs/${o.used_job_id}` } }));
  const sheets = sum(runs, 'sheets');
  const waste = sum(runs, 'waste');
  return {
    kpis: [
      { label: 'Offcuts back', value: back.length, foot: `KES ${fmt.money(sum(back, 'value'))}, ${fmt.qty(sum(back, 'area'))} sq ft` },
      { label: 'Offcuts used', value: used.length, foot: `KES ${fmt.money(sum(used, 'value'))} put back to work` },
      { label: 'Bending runs back', value: runs.length, foot: `${fmt.qty(sheets)} sq ft of sheets; bender charges KES ${fmt.money(sum(runs, 'charge'))}` },
      { label: 'Waste', value: `${fmt.qty(waste)} sq ft`, foot: sheets ? `${pctOf(waste, sheets)}% of the sheets bent` : 'no runs back', tone: sheets && waste / sheets > 0.1 ? 'warn' : null },
    ],
    tables: [
      { title: 'Bending runs back', columns: [{ key: 'run', label: 'Run', type: 'link' }, { key: 'for', label: 'For', type: 'link' }, { key: 'bender', label: 'Bender' },
        { key: 'sheets', label: 'Sheets sq ft', type: 'qty' }, { key: 'offcuts', label: 'Offcuts sq ft', type: 'qty' }, { key: 'waste', label: 'Waste sq ft', type: 'qty' }, { key: 'wastePct', label: 'Waste %', type: 'qty' },
        { key: 'charge', label: 'Charge', type: 'money' }, { key: 'parts', label: 'Parts cost', type: 'money' }],
        rows: runs, total: runs.length ? { run: 'Total', sheets, offcuts: sum(runs, 'offcuts'), waste, wastePct: pctOf(waste, sheets), charge: sum(runs, 'charge'), parts: sum(runs, 'parts') } : null },
      { title: 'Waste per job', columns: [{ key: 'job', label: 'Job', type: 'link' }, { key: 'runs', label: 'Runs', type: 'qty' }, { key: 'sheets', label: 'Sheets sq ft', type: 'qty' },
        { key: 'waste', label: 'Waste sq ft', type: 'qty' }, { key: 'wastePct', label: 'Waste %', type: 'qty' }], rows: jobs },
      { title: 'Offcuts back', columns: [{ key: 'number', label: 'Offcut' }, { key: 'plate', label: 'Plate' }, { key: 'size', label: 'Size' }, { key: 'area', label: 'Sq ft', type: 'qty' },
        { key: 'value', label: 'Value', type: 'money' }, { key: 'from', label: 'Came from', type: 'link' }], rows: back, total: back.length ? { number: 'Total', area: sum(back, 'area'), value: sum(back, 'value') } : null },
      { title: 'Offcuts used on jobs', columns: [{ key: 'number', label: 'Offcut' }, { key: 'plate', label: 'Plate' }, { key: 'size', label: 'Size' }, { key: 'area', label: 'Sq ft', type: 'qty' },
        { key: 'value', label: 'Value', type: 'money' }, { key: 'job', label: 'Used on', type: 'link' }], rows: used, total: used.length ? { number: 'Total', area: sum(used, 'area'), value: sum(used, 'value') } : null },
    ],
    note: 'Offcuts are valued at their area × the plate’s cost per sq ft. Waste is what the bending area reported too small to keep; its cost stays in the bent parts.',
  };
}

export const REPORTS = {
  sales: { title: 'Sales', sub: 'Invoiced, received and still owed', fn: sales, monthly: true, icon: 'receipt' },
  stock: { title: 'Stock value', sub: 'What is on the racks, at average cost', fn: stock, monthly: false, icon: 'stack',
    links: [{ label: 'Offcuts & bending', href: '/reports/offcuts-bending', icon: 'bounding-box' }] },
  purchases: { title: 'Purchases', sub: 'Goods received, by supplier', fn: purchases, monthly: true, icon: 'cart' },
  labour: { title: 'Labour', sub: 'Attendance and wages', fn: labour, monthly: true, icon: 'people' },
  // Linked from Stock value, Inventory → Offcuts and → Bending (not its own menu item: the sidebar stays short).
  offcuts: { title: 'Offcuts & bending', sub: 'Offcuts back and used, bending runs and waste', fn: offcutsBending, monthly: true, icon: 'bounding-box',
    links: [{ label: 'Offcuts', href: '/inventory/offcuts', icon: 'bounding-box' }, { label: 'Bending', href: '/inventory/bending', icon: 'send' }] },
};

export const thisMonth = () => localDay().slice(0, 7);
