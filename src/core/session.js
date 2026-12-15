import session from 'express-session';
import MySQLStoreFactory from 'express-mysql-session';
import { csrfSync } from 'csrf-sync';
import { config } from '../config.js';
import { db } from './db.js';

const MySQLStore = MySQLStoreFactory(session);

const IDLE_MS = config.sessionIdleHours * 60 * 60 * 1000;

// Sessions live in the `sessions` table (created by a migration), so people
// stay logged in when the server restarts.
export const sessionStore = new MySQLStore({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  createDatabaseTable: false,
  clearExpired: true,
  checkExpirationInterval: 15 * 60 * 1000,
  expiration: IDLE_MS, // each request restarts this clock: idle this long → logged out (SESSION_IDLE_HOURS)
});

const expressSession = session({
  name: 'jt.sid',
  secret: config.sessionSecret,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  rolling: true, // send the cookie with every answer, so older logins get the undated one (below)
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd, // https only on the server (behind nginx)
    // No maxAge: the browser drops the cookie when it is closed. The idle limit is kept in the sessions table.
  },
});

export function sessionMiddleware(req, res, next) {
  expressSession(req, res, (err) => {
    if (err) return next(err);
    // Logins from before 2026-12-15 carry a 12-hour cookie: send it again without a date, so they end on closing too.
    if (req.session?.cookie.originalMaxAge) req.session.cookie.maxAge = null;
    next();
  });
}

// CSRF protection: every POST must carry the token from its own page, either
// as a hidden _csrf form field or an x-csrf-token header (fetch calls).
const csrf = csrfSync({
  getTokenFromRequest: (req) => req.body?._csrf ?? req.headers['x-csrf-token'],
});
export const csrfProtection = csrf.csrfSynchronisedProtection;
export const generateCsrfToken = csrf.generateToken;

/**
 * One login per person: a new login ends the older ones. They are emptied rather than deleted, and note
 * when, so the older device's next click can say why it is back at the login page.
 * @param {string} keepSessionId the login just made
 */
export async function replaceSessionsOf(userId, keepSessionId) {
  return db('sessions').whereRaw("JSON_EXTRACT(`data`, '$.userId') = ?", [userId]).whereNot('session_id', keepSessionId)
    .update({ data: db.raw("JSON_OBJECT('cookie', JSON_EXTRACT(`data`, '$.cookie'), 'replacedAt', ?)", [Date.now()]) });
}

/** On a device whose login was replaced, a form or button goes to the login page, which says why (not "form expired"). */
export function replacedLogin(req, res, next) {
  if (req.user || !req.session?.replacedAt || ['GET', 'HEAD'].includes(req.method) || req.path === '/login') return next();
  if (req.accepts(['html', 'json']) === 'json') return res.status(401).json({ error: 'You were logged out: this account logged in on another device.' });
  res.redirect('/login');
}

/**
 * Logs someone out everywhere (their sessions are deleted), except `keepSessionId` (the device
 * they are using now). Used after a password change or reset, so a stolen session stops working.
 */
export async function endSessionsOf(userId, keepSessionId = null) {
  const q = db('sessions').whereRaw("JSON_EXTRACT(`data`, '$.userId') = ?", [userId]);
  if (keepSessionId) q.whereNot('session_id', keepSessionId);
  return q.delete();
}
