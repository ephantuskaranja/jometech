import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { STATUSES as ATTENDANCE } from '../attendance/service.js';
import { METHODS } from './service.js';

// One person's payslip as a PDF (A5, to print or send on WhatsApp) and as an Excel file, and the
// week's register as Excel and PDF. The PDFs are dressed like the app's other printed documents:
// the logo and address on a letterhead with a blue rule, an underlined title, bordered tables and
// the company stamp, in the app's own fonts (Figtree, Archivo).

const require = createRequire(import.meta.url);
const PdfPrinter = require('pdfmake/src/printer');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const font = (pkg, file) => path.join(root, 'node_modules/@fontsource', pkg, 'files', file);

const printer = new PdfPrinter({
  Figtree: {
    normal: font('figtree', 'figtree-latin-400-normal.woff'), bold: font('figtree', 'figtree-latin-700-normal.woff'),
    italics: font('figtree', 'figtree-latin-400-normal.woff'), bolditalics: font('figtree', 'figtree-latin-700-normal.woff'),
  },
  Archivo: { normal: font('archivo', 'archivo-latin-700-normal.woff'), bold: font('archivo', 'archivo-latin-700-normal.woff') },
});
let logo; // read once, on first use
const LOGO = () => (logo ??= readFileSync(path.join(root, 'public/img/brand/logo.svg'), 'utf8'));
const STAMP = path.join(root, 'src/modules/printouts/company-stamp.png');
const BLUE = '#1d3fbf';
const INK = '#111827';
const GREY = '#475467';

const money = (n) => Number(n).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayName = (day, opts) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });
const weekLabel = (p) => `${dayName(p.days[0], { day: 'numeric', month: 'short' })} – ${dayName(p.days.at(-1), { day: 'numeric', month: 'short', year: 'numeric' })}`;

const hrs = (n) => `${Number(Number(n).toFixed(2))} h`;
const noRate = (slip) => (slip.hourly ? slip.hourly_rate === null : slip.daily_rate === null);

/** What both files show, in order. Payslips from before pay by the hour show days × daily rate. */
function lines(payroll, slip) {
  const dayText = (day) => {
    const h = slip.day_hours?.[day];
    const status = ATTENDANCE[slip.detail[day]]?.label ?? '—';
    const what = h && h.hours ? `${hrs(h.hours)}${h.full ? (Number(h.hours) >= h.full ? ' (a full day)' : ` of ${Number(h.full)}`) : ''}${h.late ? `, late −${money(h.late)}` : ''}${h.overtime ? `, overtime ${hrs(h.overtime)}` : ''}${h.agreed ? `, full day agreed (worked ${h.agreed.worked === null ? '?' : hrs(h.agreed.worked)})` : ''}` : status;
    return `${what}${slip.worked_at[day] ? ` (${slip.worked_at[day]})` : ''}`;
  };
  return {
    days: payroll.days.map((day) => [dayName(day, { weekday: 'short', day: 'numeric', month: 'short' }), dayText(day)]),
    base: slip.hourly
      ? `${hrs(slip.hours)}${slip.paid_as !== null ? `, paid as ${hrs(slip.paid_as)}` : ''} × KES ${slip.hourly_rate === null ? '—' : money(slip.hourly_rate)}${Number(slip.late_penalties) ? `, less late ${money(slip.late_penalties)}` : ''}`
      : `${Number(slip.days)} ${Number(slip.days) === 1 ? 'day' : 'days'} × KES ${slip.daily_rate === null ? '—' : money(slip.daily_rate)}`,
    // The base includes approved overtime: shown as a line of its own.
    wages: Number(slip.base) - Number(slip.overtime_pay ?? 0),
    overtime: Number(slip.overtime_hours) && slip.hourly
      ? [`Overtime ${hrs(slip.overtime_hours)} × KES ${slip.hourly_rate === null ? '—' : money(slip.hourly_rate)}${Number(slip.overtime_rate) !== 1 ? ` × ${Number(slip.overtime_rate)}` : ''}`, Number(slip.overtime_pay)]
      : null,
    adjustments: slip.adjustment_lines.map((a) => [a.reason, `${Number(a.amount) > 0 ? '+' : ''}${money(a.amount)}`]),
    paid: slip.paid_at ? `Paid by ${METHODS[slip.paid_method]}${slip.paid_reference ? ` (${slip.paid_reference})` : ''}` : 'Not paid yet',
  };
}

const when = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' }) : '');
const phone = (slip) => (slip.mpesa_phone || slip.phone || '').replace(/^\+254/, '0');

/** The letterhead, as on the printed documents: logo left, company right, a blue rule under it. */
function letterhead(company, width, logoWidth) {
  return [
    { columns: [
      { svg: LOGO(), width: logoWidth },
      { stack: [
        { text: company.name, font: 'Archivo', fontSize: logoWidth > 120 ? 16 : 12.5, color: BLUE, margin: [0, 0, 0, 3] },
        { text: company.address.join(' · ') },
        { text: `Tel: ${company.phone} · ${company.email}` },
      ], alignment: 'right', color: '#344054', fontSize: logoWidth > 120 ? 8.5 : 7.5 } ], columnGap: 10 },
    { canvas: [{ type: 'line', x1: 0, y1: 6, x2: width, y2: 6, lineWidth: 2, lineColor: BLUE }], margin: [0, 0, 0, 10] },
  ];
}
const title = (text, meta) => ({ columns: [
  { text: text.toUpperCase(), font: 'Archivo', fontSize: 12, decoration: 'underline', characterSpacing: 0.4, width: '*' },
  { text: meta, alignment: 'right', width: 'auto' } ], margin: [0, 0, 0, 8] });
// Bordered tables, 1pt ink, like the HTML documents; the head row tinted.
const grid = (head = 1) => ({
  hLineWidth: () => 0.7, vLineWidth: () => 0.7, hLineColor: () => INK, vLineColor: () => INK,
  paddingLeft: () => 5, paddingRight: () => 5, paddingTop: () => 2.5, paddingBottom: () => 2.5,
  fillColor: (i) => (i < head ? '#eef2ff' : null),
});
const label = (text) => ({ text: text.toUpperCase(), bold: true, fontSize: 6.5, color: '#344054', characterSpacing: 0.2 });
const th = (text, alignment) => ({ text: text.toUpperCase(), bold: true, fontSize: 6.5, characterSpacing: 0.2, alignment });

function signatures(payroll, width) {
  const who = (role, name, at) => ({ stack: [label(role), { text: name ?? '—', bold: !!name, margin: [0, 2, 0, 0] }, { text: when(at), color: GREY, fontSize: 7 }] });
  const stamped = ['approved', 'paid', 'closed'].includes(payroll.status);
  return { columns: [
    { width: '*', table: { widths: ['*', '*', '*'], body: [[
      who('Prepared by', payroll.prepared_by_name, payroll.created_at),
      who('Checked by', payroll.checked_by_name, payroll.checked_at),
      who('Approved by', payroll.approved_by_name, payroll.approved_at)]] }, layout: grid(0) },
    // The stamp (800 × 500) with the approval date on its Date line, where the HTML documents put it.
    stamped ? { width: width, stack: [{ image: STAMP, width: width, opacity: 0.9 },
      { text: when(payroll.approved_at), noWrap: true, bold: true, fontSize: width * 0.06, color: '#10206e', relativePosition: { x: width * 0.38, y: -width * 0.625 * 0.625 - width * 0.06 } }] } : { width: 0, text: '' },
  ], columnGap: 10, margin: [0, 10, 0, 0] };
}

function pdfBuffer(definition) {
  const doc = printer.createPdfKitDocument(definition);
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}
const footer = (payroll, text) => (page, pages) => ({
  columns: [{ text: `${text} · ${payroll.number}` }, { text: pages > 1 ? `Page ${page} of ${pages}` : '', alignment: 'right' }],
  margin: [28, 6, 28, 0], fontSize: 6.5, color: '#98a2b3',
});

/** @returns {Promise<Buffer>} */
export function payslipPdf(payroll, slip, company) {
  const l = lines(payroll, slip);
  const W = 420 - 56; // A5 width less the margins
  const site = payroll.company ? slip.home_site ?? '' : payroll.site_name;
  const pay = [
    [th('Description'), th('KES', 'right')],
    [l.base, { text: noRate(slip) ? '—' : money(l.wages), alignment: 'right' }],
    ...(l.overtime ? [[l.overtime[0], { text: money(l.overtime[1]), alignment: 'right' }]] : []),
    ...l.adjustments.map(([reason, amount]) => [reason, { text: amount, alignment: 'right' }]),
    [{ text: 'TO PAY', bold: true, fontSize: 9, characterSpacing: 0.3, fillColor: '#eef2ff' },
      { text: money(slip.net), bold: true, fontSize: 10, alignment: 'right', fillColor: '#eef2ff' }],
  ];
  return pdfBuffer({
    pageSize: 'A5',
    pageMargins: [28, 26, 28, 30],
    info: { title: `Payslip ${slip.name} ${payroll.week_start}`, author: company.name },
    defaultStyle: { font: 'Figtree', fontSize: 8, lineHeight: 1.15, color: INK },
    footer: footer(payroll, `${company.name} · payslip`),
    content: [
      ...letterhead(company, W, 104),
      title('Payslip', [{ text: 'No: ', color: GREY }, { text: payroll.number, bold: true }]),
      { table: { widths: [52, '*', 46, '*'], body: [
        [label('Name'), { text: slip.name, bold: true }, label('Week'), weekLabel(payroll)],
        [label('Number'), slip.employee_number, label('Pay day'), dayName(payroll.pay_day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })],
        [label('Trade'), slip.trade || '—', label('Site'), site || '—'],
      ] }, layout: grid(0), margin: [0, 0, 0, 8] },
      { table: { widths: [70, '*'], headerRows: 1, body: [[th('Day'), th('Attendance')], ...l.days] }, layout: grid(), margin: [0, 0, 0, 8] },
      { table: { widths: ['*', 70], headerRows: 1, body: pay }, layout: grid(), margin: [0, 0, 0, 6] },
      { text: [{ text: slip.paid_at ? `${l.paid}, ${when(slip.paid_at)}` : l.paid, bold: !!slip.paid_at }, phone(slip) ? `   ·   M-Pesa ${phone(slip)}` : ''], color: GREY },
      signatures(payroll, 100),
    ],
  });
}

/** The week's register on A4 landscape: everyone, their days, hours, rate and pay, with the totals. */
export function registerPdf(payroll, company) {
  const W = 842 - 56;
  const n = payroll.days.length;
  const sum = (key) => payroll.slips.reduce((t, s) => t + Number(s[key] ?? 0), 0);
  const cell = (s, d) => {
    const h = s.day_hours?.[d];
    const text = h && h.hours ? String(Number(Number(h.hours).toFixed(2))) : ATTENDANCE[s.detail[d]]?.short ?? '';
    return { text: `${text}${h?.agreed ? '°' : ''}${h?.late ? '*' : ''}`, alignment: 'center', color: h && h.hours ? INK : GREY };
  };
  const r = (v) => ({ text: v, alignment: 'right' });
  const body = [
    [th('No.'), th('Name'), ...payroll.days.map((d) => th(dayName(d, { weekday: 'short', day: 'numeric' }), 'center')), th('Hours', 'right'), th('Rate', 'right'), th('Late', 'right'), th('Overtime', 'right'), th('Adjust.', 'right'), th('To pay', 'right'), th('Paid', 'left')],
    ...payroll.slips.map((s) => [
      s.employee_number, { text: s.name, bold: true }, ...payroll.days.map((d) => cell(s, d)),
      r(s.hourly ? `${Number(Number(s.paid_as ?? s.hours).toFixed(2))}` : `${Number(s.days)} d`),
      r(s.hourly ? (s.hourly_rate === null ? '—' : money(s.hourly_rate)) : (s.daily_rate === null ? '—' : `${money(s.daily_rate)}/d`)),
      r(Number(s.late_penalties) ? money(s.late_penalties) : ''), r(Number(s.overtime_pay) ? money(s.overtime_pay) : ''),
      r(Number(s.adjustments) ? money(s.adjustments) : ''), { text: money(s.net), alignment: 'right', bold: true },
      { text: s.paid_at ? `${METHODS[s.paid_method] ?? ''}${s.paid_reference ? ` ${s.paid_reference}` : ''}` : '', fontSize: 6.5 },
    ]),
    [{ text: '', fillColor: '#eef2ff' }, { text: `TOTAL · ${payroll.slips.length} people`, bold: true, fillColor: '#eef2ff' }, ...payroll.days.map(() => ({ text: '', fillColor: '#eef2ff' })),
      ...['', ''].map(() => ({ text: '', fillColor: '#eef2ff' })),
      ...[sum('late_penalties'), sum('overtime_pay'), sum('adjustments')].map((v) => ({ text: v ? money(v) : '', alignment: 'right', bold: true, fillColor: '#eef2ff' })),
      { text: money(payroll.total), alignment: 'right', bold: true, fontSize: 8.5, fillColor: '#eef2ff' }, { text: '', fillColor: '#eef2ff' }],
  ];
  const status = { draft: 'Draft', checked: 'Checked', approved: 'Approved', paid: 'Paid', closed: 'Closed' }[payroll.status] ?? payroll.status;
  return pdfBuffer({
    pageSize: 'A4', pageOrientation: 'landscape',
    pageMargins: [28, 24, 28, 30],
    info: { title: `Payroll ${payroll.number}`, author: company.name },
    defaultStyle: { font: 'Figtree', fontSize: 7.5, lineHeight: 1.1, color: INK },
    footer: footer(payroll, `${company.name} · payroll`),
    content: [
      ...letterhead(company, W, 130),
      title('Payroll', [{ text: 'No: ', color: GREY }, { text: payroll.number, bold: true }, { text: `\n${status}`, color: GREY }]),
      { table: { widths: [44, '*', 44, '*', 44, '*'], body: [[
        label('Week'), weekLabel(payroll), label('Pay day'), dayName(payroll.pay_day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
        label('Site'), payroll.site_name]] }, layout: grid(0), margin: [0, 0, 0, 8] },
      { table: { headerRows: 1, dontBreakRows: true, widths: [34, '*', ...payroll.days.map(() => 30), 34, 42, 38, 44, 44, 52, 70], body }, layout: grid() },
      { text: `Days show the hours paid. * late (the late penalty is taken off) · ° full day agreed · Hours: hours paid, with a full Saturday or Sunday counted as a full weekday · To pay: hours × rate − late + approved overtime + adjustments.${n > 6 ? ' The first column is the Sunday before the week, paid with it.' : ''}`, fontSize: 6.5, color: GREY, margin: [0, 4, 0, 0] },
      signatures(payroll, 120),
    ],
  });
}

/** @returns {Promise<Buffer>} */
export async function payslipXlsx(payroll, slip, company) {
  const l = lines(payroll, slip);
  const book = new ExcelJS.Workbook();
  book.creator = company.name;
  const ws = book.addWorksheet('Payslip');
  ws.columns = [{ width: 30 }, { width: 18 }];
  ws.addRows([
    [company.name], ['Payslip', payroll.number], [],
    ['Name', slip.name], ['Number', slip.employee_number], ['Site', payroll.company ? slip.home_site ?? '' : payroll.site_name], ['Week', weekLabel(payroll)], ['Pay day', payroll.pay_day], [],
    ...l.days, [],
    [l.base, l.wages],
    ...(l.overtime ? [l.overtime] : []),
    ...l.adjustments.map(([reason], i) => [reason, Number(slip.adjustment_lines[i].amount)]),
    ['To pay (KES)', Number(slip.net)], [], [l.paid],
  ]);
  ws.getRow(1).font = { bold: true, size: 12 };
  ws.eachRow((row) => { if (typeof row.getCell(2).value === 'number') row.getCell(2).numFmt = '#,##0.00'; });
  ws.lastRow.font = {};
  ws.getRow(ws.rowCount - 2).font = { bold: true };
  return Buffer.from(await book.xlsx.writeBuffer());
}

/** The week's register: everyone, days, rate, adjustments and pay. @returns {Promise<Buffer>} */
export async function registerXlsx(payroll, company) {
  const book = new ExcelJS.Workbook();
  book.creator = company.name;
  const ws = book.addWorksheet('Payroll');
  ws.addRow([`${company.name}: payroll ${payroll.number}, ${payroll.site_name}, week ${weekLabel(payroll)}`]).font = { bold: true };
  ws.addRow([]);
  const head = ws.addRow(['Number', 'Name', ...payroll.days.map((d) => dayName(d, { weekday: 'short', day: 'numeric' })), 'Hours', 'Paid as (h)', 'Hourly rate', 'Late', 'Overtime (h)', 'Overtime pay', 'Wages', 'Adjustments', 'To pay', 'Paid by', 'Reference', 'M-Pesa']);
  head.font = { bold: true };
  for (const s of payroll.slips) {
    const cell = (d) => { const h = s.day_hours?.[d]; return `${h && h.hours ? Number(Number(h.hours).toFixed(2)) : ATTENDANCE[s.detail[d]]?.short ?? ''}${h?.agreed ? ` (worked ${h.agreed.worked ?? '?'}, full day agreed)` : ''}${h?.late ? '*' : ''}${s.worked_at[d] ? ` (${s.worked_at[d]})` : ''}`; };
    ws.addRow([s.employee_number, s.name, ...payroll.days.map(cell),
      s.hourly ? Number(s.hours) : `${Number(s.days)} days`, s.hourly ? Number(Number(s.paid_as ?? s.hours).toFixed(2)) : '', s.hourly ? (s.hourly_rate === null ? null : Number(s.hourly_rate)) : (s.daily_rate === null ? null : `${money(s.daily_rate)}/day`),
      Number(s.late_penalties), Number(s.overtime_hours), Number(s.overtime_pay), Number(s.base), Number(s.adjustments), Number(s.net),
      s.paid_method ? METHODS[s.paid_method] : '', s.paid_reference ?? '', (s.mpesa_phone || s.phone || '').replace(/^\+254/, '0')]);
  }
  const total = ws.addRow(['', 'Total', ...payroll.days.map(() => ''), '', '', '', '', '', '', '', '', Number(payroll.total)]);
  total.font = { bold: true };
  ws.addRow([]);
  ws.addRow(['', '* clocked in late: the late penalty is taken off']);
  ws.addRow(['', 'Paid as: a full Saturday or Sunday counts as a full weekday’s hours; part of one, its share']);
  ws.addRow(['', 'Wages: hours paid as × rate − late + overtime approved by the supervisor']);
  const n = payroll.days.length; // 6, or 7 with a Sunday worked before the week
  ws.columns.forEach((c, i) => { c.width = i === 1 ? 26 : i < 2 ? 12 : i < 2 + n ? 7 : 13; });
  for (const col of [5, 6, 8, 9, 10, 11]) ws.getColumn(col + n).numFmt = '#,##0.00'; // rate, late, overtime pay, wages, adjustments, to pay
  return Buffer.from(await book.xlsx.writeBuffer());
}
