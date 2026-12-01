// Which permissions open which shared screens. Kept in one place because
// several modules (customers, vehicles, search, later check-in) use them.

/** Seeing customers and vehicles: anyone who deals with them. */
export const VIEW_CUSTOMERS = ['customers.manage', 'checkin.manage', 'jobs.view', 'quotations.manage', 'invoices.manage'];

/**
 * The Customers and Vehicles menu items: for those who work with customers. Seeing jobs alone
 * (storekeepers) still shows a job's customer and vehicle, but not the menus (sheet row 27).
 */
export const MENU_CUSTOMERS = VIEW_CUSTOMERS.filter((p) => p !== 'jobs.view');

/**
 * Purchase requests (the workshop asking stores in the app) are switched off for now: technicians ask by word
 * of mouth, and a draft order is where that gets written down (reworks 2026-12-01). Set to true to bring back
 * the Requests tab, "Ask for materials" and the request alerts. Requests already made stay viewable.
 */
export const PURCHASE_REQUESTS = false;

/** Who may write a draft purchase order: stores, approvers, and supervisors (drafts only). */
export const DRAFT_ORDERS = ['purchasing.manage', 'purchasing.draft'];

/**
 * Purchasing (client meeting 2026-11-29): one menu item, four tabs (Suppliers added in the reworks). Who sees each tab.
 * The gate's own screen (Goods received → At the gate) is for goods.gate; a guard with nothing else keeps a "Goods received" item.
 * Deliveries it logs wait for stores under Orders → At the gate (reworks 2026-12-01).
 */
const ALL_PURCHASING_TABS = [
  { key: 'requests', label: 'Requests', hint: 'What the workshop needs', href: '/purchase-requests', permission: ['purchasing.request', 'purchasing.manage', 'purchasing.approve'] },
  { key: 'orders', label: 'Orders', hint: 'Drafts and orders to suppliers', href: '/purchase-orders', permission: ['purchasing.manage', 'purchasing.approve', 'purchasing.draft'] },
  { key: 'received', label: 'Received', hint: 'Taken into stock', href: '/goods-received', permission: ['purchasing.manage', 'purchasing.approve', 'inventory.manage'] },
  // Reworks 2026-11-30: Suppliers is a tab here, not a menu item of its own.
  { key: 'suppliers', label: 'Suppliers', hint: 'Who we buy from', href: '/suppliers', permission: ['purchasing.manage', 'purchasing.approve'] },
];
export const PURCHASING_TABS = ALL_PURCHASING_TABS.filter((t) => PURCHASE_REQUESTS || t.key !== 'requests');
export const MENU_PURCHASING = [...new Set(PURCHASING_TABS.flatMap((t) => t.permission))];
/** The Purchasing tabs this user sees. */
export const purchasingTabsFor = (user) => PURCHASING_TABS.filter((t) => t.permission.some((p) => user.can(p)));

/**
 * Stock (reworks 2026-11-29): Items (the catalogue) and Inventory (what is on the racks) on one page, with
 * offcuts, bending, transfers, counts and adjustments as its tabs. Who sees each tab.
 */
const SEE_STOCK = ['inventory.manage', 'stores.issue', 'purchasing.manage', 'purchasing.approve'];
const KEEP_STOCK = ['inventory.manage', 'inventory.approve'];
export const STOCK_TABS = [
  { key: 'stock', label: 'In stock', hint: 'What is on the racks', href: '/inventory', permission: SEE_STOCK },
  { key: 'items', label: 'Items', hint: 'The catalogue', href: '/items', permission: SEE_STOCK },
  { key: 'offcuts', label: 'Offcuts', hint: 'Pieces left from plates', href: '/inventory/offcuts', permission: SEE_STOCK },
  { key: 'bending', label: 'Bending', hint: 'Sheets out and back', href: '/inventory/bending', permission: SEE_STOCK },
  { key: 'transfers', label: 'Transfers', hint: 'Between sites', href: '/inventory/transfers', permission: KEEP_STOCK },
  { key: 'counts', label: 'Counts', hint: 'Stock takes', href: '/inventory/counts', permission: KEEP_STOCK },
  { key: 'adjustments', label: 'Adjustments', hint: 'Damaged, lost, found', href: '/inventory/adjustments', permission: KEEP_STOCK },
];
export const MENU_STOCK = [...new Set(STOCK_TABS.flatMap((t) => t.permission))];
/** The Stock tabs this user sees. */
export const stockTabsFor = (user) => STOCK_TABS.filter((t) => t.permission.some((p) => user.can(p)));

/**
 * Reports (reworks 2026-11-30): one menu item, a tab per report. Running costs (the bills job costing shares out) opens
 * from Job costing's header; Offcuts & bending from Stock value's.
 */
export const REPORT_TABS = [
  { key: 'summary', label: 'Summary', hint: 'The period at a glance', href: '/reports/summary', permission: ['reports.summary'] },
  { key: 'sales', label: 'Sales', hint: 'Invoiced and received', href: '/reports/sales', permission: ['reports.summary'] },
  { key: 'job-costing', label: 'Job costing', hint: 'Cost and profit per job', href: '/reports/job-costing', permission: ['costing.view'] },
  { key: 'purchases', label: 'Purchases', hint: 'Bought, by supplier', href: '/reports/purchases', permission: ['reports.summary'] },
  { key: 'stock', label: 'Stock value', hint: 'On the racks now', href: '/reports/stock-value', permission: ['reports.summary'] },
  { key: 'labour', label: 'Labour', hint: 'Attendance and wages', href: '/reports/labour', permission: ['reports.summary'] },
];
export const MENU_REPORTS = [...new Set(REPORT_TABS.flatMap((t) => t.permission))];
/** The Reports tabs this user sees. */
export const reportTabsFor = (user) => REPORT_TABS.filter((t) => t.permission.some((p) => user.can(p)));

/**
 * People → Staff (reworks 2026-11-30): Attendance (the daily task) · Payroll · Employees (the register) on one page.
 */
const SEE_STAFF = ['attendance.manage', 'payroll.manage', 'payroll.approve'];
export const STAFF_TABS = [
  { key: 'attendance', label: 'Attendance', hint: 'Who came in, day by day', href: '/attendance', permission: ['attendance.manage'] },
  { key: 'payroll', label: 'Payroll', hint: 'The week’s pay', href: '/payroll', permission: SEE_STAFF },
  { key: 'employees', label: 'Employees', hint: 'Staff, rates, clock IDs', href: '/employees', permission: SEE_STAFF },
];
export const MENU_STAFF = SEE_STAFF;
/** The Staff tabs this user sees. */
export const staffTabsFor = (user) => STAFF_TABS.filter((t) => t.permission.some((p) => user.can(p)));

/**
 * System → Settings (reworks 2026-11-29): what is set up once and rarely changed, on one page. All need system.settings.
 */
export const SETTINGS_TABS = [
  { key: 'general', label: 'General', hint: 'Target margin, parts of the app', href: '/admin/settings' },
  { key: 'sites', label: 'Sites', hint: 'Where Jome-Tech works', href: '/admin/sites' },
  { key: 'closed', label: 'Closed days', hint: 'Holidays, days shut', href: '/admin/closed-days' },
  { key: 'job-types', label: 'Job types & steps', hint: 'How each job is built', href: '/admin/job-types' },
  { key: 'qc', label: 'Quality checklist', hint: 'What a check goes through', href: '/admin/qc-checklist' },
];

/** Adding / editing customers. */
export const EDIT_CUSTOMERS = ['customers.manage'];

/** Adding / editing vehicles, and quick-adding a customer while doing so (at check-in). */
export const EDIT_VEHICLES = ['customers.manage', 'checkin.manage'];

/**
 * Managers and above (Manager, Admin, System Administrator): the people who can overrule
 * a decision already made on a record, e.g. who supervises a job once it is set.
 * @param {{ isAdmin: boolean, roles: { key: string }[] }} user
 */
export const isManagerUp = (user) => Boolean(user?.isAdmin || user?.roles?.some((r) => r.key === 'manager'));
