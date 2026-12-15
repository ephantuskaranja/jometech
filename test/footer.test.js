import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
const COPYRIGHT = `Copyright &copy; ${new Date().getFullYear()}. Switch Reality Ltd.`;

let manager;
before(async () => {
  manager = await loginAs(app, await makeUser(91, ['manager']));
});
after(async () => {
  await cleanup();
  await db.destroy();
});

test('the login page carries the copyright line', async () => {
  const res = await request(app).get('/login').expect(200);
  assert.match(res.text, /<footer class="jt-footer jt-footer-auth">/);
  assert.ok(res.text.includes(COPYRIGHT), 'copyright text');
  assert.ok(res.text.includes('All rights reserved.'));
  assert.ok(res.text.includes('0724 401 515'), 'support number');
});

test('signed-in pages carry the copyright line under the content', async () => {
  const res = await manager.get('/').expect(200);
  assert.ok(res.text.includes(COPYRIGHT), 'copyright text');
  assert.ok(res.text.includes('0724 401 515'), 'support number');
  // after the page content, inside the main column
  assert.ok(res.text.indexOf('<footer class="jt-footer">') > res.text.indexOf('</main>'));
});
