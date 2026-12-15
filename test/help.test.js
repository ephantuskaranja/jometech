// The guides in the app: the user guide for everyone logged in, the test guide for admins.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup } from './helpers.js';
import { ROLES } from '../src/core/permissions.js';
import { FLOW, SUPPLY, SHEETS } from '../src/modules/help/training.js';

const app = createApp();
let gate, admin;

before(async () => {
  gate = await loginAs(app, await makeUser(95, ['gate']));
  admin = await loginAs(app, await makeUser(96, ['admin']));
});
after(cleanup);

test('the user guide opens for anyone logged in, from the menu', async () => {
  await request(app).get('/help/user-guide').expect(302); // to the login page
  const res = await gate.get('/help/user-guide').expect(200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.match(res.headers['content-disposition'], /^inline/);
  const home = (await gate.get('/')).text;
  assert.match(home, /href="\/help\/user-guide" target="_blank"/);
  assert.doesNotMatch(home, /\/help\/test-guide/);
});

test('the test guide is for admins only', async () => {
  await gate.get('/help/test-guide').expect(403);
  const res = await admin.get('/help/test-guide').expect(200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.match((await admin.get('/')).text, /href="\/help\/test-guide"/);
  await admin.get('/help/nothing-here').expect(404);
});

test('training sheets: the flow and your own role first, then whichever roles are ticked', async () => {
  await request(app).get('/help/training').expect(302); // to the login page
  const mine = (await gate.get('/help/training').expect(200)).text;
  assert.match(mine, /A job, from start to end/);
  assert.match(mine, /<h1>Gate<\/h1>/);
  assert.doesNotMatch(mine, /<h1>Storekeeper<\/h1>/);
  assert.match((await gate.get('/')).text, /href="\/help\/training" target="_blank"/);

  const two = (await admin.get('/help/training?show=1&role=sales&role=storekeeper&role=nobody').expect(200)).text;
  assert.deepEqual([...two.matchAll(/<h1>(.+?)<\/h1>/g)].map((m) => m[1]), ['Sales', 'Storekeeper']);
  assert.match(two, /Sent, Waiting for goods/);
  assert.match((await admin.get('/help/training?show=1').expect(200)).text, /Tick at least one page/);
});

test('training sheets cover every role, and name only menus and buttons the app has', () => {
  assert.deepEqual(Object.keys(SHEETS).sort(), ROLES.map((r) => r.key).sort());
  for (const step of [...FLOW, ...SUPPLY]) assert.ok(step.roles.every((r) => SHEETS[r]), step.title);
  // What a role's page marks as its part is what the flow says it does.
  for (const [role, sheet] of Object.entries(SHEETS)) {
    const flow = FLOW.flatMap((s, i) => (s.roles.includes(role) ? [i + 1] : []));
    for (const n of flow) assert.ok(sheet.steps.includes(n), `${role}: step ${n}`);
  }
  const files = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((f) => f.isFile() && /\.(ejs|js)$/.test(f.name) && !f.name.startsWith('training')).map((f) => path.join(f.parentPath, f.name));
  const app = [...files('src'), 'public/js/app.js'].map((f) => readFileSync(f, 'utf8')).join('\n').replaceAll('&amp;', '&');
  const named = [...JSON.stringify(SHEETS).matchAll(/\*\*(.+?)\*\*/g)].map((m) => m[1]);
  assert.ok(named.length > 50);
  assert.deepEqual([...new Set(named)].filter((name) => !app.includes(name)), []);
});
