import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import expressLayouts from 'express-ejs-layouts';
import helmet from 'helmet';
import compression from 'compression';
import { pinoHttp } from 'pino-http';
import { config } from './config.js';
import { logger } from './core/logger.js';
import { dbIsUp } from './core/db.js';
import { navFor, isActive } from './core/nav.js';
import { VIEW_CUSTOMERS, purchasingTabsFor, reportTabsFor, staffTabsFor, stockTabsFor, SETTINGS_TABS } from './core/access.js';
import { formatPhone } from './core/phone.js';
import { fmt } from './core/format.js';
import { sessionMiddleware, csrfProtection, generateCsrfToken, replacedLogin } from './core/session.js';
import { attachUser, requireLogin } from './core/auth.js';
import { router as authRoutes } from './modules/auth/routes.js';
import { router as accountRoutes } from './modules/account/routes.js';
import { router as helpRoutes } from './modules/help/routes.js';
import { router as printoutRoutes } from './modules/printouts/routes.js';
import { router as dashboardRoutes } from './modules/dashboard/routes.js';
import { router as userRoutes } from './modules/users/routes.js';
import { router as devRoutes } from './modules/dev/routes.js';
import { router as customerRoutes } from './modules/customers/routes.js';
import { router as vehicleRoutes } from './modules/vehicles/routes.js';
import { router as searchRoutes } from './modules/search/routes.js';
import { router as checkinRoutes } from './modules/checkins/routes.js';
import { router as movementRoutes } from './modules/movements/routes.js';
import { router as tripRoutes } from './modules/trips/routes.js';
import { router as visitorRoutes } from './modules/visitors/routes.js';
import * as visitors from './modules/visitors/service.js';
import { router as bookingRoutes } from './modules/visitors/booking-routes.js';
import { router as passRoutes } from './modules/visitors/pass-routes.js';
import { router as enquiryRoutes } from './modules/enquiries/routes.js';
import { router as proformaRoutes } from './modules/proformas/routes.js';
import { router as jobRoutes } from './modules/jobs/routes.js';
import { router as qcRoutes } from './modules/qc/routes.js';
import { router as signoffRoutes } from './modules/qc/signoff-routes.js';
import { router as costingRoutes } from './modules/costing/routes.js';
import { router as importRoutes } from './modules/imports/routes.js';
import { router as invoiceRoutes } from './modules/invoices/routes.js';
import { router as employeeRoutes } from './modules/employees/routes.js';
import { router as attendanceRoutes } from './modules/attendance/routes.js';
import { router as payrollRoutes } from './modules/payroll/routes.js';
import { router as itemCategoryRoutes } from './modules/items/category-routes.js';
import { router as backupRoutes } from './modules/backups/routes.js';
import { router as adjustmentRoutes } from './modules/stock/adjustment-routes.js';
import { router as countRoutes } from './modules/stock/count-routes.js';
import { router as transferRoutes } from './modules/stock/transfer-routes.js';
import { router as offcutRoutes } from './modules/stock/offcut-routes.js';
import { router as bendingRoutes } from './modules/stock/bending-routes.js';
import { router as gateRoutes } from './modules/gate/routes.js';
import { router as jobTypeRoutes } from './modules/job-types/routes.js';
import { router as itemRoutes } from './modules/items/routes.js';
import { router as supplierRoutes } from './modules/suppliers/routes.js';
import { router as purchasingRoutes } from './modules/purchasing/routes.js';
import { router as requestRoutes } from './modules/purchasing/request-routes.js';
import { router as materialListRoutes } from './modules/purchasing/material-list-routes.js';
import { router as roleRoutes } from './modules/users/role-routes.js';
import { router as stockRoutes } from './modules/stock/routes.js';
import { router as issueRoutes } from './modules/issues/routes.js';
import { router as siteRoutes } from './modules/sites/routes.js';
import { router as reportRoutes } from './modules/reports/routes.js';
import { router as privacyRoutes, revealUrl } from './modules/privacy/routes.js';

const root = path.resolve(import.meta.dirname, '..');

/** Changes on every start (every deploy): the ?v= on CSS and JS links. */
const startVersion = Date.now().toString(36);

/**
 * On a developer's machine `npm run dev` restarts only for server code, so a change to public/css or public/js
 * would keep the old ?v= and the browser its year-long copy. There the version is the newest change to those
 * files instead (looked at once a second at most). On the server it stays the start time.
 */
let devVersion = { at: 0, v: startVersion };
function assetVersion() {
  if (config.isProd || Date.now() - devVersion.at < 1000) return devVersion.v;
  let newest = 0;
  for (const dir of ['css', 'js']) {
    const folder = path.join(root, 'public', dir);
    for (const f of fs.readdirSync(folder)) newest = Math.max(newest, fs.statSync(path.join(folder, f)).mtimeMs);
  }
  devVersion = { at: Date.now(), v: `${startVersion}${Math.round(newest).toString(36)}` };
  return devVersion.v;
}

export function createApp() {
  const app = express();

  // On the server, nginx (or Caddy) sits in front and handles https. Trusting it lets
  // secure cookies work and gives the real client IP to the login rate limit.
  if (config.isProd) app.set('trust proxy', 1);

  // ---- Views: EJS + shared layouts (src/views/layout.ejs, layout-auth.ejs) ----
  // Two view folders: shared views (layouts, partials, error pages) and modules,
  // so a module renders its own files, e.g. res.render('dashboard/views/index').
  app.set('view engine', 'ejs');
  app.set('views', [path.join(root, 'src/views'), path.join(root, 'src/modules')]);
  app.use(expressLayouts);
  app.set('layout', 'layout');

  // ---- Security headers ----
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        // Alpine.js evaluates its x-data / @click expressions with new Function(),
        // which the browser treats like eval, so it needs 'unsafe-eval'.
        'script-src': ["'self'", "'unsafe-eval'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        // Would break plain-http testing from a tablet on the LAN; Caddy serves https in production.
        'upgrade-insecure-requests': config.isProd ? [] : null,
      },
    },
  }));

  // ---- Compression: pages, CSS, JS and JSON go out gzipped, 4–5× smaller (staff on phone data) ----
  // Images, PDFs and Excel files are already compressed and are left alone; tiny responses too.
  app.use(compression());

  // ---- Defaults every view can rely on, even on an error page shown early ----
  app.use((req, res, next) => {
    Object.assign(res.locals, {
      appName: config.appName, title: config.appName, path: req.path,
      isActive, purchasingTabsFor, stockTabsFor, reportTabsFor, staffTabsFor, SETTINGS_TABS, formatPhone, fmt, revealUrl, assetVersion: assetVersion(), nav: [], user: null, site: null, siteLocked: false, flash: null, csrfToken: '',
    });
    next();
  });

  // ---- Request logging (skip static files to keep the log readable) ----
  app.use(pinoHttp({
    logger,
    autoLogging: { ignore: (req) => /^\/(vendor|css|js|img)\//.test(req.url) },
    customSuccessMessage: (req, res, ms) => `${req.method} ${req.originalUrl} ${res.statusCode} ${Math.round(ms)}ms`,
    customErrorMessage: (req, res, err) => `${req.method} ${req.originalUrl} ${res.statusCode} ${err.message}`,
  }));

  // ---- Static files (before sessions, so images and CSS don't touch the database) ----
  // Pages link CSS and JS as "/css/app.css?v=…" (assetVersion: new on every start, so on every
  // deploy). A versioned file can be kept by the browser for a year: a new deploy changes the
  // link. Font files (linked from inside the font CSS, so unversioned) keep 30 days; anything
  // else is checked with the server each time (a quick 304 when unchanged).
  app.use((req, res, next) => {
    if (req.method === 'GET' && /^\/(css|js|vendor|img)\//.test(req.path)) {
      if (req.query.v) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else if (/\.(woff2?|ttf)$/.test(req.path)) res.setHeader('Cache-Control', 'public, max-age=2592000');
      else res.setHeader('Cache-Control', 'no-cache');
    }
    next();
  });
  // The service worker (installable app, public/sw.js): checked with the server on every visit,
  // so a deploy reaches phones straight away. It may control the whole site.
  app.get('/sw.js', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    next();
  });
  // Our own files, then front-end libraries served straight from node_modules
  // (no copying, no build step; `npm update` updates them).
  const statics = { cacheControl: false }; // the headers above decide
  app.use(express.static(path.join(root, 'public'), statics));
  const vendor = (url, dir) => app.use(url, express.static(path.join(root, 'node_modules', dir), statics));
  vendor('/vendor/bootstrap', 'bootstrap/dist');
  vendor('/vendor/bootstrap-icons', 'bootstrap-icons/font');
  vendor('/vendor/alpinejs', 'alpinejs/dist');
  vendor('/vendor/tom-select', 'tom-select/dist');
  vendor('/vendor/fonts', '@fontsource');

  // For uptime monitors: 503 when the database can't be reached.
  app.get('/health', async (req, res) => {
    const dbUp = await dbIsUp();
    res.status(dbUp ? 200 : 503).json({ ok: dbUp, db: dbUp ? 'up' : 'down' });
  });

  // ---- Forms, sessions, CSRF, logged-in user ----
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(sessionMiddleware);
  app.use(attachUser);
  app.use((req, res, next) => {
    res.locals.nav = req.user ? navFor(req.user) : [];
    // The top-bar search box: only for those the search routes let in (not Gate or Reception).
    res.locals.canSearch = Boolean(req.user && VIEW_CUSTOMERS.some((p) => req.user.can(p)));
    res.locals.csrfToken = generateCsrfToken(req);
    // One-off message after a redirect ("Password changed."), shown once.
    res.locals.flash = req.session.flash ?? null;
    delete req.session.flash;
    next();
  });
  // From 17:00 the gate and reception see how many visitors are still signed in at their site (visitors still in at
  // midnight are cleared automatically and flagged). Only for them (the roles that pick a site at login, not managers
  // and admins, who hold every permission), only after that hour: one small count.
  app.use(async (req, res, next) => {
    res.locals.visitorsStillIn = 0;
    if (req.method !== 'GET' || !req.user?.siteAtLogin || !req.site || !(req.user.can('visitors.gate') || req.user.can('visitors.receive'))) return next();
    if (!visitors.reminderDue()) return next();
    try { res.locals.visitorsStillIn = await visitors.stillIn(req.site.id); } catch { /* the page still opens */ }
    next();
  });
  app.use(replacedLogin);
  app.use(csrfProtection); // checks POST/PUT/PATCH/DELETE; GET pages pass through

  // ---- Routes ----
  app.use(authRoutes);          // /login, /logout: open to everyone
  app.use(requireLogin);        // everything below needs a logged-in user
  app.use(accountRoutes);
  app.use(helpRoutes);
  app.use(printoutRoutes);     // the company stamp, for logged-in users only
  app.use(dashboardRoutes);
  app.use(userRoutes);
  app.use(devRoutes);
  app.use(customerRoutes);
  app.use(vehicleRoutes);
  app.use(searchRoutes);
  app.use(checkinRoutes);
  app.use(movementRoutes);
  app.use(tripRoutes);
  app.use(bookingRoutes);      // before visitorRoutes: /visitors/expected isn't a visitor
  app.use(passRoutes);         // before visitorRoutes: /visitors/passes isn't a visitor
  app.use(visitorRoutes);
  app.use(enquiryRoutes);
  app.use(proformaRoutes);
  app.use(jobRoutes);
  app.use(qcRoutes);
  app.use(signoffRoutes);
  app.use(costingRoutes);
  app.use(importRoutes);
  app.use(invoiceRoutes);
  app.use(employeeRoutes);
  app.use(attendanceRoutes);
  app.use(payrollRoutes);
  app.use(jobTypeRoutes);
  app.use(itemCategoryRoutes); // before itemRoutes: /items/categories isn't an item
  app.use(itemRoutes);
  app.use(supplierRoutes);
  app.use(purchasingRoutes);
  app.use(requestRoutes);
  app.use(materialListRoutes);
  app.use(roleRoutes);
  app.use(adjustmentRoutes);
  app.use(countRoutes);
  app.use(transferRoutes);
  app.use(offcutRoutes);
  app.use(bendingRoutes);
  app.use(gateRoutes);
  app.use(stockRoutes);
  app.use(issueRoutes);
  app.use(siteRoutes);
  app.use(backupRoutes);
  app.use(reportRoutes);
  app.use(privacyRoutes);

  // ---- 404 and errors ----
  app.use((req, res) => {
    res.status(404).render('error', { title: 'Page not found', status: 404, message: "We couldn't find that page. Check the address, or go back to the dashboard." });
  });

  // Express 5 sends errors thrown in async handlers here automatically.
  app.use((err, req, res, next) => {
    let status = err.status ?? err.statusCode ?? 500;
    let message = err.expose ? err.message : (config.isProd ? 'The error has been logged. Try again, and tell the administrator if it keeps happening.' : err.message);
    if (err.code === 'EBADCSRFTOKEN') {
      status = 403;
      message = 'This form has expired. Go back, reload the page and try again.';
    }
    if (status >= 500) req.log.error(err);
    else req.log.warn(err.message);

    res.status(status).render('error', {
      layout: res.locals.user ? 'layout' : 'layout-auth',
      title: status === 403 ? 'No access' : 'Something went wrong',
      status,
      message,
    });
  });

  return app;
}
