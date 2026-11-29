// System → Settings on one page (reworks 2026-11-29): General, Sites, Closed days, Job types & steps and the
// Quality checklist as tabs; one Settings item in the System menu.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { makeUser, loginAs, cleanup } from './helpers.js';

const app = createApp();
let admin, manager;
const menuLinks = (html) => [...html.matchAll(/class="jt-nav-link[^"]*" href="([^"]+)"/g)].map((m) => m[1]);
const activeLink = (html) => [...html.matchAll(/class="jt-nav-link active" href="([^"]+)"/g)].map((m) => m[1]);

before(async () => {
  admin = await loginAs(app, await makeUser(95, ['admin']));
  manager = await loginAs(app, await makeUser(96, ['manager']));
});
after(cleanup);

test('one Settings item in the System menu, in place of five', async () => {
  const links = menuLinks((await admin.get('/').expect(200)).text);
  assert.ok(links.includes('/admin/settings'));
  for (const old of ['/admin/sites', '/admin/closed-days', '/admin/job-types', '/admin/qc-checklist']) assert.ok(!links.includes(old), old);
});

test('each tab is a page of Settings, and Settings stays lit', async () => {
  for (const [url, label] of [['/admin/settings', 'General'], ['/admin/sites', 'Sites'], ['/admin/closed-days', 'Closed days'], ['/admin/job-types', 'Job types &amp; steps'], ['/admin/qc-checklist', 'Quality checklist'], ['/admin/sites/new', null]]) {
    const html = (await admin.get(url).expect(200)).text;
    assert.deepEqual(activeLink(html), ['/admin/settings'], url);
    if (label) {
      assert.match(html, /<h1>Settings<\/h1>/, url);
      assert.match(html, new RegExp(`class="nav-link active" href="${url}" aria-current="page"><span>${label}<`), url);
    }
  }
  assert.match((await admin.get('/admin/sites').expect(200)).text, /href="\/admin\/sites\/new"/, 'the tab’s own button');
});

test('only those who set the system up see it', async () => {
  await manager.get('/admin/sites').expect(403);
  assert.ok(!menuLinks((await manager.get('/').expect(200)).text).includes('/admin/settings'));
});
