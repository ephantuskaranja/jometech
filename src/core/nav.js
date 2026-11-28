import { MENU_CUSTOMERS, MENU_PURCHASING } from './access.js';

// Sidebar navigation. Icons are Bootstrap Icons names (https://icons.getbootstrap.com).
// `permission`: who sees the item (one key, or a list meaning "any of these"). `unless`: hidden from anyone with one of these.
// `adminOnly`: admins only. `sysadminOnly`: the System Administrator only. `match`: other paths that light the item up.
// Items without `ready: true` show as "Soon" until their module is built.

export const nav = [
  {
    label: 'Workshop',
    items: [
      { label: 'Dashboard', href: '/', icon: 'grid-1x2', ready: true },
      // Check-in holds the vehicle's whole stay, the gate's part included (At the gate tab).
      { label: 'Check-in', href: '/check-in', icon: 'truck', permission: ['checkin.manage', 'checkin.gate'], ready: true },
      { label: 'Jobs', href: '/jobs', icon: 'wrench-adjustable', permission: ['jobs.view', 'jobs.progress', 'jobs.manage'], ready: true },
      { label: 'Quality checks', href: '/qc', icon: 'shield-check', permission: 'qc.manage', ready: true },
      // Expected visitors and gate passes are tabs of Visitors (fewer menu items). Sales only book: Visitors opens Expected for them.
      { label: 'Visitors', href: '/visitors', icon: 'person-badge', permission: ['visitors.gate', 'visitors.receive', 'visitors.view', 'visitors.book'], ready: true },
    ],
  },
  {
    label: 'Sales',
    items: [
      { label: 'Customers', href: '/customers', icon: 'person', permission: MENU_CUSTOMERS, ready: true },
      { label: 'Vehicles', href: '/vehicles', icon: 'truck-front', permission: MENU_CUSTOMERS, ready: true },
      { label: 'Enquiries', href: '/enquiries', icon: 'inbox', permission: 'enquiries.manage', ready: true },
      { label: 'Proformas', href: '/proformas', icon: 'file-earmark-text', permission: 'quotations.manage', ready: true },
      { label: 'Invoices', href: '/invoices', icon: 'receipt', permission: 'invoices.manage', ready: true },
    ],
  },
  {
    label: 'Stores',
    items: [
      { label: 'Items', href: '/items', icon: 'box', permission: ['inventory.manage', 'stores.issue', 'purchasing.manage', 'purchasing.approve'], ready: true },
      { label: 'Issue materials', href: '/stores/issue', icon: 'box-seam', permission: ['stores.issue', 'inventory.manage'], ready: true },
      { label: 'Inventory', href: '/inventory', icon: 'stack', permission: ['inventory.manage', 'stores.issue', 'purchasing.manage', 'purchasing.approve'], ready: true },
      // Purchasing: Requests · Orders · Received (goods received, with the gate's At the gate tab) on one page.
      { label: 'Purchasing', href: '/purchasing', icon: 'cart', permission: MENU_PURCHASING, match: ['/purchase-requests', '/purchase-orders', '/goods-received', '/material-lists'], ready: true },
      // The gate's part of Received, for a guard who has no other part of Purchasing.
      { label: 'Goods received', href: '/goods-received/gate', icon: 'box-arrow-in-down', permission: 'goods.gate', unless: MENU_PURCHASING, ready: true },
      { label: 'Suppliers', href: '/suppliers', icon: 'building', permission: ['purchasing.manage', 'purchasing.approve'], ready: true },
    ],
  },
  {
    label: 'People',
    items: [
      { label: 'Employees', href: '/employees', icon: 'person-vcard', permission: ['attendance.manage', 'payroll.manage', 'payroll.approve'], ready: true },
      { label: 'Attendance', href: '/attendance', icon: 'calendar-check', permission: 'attendance.manage', ready: true },
      { label: 'Payroll', href: '/payroll', icon: 'wallet2', permission: ['attendance.manage', 'payroll.manage', 'payroll.approve'], ready: true },
    ],
  },
  {
    label: 'Reports',
    items: [
      { label: 'Summary', href: '/reports/summary', icon: 'clipboard-data', permission: 'reports.summary', ready: true },
      { label: 'Sales', href: '/reports/sales', icon: 'receipt', permission: 'reports.summary', ready: true },
      { label: 'Stock value', href: '/reports/stock-value', icon: 'stack', permission: 'reports.summary', ready: true },
      { label: 'Purchases', href: '/reports/purchases', icon: 'cart', permission: 'reports.summary', ready: true },
      { label: 'Labour', href: '/reports/labour', icon: 'people', permission: 'reports.summary', ready: true },
      { label: 'Job costing', href: '/reports/job-costing', icon: 'graph-up-arrow', permission: 'costing.view', ready: true },
      { label: 'Running costs', href: '/costing/running-costs', icon: 'lightning-charge', permission: 'costing.view', ready: true },
    ],
  },
  {
    label: 'System',
    items: [
      { label: 'Users', href: '/admin/users', icon: 'person-gear', permission: 'users.manage', ready: true },
      { label: 'Roles', href: '/admin/roles', icon: 'shield-lock', sysadminOnly: true, ready: true },
      { label: 'Sites', href: '/admin/sites', icon: 'geo-alt', permission: 'system.settings', ready: true },
      { label: 'Job types & steps', href: '/admin/job-types', icon: 'list-check', permission: 'system.settings', ready: true },
      { label: 'Quality checklist', href: '/admin/qc-checklist', icon: 'clipboard-check', permission: 'system.settings', ready: true },
      { label: 'Closed days', href: '/admin/closed-days', icon: 'calendar-x', permission: 'system.settings', ready: true },
      { label: 'Settings', href: '/admin/settings', icon: 'sliders', permission: 'system.settings', ready: true },
      { label: 'Import data', href: '/admin/import', icon: 'file-earmark-arrow-up', sysadminOnly: true, ready: true },
      { label: 'Backups', href: '/admin/backups', icon: 'database-check', sysadminOnly: true, ready: true },
    ],
  },
  {
    label: 'Help',
    items: [
      { label: 'User guide', href: '/help/user-guide', icon: 'book', newTab: true, ready: true },
      { label: 'Test guide', href: '/help/test-guide', icon: 'clipboard2-check', adminOnly: true, newTab: true, ready: true },
    ],
  },
];

/** The menu with only the items this user may see; empty groups are dropped. */
export function navFor(user) {
  const allowed = (item) => (!item.adminOnly || user.isAdmin) && (!item.sysadminOnly || user.isSysAdmin) && (!item.permission || [].concat(item.permission).some((p) => user.can(p)))
    && !(item.unless ?? []).some((p) => user.can(p));
  return nav
    .map((group) => ({ ...group, items: group.items.filter(allowed) }))
    .filter((group) => group.items.length > 0);
}

const under = (href, path) => path === href || path.startsWith(href + '/');

/** True when the item's page (or one of its `match` paths) is the current page or a parent of it, and no other
 *  item in this user's menu matches it more closely. Takes a menu item, or an href. */
export function isActive(item, path, menu = nav) {
  const { href, match = [] } = typeof item === 'string' ? { href: item } : item;
  if (href === '/') return path === '/';
  const hrefs = menu.flatMap((group) => group.items.map((i) => i.href));
  const mine = [href, ...match].filter((h) => under(h, path));
  return mine.some((h) => !hrefs.some((other) => other !== href && other.length > h.length && other.startsWith(h + '/') && under(other, path)));
}
