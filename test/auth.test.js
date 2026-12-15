import { test, before, after } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { config } from '../src/config.js';
import { makeUser, loginAs, csrfFrom, cleanup, PASSWORD } from './helpers.js';

const app = createApp();
let adminPhone, techPhone, newPhone;

before(async () => {
  adminPhone = await makeUser(11, ['admin']);
  techPhone = await makeUser(12, ['technician']);
  newPhone = await makeUser(13, ['sales'], { mustChangePassword: true });
});
after(cleanup);

async function tryLogin(identifier, password) {
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const res = await agent.post('/login').type('form').send({ _csrf: csrfFrom(page.text), identifier, password });
  return { agent, res };
}

test('pages need login and send you back afterwards', async () => {
  const res = await request(app).get('/account/password').expect(302);
  assert.equal(res.headers.location, '/login?next=%2Faccount%2Fpassword');
});

test('logs in with the phone number in any common format', async () => {
  for (const format of ['0700000011', '+254 700 000 011', '700000011']) {
    const { res } = await tryLogin(format, PASSWORD);
    assert.equal(res.status, 302, format);
    assert.equal(res.headers.location, '/');
  }
});

test('wrong password shows one message and keeps the phone number', async () => {
  const { res } = await tryLogin(adminPhone, 'nope');
  assert.equal(res.status, 401);
  assert.match(res.text, /don’t match/);
  assert.match(res.text, /value="0700000011"/);
});

test('unknown phone gets the same message as a wrong password', async () => {
  const { res } = await tryLogin('0799999999', 'nope');
  assert.equal(res.status, 401);
  assert.match(res.text, /don’t match/);
});

test('five wrong passwords lock the account', async () => {
  const phone = await makeUser(14, ['sales']);
  for (let i = 0; i < 5; i++) await tryLogin(phone, 'wrong');
  const { res } = await tryLogin(phone, PASSWORD);
  assert.equal(res.status, 401);
  assert.match(res.text, /Too many wrong passwords/);
});

test('a form without the CSRF token is refused', async () => {
  const res = await request(app).post('/login').type('form').send({ identifier: adminPhone, password: PASSWORD });
  assert.equal(res.status, 403);
  assert.match(res.text, /This form has expired/);
});

test('menu shows only what the role may use', async () => {
  const admin = await loginAs(app, adminPhone);
  const tech = await loginAs(app, techPhone);
  const adminPage = (await admin.get('/').expect(200)).text;
  const techPage = (await tech.get('/').expect(200)).text;
  const menu = (html) => [...html.matchAll(/class="jt-nav-link[^"]*"[^>]*>\s*<i[^>]*><\/i><span>([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.ok(menu(adminPage).includes('Staff'), 'Attendance, Payroll and Employees are tabs of Staff');
  assert.ok(menu(adminPage).includes('Users'));
  assert.ok(!menu(adminPage).includes('Data'), 'backups and import (Data) are the System Administrator’s');
  assert.deepEqual(menu(techPage), ['Dashboard', 'Jobs', 'User guide', 'Training sheets']);
});

test('a new account must change its password first', async () => {
  const agent = await loginAs(app, newPhone);
  const res = await agent.get('/').expect(302);
  assert.equal(res.headers.location, '/account/password');

  const page = await agent.get('/account/password').expect(200);
  await agent.post('/account/password').type('form')
    .send({ _csrf: csrfFrom(page.text), current: PASSWORD, password: 'my-own-pass-9', confirm: 'my-own-pass-9' })
    .expect(302);
  await agent.get('/').expect(200);
  const { res: oldPassword } = await tryLogin(newPhone, PASSWORD);
  assert.equal(oldPassword.status, 401);
});

test('theme choice is saved to the account', async () => {
  const agent = await loginAs(app, adminPhone);
  const page = await agent.get('/');
  await agent.post('/account/theme').set('x-csrf-token', csrfFrom(page.text)).send({ theme: 'dark' }).expect(200);
  const user = await db('users').where({ phone: '+254700000011' }).first('theme');
  assert.equal(user.theme, 'dark');
  assert.match((await agent.get('/')).text, /data-user-theme="dark"/);
});

test('log out ends the session', async () => {
  const agent = await loginAs(app, adminPhone);
  const page = await agent.get('/');
  assert.match(page.text, /\/js\/session\.js\?v=\w+" data-mode="app" data-csrf="[^"]+"/); // logs out when the app was closed
  assert.match(page.text, /action="\/logout"[\s\S]*?:disabled="busy"[\s\S]*?Logging out…/); // spinner, and locked once tapped
  await agent.post('/logout').set('x-csrf-token', csrfFrom(page.text)).expect(302); // as that script does
  await agent.get('/').expect(302);
});

// ---------- how long a login lasts (2026-12-15) ----------

const sessionCookie = (res) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('jt.sid=')) ?? '';
const sessionsOf = async (phone) => {
  const user = await db('users').where('phone', 'like', `%${phone.slice(1)}`).first('id');
  return db('sessions').whereRaw("JSON_EXTRACT(`data`, '$.userId') = ?", [user.id]);
};

test('closing the browser logs out: the login cookie has no date, so the browser drops it', async () => {
  const { agent, res } = await tryLogin(techPhone, PASSWORD);
  for (const r of [res, await agent.get('/').expect(200)]) {
    assert.match(sessionCookie(r), /^jt\.sid=/);
    assert.doesNotMatch(sessionCookie(r), /Expires|Max-Age/i);
  }
});

test('a new login ends the older one, and the older device is told why', async () => {
  const old = await loginAs(app, techPhone);
  const csrf = csrfFrom((await old.get('/').expect(200)).text);
  const other = await loginAs(app, adminPhone);
  const latest = await loginAs(app, techPhone);

  // Pressing a button on the old device: to the login page, not "This form has expired".
  await old.post('/account/theme').type('form').send({ _csrf: csrf, theme: 'dark' }).expect(302).expect('Location', '/login');
  await old.post('/account/theme').set('x-csrf-token', csrf).set('Accept', 'application/json').send({ theme: 'dark' }).expect(401);
  await old.get('/').expect(302).expect('Location', /^\/login/);
  const page = (await old.get('/login').expect(200)).text;
  assert.match(page, /your account logged in on another device \(\d/);
  assert.equal((await sessionsOf(techPhone)).length, 1);

  await latest.get('/').expect(200);
  await other.get('/').expect(200); // other people stay logged in
  assert.doesNotMatch((await request(app).get('/login')).text, /another device/);

  // The old device can log in again, and that ends the other.
  await old.post('/login').type('form').send({ _csrf: csrfFrom(page), identifier: techPhone, password: PASSWORD }).expect(302);
  await old.get('/').expect(200);
  await latest.get('/').expect(302);
});

test('idle too long logs out; using the app restarts the clock', async () => {
  await sessionsOf(techPhone).then((rows) => db('sessions').whereIn('session_id', rows.map((r) => r.session_id)).delete());
  const { agent } = await tryLogin(techPhone, PASSWORD);
  const now = () => Math.round(Date.now() / 1000);
  const [{ session_id: id }] = await sessionsOf(techPhone);
  await db('sessions').where({ session_id: id }).update({ expires: now() + 60 });
  await agent.get('/').expect(200);
  const left = Number((await db('sessions').where({ session_id: id }).first('expires')).expires) - now();
  assert.ok(Math.abs(left - config.sessionIdleHours * 3600) < 30, `a click gives the full idle time again (${left} s)`);
  await db('sessions').where({ session_id: id }).update({ expires: now() - 5 });
  await agent.get('/').expect(302).expect('Location', /^\/login/);
});

test('a login from before the change gets the undated cookie on its next page', async () => {
  await sessionsOf(techPhone).then((rows) => db('sessions').whereIn('session_id', rows.map((r) => r.session_id)).delete());
  const { agent } = await tryLogin(techPhone, PASSWORD);
  const [row] = await sessionsOf(techPhone);
  const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  const ms = 12 * 60 * 60 * 1000;
  Object.assign(data.cookie, { originalMaxAge: ms, expires: new Date(Date.now() + ms).toISOString() });
  await db('sessions').where({ session_id: row.session_id }).update({ data: JSON.stringify(data) });
  const res = await agent.get('/').expect(200);
  assert.match(sessionCookie(res), /^jt\.sid=/);
  assert.doesNotMatch(sessionCookie(res), /Expires|Max-Age/i);
});

test('many people logging in from one address are not blocked; wrong passwords are', async () => {
  const from = (password, n) => {
    const agent = request.agent(app);
    return agent.get('/login').then((page) => agent.post('/login').type('form').send({ _csrf: csrfFrom(page.text), identifier: n === undefined ? techPhone : `07110000${10 + n}`, password }));
  };
  for (let i = 0; i < 22; i += 1) assert.equal((await from(PASSWORD)).status, 302, `login ${i + 1}`);
  let blocked = false;
  for (let i = 0; i < 21 && !blocked; i += 1) blocked = (await from('wrong-guess', i)).status === 429;
  assert.ok(blocked, 'guessing is stopped within 20 wrong tries');
});

// public/js/session.js does the rest in the browser (a closed app whose cookie the browser kept).
test('the login page says when it was closing the app that logged out', async () => {
  const login = await request(app).get('/login').expect(200);
  assert.match(login.text, /session\.js\?v=\w+" data-mode="login"/);
  assert.doesNotMatch(login.text, /because the app was closed/);
  const closed = await request(app).get('/login?closed=1&next=%2Finventory').expect(200);
  assert.match(closed.text, /You were logged out because the app was closed for more than 10 seconds/);
  assert.match(closed.text, /name="next" value="\/inventory"/);
});

test('every standalone print page has the close check too', async () => {
  const root = new URL('../src/modules/', import.meta.url);
  const pages = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.ejs'));
  let found = 0;
  for (const f of pages) {
    const html = await readFile(new URL(f.replaceAll('\\', '/'), root), 'utf8');
    if (!html.includes('<head>')) continue;
    found += 1;
    assert.match(html, /partials\/session-script/, f);
  }
  assert.ok(found >= 9);
});
