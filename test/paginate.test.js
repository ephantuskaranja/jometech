// Pages for long tables (reworks 2026-11-29): public/js/paginate.js on every page; 5 rows to start; tables
// filtered live as you type (visitors) are left whole.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let admin;
before(async () => { admin = await loginAs(app, await makeUser(94, ['admin'])); });
after(cleanup);

test('every page loads the pager; it starts at 5 rows and offers 5, 10, 25, 50 and All', async () => {
  assert.match((await admin.get('/customers').expect(200)).text, /<script src="\/js\/paginate\.js\?v=/);
  const js = fs.readFileSync(new URL('../public/js/paginate.js', import.meta.url), 'utf8');
  assert.match(js, /const DEFAULT = 5;/);
  assert.match(js, /const SIZES = \[5, 10, 25, 50, 0\]/);
  assert.match(js, /raw !== null/, 'nothing saved yet means 5, not All');
  await admin.get('/js/paginate.js').expect(200);
});

test('tables filtered as you type keep all their rows', async () => {
  for (const view of ['index', 'expected', 'passes']) {
    const src = fs.readFileSync(new URL(`../src/modules/visitors/views/${view}.ejs`, import.meta.url), 'utf8');
    assert.match(src, /<table class="table jt-table[^"]*" data-paginate="off">/, view);
  }
  await admin.get('/visitors').expect(200);
});
