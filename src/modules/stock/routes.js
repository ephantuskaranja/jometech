import { Router } from 'express';
import { z } from 'zod';
import { canAny } from '../../core/auth.js';
import { history } from '../../core/audit.js';
import { isDay, localDay } from '../../core/dates.js';
import { check, httpError, optionalAmount, optionalText } from '../../core/validate.js';
import * as stock from './service.js';
import { pendingCount } from './adjustments.js';
import { incomingCount } from './transfers.js';
import * as deliveries from '../gate/deliveries.js';
import { getOrder, itemOptions } from '../purchasing/service.js';
import { listCategories } from '../items/service.js';
import { sheetSize, SHEET_UNITS } from '../../core/sheet.js';
import { fmt } from '../../core/format.js';

// Goods received against a purchase order, and the stock page.

export const router = Router();
const seeReceipts = canAny('purchasing.manage', 'purchasing.approve', 'inventory.manage');
const receive = canAny('purchasing.manage');
const approveExtras = canAny('purchasing.approve'); // managers: goods received beyond the order
const seeStock = canAny('inventory.manage', 'stores.issue', 'purchasing.manage', 'purchasing.approve');

const receiptSchema = z.object({
  received_on: z.string().trim().refine((v) => isDay(v), 'Check the date'),
  delivery_note: optionalText(60),
  invoice_ref: optionalText(60),
  transport_cost: optionalAmount(),
  notes: optionalText(2000),
  extra_reason: optionalText(255),
});

const number = (v) => Number(String(v ?? '').replace(/[,\s]/g, ''));
const decimals = (n, places) => Math.abs(n * 10 ** places - Math.round(n * 10 ** places)) < 1e-6;
const worksAt = (req, siteId) => req.user.sites.some((s) => s.id === siteId);
const plain = (v) => (v === null || v === undefined ? '' : String(Number(v)));

/** The order's lines still to come, as form rows: everything left is filled in, for one-tap "it all came". */
function rowsFor(order) {
  return order.lines
    .filter((l) => Number(l.received_qty) < Number(l.quantity))
    .map((l) => ({
      line_id: l.id,
      name: l.item_name,
      size: l.size_unit ? `${Number(l.length)} × ${Number(l.width)} ${l.size_unit}` : '',
      area: l.area_sq_ft === null ? null : Number(l.area_sq_ft),
      unit: l.priced_by === 'area' ? 'pcs' : l.item_unit,
      price_unit: l.item_unit,
      ordered: Number(l.quantity),
      left: Number(l.quantity) - Number(l.received_qty),
      quantity: String(Number(l.quantity) - Number(l.received_qty)),
      rejected: '',
      price: plain(l.unit_price),
    }));
}

/** What was typed, onto the rows. Empty quantity means none came. */
function readLines(body, rows) {
  const list = (key) => [].concat(body[key] ?? []).map((v) => String(v ?? '').trim());
  const [ids, quantities, rejected, prices] = ['line_id', 'line_quantity', 'line_rejected', 'line_price'].map(list);
  const lines = [];
  let error = null;
  const shown = rows.map((row) => {
    const i = ids.indexOf(String(row.line_id));
    return i < 0 ? { ...row, quantity: '' } : { ...row, quantity: quantities[i] ?? '', rejected: rejected[i] ?? '', price: prices[i] ?? '' };
  });
  shown.forEach((row, i) => {
    const qty = row.quantity === '' ? 0 : number(row.quantity);
    const rej = row.rejected === '' ? 0 : number(row.rejected);
    const price = number(row.price);
    if (!qty && !rej) return;
    const n = `Line ${i + 1} (${row.name})`;
    if (!Number.isFinite(qty) || qty < 0 || !decimals(qty, 3)) error ??= `${n}: check the quantity received`;
    else if (row.area !== null && !Number.isInteger(qty)) error ??= `${n}: plates are received in whole pieces`;
    else if (!Number.isFinite(rej) || rej < 0 || !decimals(rej, 3)) error ??= `${n}: check the quantity rejected`;
    else if (qty > 0 && (row.price === '' || !Number.isFinite(price) || price <= 0 || price > 999_999_999 || !decimals(price, 2))) error ??= `${n}: enter the price from the receipt, excluding VAT`;
    else lines.push({ line_id: row.line_id, quantity: qty, rejected: rej, unit_price: qty > 0 ? price : null });
  });
  if (!error && !lines.some((l) => l.quantity > 0)) error = 'Enter what arrived';
  return { shown, lines, error };
}

async function loadOrder(req) {
  const id = Number(req.params.id);
  const order = Number.isInteger(id) ? await getOrder(id) : null;
  if (!order) throw httpError(404, 'That purchase order doesn’t exist.');
  if (!worksAt(req, order.site_id)) throw httpError(403, `${order.number} belongs to ${order.site_name}, which isn’t one of your sites.`);
  return order;
}

function renderForm(res, { status = 200, order, arrivals, values, rows, errors = {} }) {
  res.status(status).render('stock/views/receive', {
    title: `Receive ${order.number}`, order, arrivals, values, rows, errors, canApproveExtra: res.locals.user?.can('purchasing.approve') ?? false,
  });
}

/** Arrivals the gate logged in for this order at this site: goods are received only against one of them. */
async function arrivalsFor(req, order) {
  const list = (await deliveries.waitingFor(order.id)).filter((d) => d.site_id === req.site.id);
  if (!list.length) throw httpError(409, `Nothing for ${order.number} has been logged in at the gate yet. When the truck arrives, the gate logs it; then you can receive it here.`);
  return list;
}

function canReceive(req, order) {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  if (!stock.RECEIVABLE.includes(order.status)) {
    throw httpError(409, order.status === 'received' ? `${order.number} has been fully received.` : `${order.number} has to be approved before goods can be received against it.`);
  }
}

router.get('/purchase-orders/:id/receive', receive, async (req, res) => {
  const order = await loadOrder(req);
  canReceive(req, order);
  const arrivals = await arrivalsFor(req, order);
  const chosen = arrivals.find((d) => String(d.id) === String(req.query.delivery)) ?? arrivals[0];
  renderForm(res, { order, arrivals, rows: rowsFor(order), values: { delivery_id: String(chosen.id), received_on: localDay(), delivery_note: chosen.delivery_note ?? '', invoice_ref: '', transport_cost: '', notes: '' } });
});

router.post('/purchase-orders/:id/receive', receive, async (req, res) => {
  const order = await loadOrder(req);
  canReceive(req, order);
  const arrivals = await arrivalsFor(req, order);
  const values = { delivery_id: '', received_on: '', delivery_note: '', invoice_ref: '', transport_cost: '', notes: '', extra_reason: '', approve_extra: '', ...req.body };
  const { data, errors } = check(receiptSchema, req.body);
  const { shown, lines, error } = readLines(req.body, rowsFor(order));
  const all = { ...errors, ...(error ? { lines: error } : {}) };
  const deliveryId = Number(values.delivery_id);
  if (!arrivals.some((d) => d.id === deliveryId)) all.delivery_id = 'Choose the delivery the gate logged in';
  if (Object.keys(all).length) return renderForm(res, { status: 422, order, arrivals, values, rows: shown, errors: all });
  try {
    const approveExtra = req.body.approve_extra === '1' && req.user.can('purchasing.approve');
    const { id, number: receiptNumber, changes, extraWaiting } = await stock.receiveGoods(order.id, { ...data, delivery_id: deliveryId, lines, approve_extra: approveExtra }, req);
    req.session.flash = extraWaiting
      ? { type: 'warning', text: `${receiptNumber} saved. What was ordered is in stock; keep the extra aside until a manager approves it on ${receiptNumber}.` }
      : changes.length
      ? { type: 'warning', text: `${receiptNumber} saved and stock updated. Big price change: ${changes.join(', ')}.` }
      : { type: 'success', text: `${receiptNumber} saved and stock updated.` };
    res.redirect(`/goods-received/${id}`);
  } catch (err) {
    if (!err.field) throw err;
    renderForm(res, { status: 422, order, arrivals, values, rows: shown, errors: { [err.field]: err.message } });
  }
});

// The delivery came while the gate was away: stores log it themselves (a gate override, with the reason,
// kept on the delivery, the order's history and the GRN), then receive the goods into stock as usual.
const OVERRIDE_BLANK = { delivery_note: '', vehicle_reg: '', driver_name: '', reason: '' };
const overrideText = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max) || null;

/** A gate override is logged at the order's own site, as the gate would have. */
function atOrderSite(req, order) {
  if (req.site.id !== order.site_id) throw httpError(409, `${order.number} is for ${order.site_name ?? 'another site'}. Choose that site at the top right, then log the delivery.`);
}

function renderOverride(res, { status = 200, order, values = OVERRIDE_BLANK, errors = {} }) {
  res.status(status).render('stock/views/log-delivery', { title: `Log a delivery for ${order.number}`, order, values, errors });
}

router.get('/purchase-orders/:id/log-delivery', receive, async (req, res) => {
  const order = await loadOrder(req);
  canReceive(req, order);
  atOrderSite(req, order);
  renderOverride(res, { order });
});

router.post('/purchase-orders/:id/log-delivery', receive, async (req, res) => {
  const order = await loadOrder(req);
  canReceive(req, order);
  atOrderSite(req, order);
  const values = Object.fromEntries(Object.keys(OVERRIDE_BLANK).map((k) => [k, String(req.body[k] ?? '').trim()]));
  const errors = {};
  if (values.driver_name.length < 2) errors.driver_name = 'Type who brought it (the driver)';
  if (values.reason.length < 5) errors.reason = 'Say why the gate didn’t log it, e.g. “Guard away at lunch”';
  else if (values.reason.length > 255) errors.reason = 'Keep it to 255 characters';
  if (Object.keys(errors).length) return renderOverride(res, { status: 422, order, values, errors });
  try {
    const { id, number } = await deliveries.logArrival({
      siteId: req.site.id, orderId: order.id, supplierName: null,
      deliveryNote: overrideText(values.delivery_note, 60),
      vehicleReg: overrideText(values.vehicle_reg, 20)?.toUpperCase() ?? null,
      driverName: overrideText(values.driver_name, 100),
      note: null, overrideReason: overrideText(values.reason, 255),
    }, req);
    req.session.flash = { type: 'warning', text: `${number} logged by you, not at the gate (gate override). Now receive the goods.` };
    res.redirect(`/purchase-orders/${order.id}/receive?delivery=${id}`);
  } catch (err) {
    if (!err.field) throw err;
    renderOverride(res, { status: 422, order, values, errors: { reason: err.message } });
  }
});

router.post('/purchase-orders/:id/close', receive, async (req, res) => {
  const order = await loadOrder(req);
  const reason = String(req.body.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 255) {
    req.session.flash = { type: 'warning', text: 'Say why nothing more is coming (3 to 255 characters).' };
    return res.redirect(`/purchase-orders/${order.id}`);
  }
  await stock.closeOrder(order.id, reason, req);
  req.session.flash = { type: 'success', text: `${order.number} closed.` };
  res.redirect(`/purchase-orders/${order.id}`);
});

router.get('/goods-received', canAny('purchasing.manage', 'purchasing.approve', 'inventory.manage', 'goods.gate'), async (req, res) => {
  // A guard sees the gate's own screen instead.
  if (!['purchasing.manage', 'purchasing.approve', 'inventory.manage'].some((p) => req.user.can(p))) return res.redirect('/goods-received/gate');
  const q = String(req.query.q ?? '').slice(0, 60);
  const siteIds = req.user.sites.map((s) => s.id);
  // Deliveries waiting at the gate are on Orders → At the gate (reworks 2026-12-01).
  res.render('stock/views/receipts', {
    title: 'Goods received', q,
    list: await stock.listReceipts({ siteIds, q }),
  });
});

async function loadDelivery(req) {
  const id = Number(req.params.id);
  const d = Number.isInteger(id) ? await deliveries.getDelivery(id) : null;
  if (!d) throw httpError(404, 'That delivery doesn’t exist.');
  if (!worksAt(req, d.site_id)) throw httpError(403, `${d.number} came to ${d.site_name}, which isn’t one of your sites.`);
  return d;
}

/** Stores, on a no-order arrival: it is for this open order. */
router.post('/deliveries/:id/link', receive, async (req, res) => {
  const d = await loadDelivery(req);
  try {
    const { order } = await deliveries.linkOrder(d.id, Number(req.body.order_id), req);
    req.session.flash = { type: 'success', text: `${d.number} is now against ${order.number}. Receive it from the order.` };
    return res.redirect(`/purchase-orders/${order.id}/receive?delivery=${d.id}`);
  } catch (err) {
    if (err.status !== 409) throw err;
    req.session.flash = { type: 'warning', text: err.message };
  }
  res.redirect('/purchase-orders?show=gate');
});

/** Stores: sent back, or not ours. */
router.post('/deliveries/:id/close', receive, async (req, res) => {
  const d = await loadDelivery(req);
  const reason = String(req.body.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 255) {
    req.session.flash = { type: 'warning', text: 'Say why it isn’t being received (3 to 255 characters).' };
    return res.redirect('/purchase-orders?show=gate');
  }
  try {
    await deliveries.closeDelivery(d.id, reason, req);
    req.session.flash = { type: 'success', text: `${d.number} closed.` };
  } catch (err) {
    if (err.status !== 409) throw err;
    req.session.flash = { type: 'warning', text: err.message };
  }
  res.redirect('/purchase-orders?show=gate');
});

async function loadReceipt(req) {
  const id = Number(req.params.id);
  const receipt = Number.isInteger(id) ? await stock.getReceipt(id) : null;
  if (!receipt) throw httpError(404, 'That goods received note doesn’t exist.');
  if (!worksAt(req, receipt.site_id)) throw httpError(403, `${receipt.number} is at ${receipt.site_name}, which isn’t one of your sites.`);
  return receipt;
}

router.get('/goods-received/:id', seeReceipts, async (req, res) => {
  const receipt = await loadReceipt(req);
  res.render('stock/views/receipt', {
    title: receipt.number, receipt,
    entries: await history('goods_receipt', receipt.id),
    canReverse: req.user.can('purchasing.manage') && !receipt.reversed_at,
    canDecideExtra: req.user.can('purchasing.approve') && !receipt.reversed_at,
  });
});

// Goods received beyond the order: a manager approves them into stock (their cost joins the GRN) or refuses them.
router.post('/goods-received/:id/extra/:line/approve', approveExtras, async (req, res) => {
  const receipt = await loadReceipt(req);
  const line = receipt.lines.find((l) => l.id === Number(req.params.line));
  if (!line) throw httpError(404, 'That line isn’t on this goods received note.');
  const r = await stock.approveExtra(line.id, req);
  req.session.flash = { type: 'success', text: `${r.extra} more ${r.item} approved: in stock, and KES ${fmt.money(r.value)} added to ${r.number}.` };
  res.redirect(`/goods-received/${receipt.id}`);
});

router.post('/goods-received/:id/extra/:line/refuse', approveExtras, async (req, res) => {
  const receipt = await loadReceipt(req);
  const line = receipt.lines.find((l) => l.id === Number(req.params.line));
  if (!line) throw httpError(404, 'That line isn’t on this goods received note.');
  const reason = String(req.body.reason ?? '').trim().replace(/\s+/g, ' ');
  if (reason.length < 3 || reason.length > 255) {
    req.session.flash = { type: 'warning', text: 'Say why the extra is refused (3 to 255 characters), e.g. “Not needed: send it back”.' };
    return res.redirect(`/goods-received/${receipt.id}`);
  }
  const r = await stock.refuseExtra(line.id, reason, req);
  req.session.flash = { type: 'warning', text: `${r.extra} more ${r.item} refused on ${r.number}: it goes back to the supplier.` };
  res.redirect(`/goods-received/${receipt.id}`);
});

router.post('/goods-received/:id/reverse', receive, async (req, res) => {
  const receipt = await loadReceipt(req);
  const reason = String(req.body.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 255) {
    req.session.flash = { type: 'warning', text: 'Say why it is being reversed (3 to 255 characters).' };
    return res.redirect(`/goods-received/${receipt.id}`);
  }
  await stock.reverseReceipt(receipt.id, reason, req);
  req.session.flash = { type: 'warning', text: `${receipt.number} reversed. It is out of stock, and the order is waiting for those goods again.` };
  res.redirect(`/goods-received/${receipt.id}`);
});

// ---------- opening stock: what was already on the racks ----------

const manageStock = canAny('inventory.manage');

/** Rows use the same fields as a purchase order's; line_price is the cost per unit. */
async function readOpening(body) {
  const list = (key) => [].concat(body[key] ?? []).map((v) => String(v ?? '').trim());
  const [ids, names, quantities, lengths, widths, units, prices] = ['line_item_id', 'line_item_name', 'line_quantity', 'line_length', 'line_width', 'line_size_unit', 'line_price'].map(list);
  const rows = names.map((item_name, i) => ({
    item_id: ids[i] ?? '', item_name, quantity: quantities[i] ?? '', length: lengths[i] ?? '', width: widths[i] ?? '', size_unit: units[i] || 'ft', for: '', price: prices[i] ?? '',
  }));
  const items = await itemOptions();
  const lines = [];
  let error = null;
  rows.forEach((row, i) => {
    if (!row.item_name && !row.item_id && !row.quantity) return;
    const n = `Line ${i + 1}`;
    const item = items.find((it) => it.id === Number(row.item_id));
    const qty = number(row.quantity);
    const cost = number(row.price);
    if (!item) { error ??= `${n}: choose an item from the list, or add it`; return; }
    if (!Number.isFinite(qty) || qty <= 0 || qty > 9_999_999 || !decimals(qty, 3)) { error ??= `${n}: check the quantity`; return; }
    if (row.price === '' || !Number.isFinite(cost) || cost <= 0 || cost > 999_999_999 || !decimals(cost, 2)) { error ??= `${n}: enter the cost per unit, excluding VAT`; return; }
    const line = { item_id: item.id, quantity: qty, unit_cost: cost, length: null, width: null, size_unit: null, area_sq_ft: null };
    if (item.priced_by === 'area') {
      const [length, width] = [number(row.length), number(row.width)];
      const fine = (v) => Number.isFinite(v) && v > 0 && v <= 100_000 && decimals(v, 2);
      if (!fine(length) || !fine(width) || !SHEET_UNITS.includes(row.size_unit)) { error ??= `${n}: enter the plate’s length and width`; return; }
      if (!Number.isInteger(qty)) { error ??= `${n}: plates are counted in whole pieces`; return; }
      Object.assign(line, { length, width, size_unit: row.size_unit, area_sq_ft: Math.round(sheetSize({ length, width, unit: row.size_unit }).sqFt * 10_000) / 10_000 });
    }
    lines.push(line);
  });
  if (!error && !lines.length) error = 'Add at least one item';
  return { rows, lines, error };
}

const blankOpeningRow = () => ({ item_id: '', item_name: '', quantity: '', length: '', width: '', size_unit: 'ft', for: '', price: '' });

async function renderOpening(req, res, { status = 200, rows = [], errors = {} } = {}) {
  res.status(status).render('stock/views/opening', {
    title: 'Opening stock', errors,
    rows: rows.length ? rows : [blankOpeningRow()],
    items: await itemOptions(),
    categories: await listCategories(),
    entries: await stock.openingEntries(req.user.sites.map((s) => s.id)),
  });
}

function needSite(req) {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
}

router.get('/inventory/opening', manageStock, async (req, res) => {
  needSite(req);
  await renderOpening(req, res);
});

router.post('/inventory/opening', manageStock, async (req, res) => {
  needSite(req);
  const { rows, lines, error } = await readOpening(req.body);
  if (error) return renderOpening(req, res, { status: 422, rows, errors: { lines: error } });
  await stock.addOpeningStock(lines, req);
  req.session.flash = { type: 'success', text: `Added to stock at ${req.site.name}.` };
  res.redirect('/inventory/opening');
});

router.post('/inventory/opening/:id/undo', manageStock, async (req, res) => {
  const m = await stock.getMovement(Number(req.params.id));
  if (!m) throw httpError(404, 'That entry doesn’t exist.');
  if (!worksAt(req, m.site_id)) throw httpError(403, 'That entry is at a site that isn’t one of yours.');
  await stock.undoOpening(m.id, req);
  req.session.flash = { type: 'success', text: 'Entry undone: it is out of stock again.' };
  res.redirect('/inventory/opening');
});

router.get('/inventory', seeStock, async (req, res) => {
  if (!req.site) throw httpError(400, 'Choose the site you’re working at (top right) first.');
  const q = String(req.query.q ?? '').slice(0, 60);
  const lowOnly = req.query.show === 'low';
  res.render('stock/views/inventory', {
    title: 'Inventory', q, lowOnly,
    list: await stock.stockList({ siteId: req.site.id, q, lowOnly }),
    totals: await stock.stockTotals(),
    canManage: req.user.can('inventory.manage'),
    canAdjust: req.user.can('inventory.manage') || req.user.can('inventory.approve'),
    pendingAdjustments: await pendingCount(req.user.sites.map((s) => s.id)),
    incomingTransfers: await incomingCount(req.user.sites.map((s) => s.id)),
  });
});
