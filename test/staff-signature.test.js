// Account → My signature: drawn on the pad, or a scan or photo cleaned up in the browser (client request 2026-12-14).
// Both arrive as the same PNG; the server checks it, keeps it, and prints it on the person's documents.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/core/db.js';
import { makeUser, loginAs, csrfFrom, cleanup } from './helpers.js';

const app = createApp();
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
let agent, userId;

async function post(url, fields = {}) {
  const csrf = csrfFrom((await agent.get('/account/signature')).text);
  return agent.post(url).type('form').send({ _csrf: csrf, ...fields });
}

before(async () => {
  const phone = await makeUser(41, ['storekeeper']);
  agent = await loginAs(app, phone);
  userId = (await db('users').where('phone', 'like', '%700000041').first('id')).id;
});

after(async () => {
  await post('/account/signature/delete'); // takes the file away too
  await cleanup();
});

test('the page offers drawing, or uploading a scan or photo', async () => {
  const page = (await agent.get('/account/signature').expect(200)).text;
  assert.match(page, /x-data="signaturePad"/);
  assert.match(page, /Upload a scan or photo/);
  assert.match(page, /name="source" value="upload"/);
});

test('an uploaded signature is saved like a drawn one, and the record says it came from a picture', async () => {
  let res = await post('/account/signature', { source: 'upload', signature: '' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Choose a photo or scan of your signature first/);
  assert.match(res.text, /class="form-control is-invalid" type="file"/, 'the message is for the upload box, not the pad');
  res = await post('/account/signature', { source: 'upload', signature: 'data:image/png;base64,PHN2Zz48L3N2Zz4=' });
  assert.equal(res.status, 422, 'not a PNG');
  assert.match(res.text, /The picture didn’t come through/);

  res = await post('/account/signature', { source: 'upload', signature: PNG });
  assert.equal(res.status, 302);
  const u = await db('users').where({ id: userId }).first('signature_path');
  assert.match(u.signature_path, /^signatures\/\d{4}\/\d{2}\/[0-9a-f]+\.png$/);
  await agent.get(`/staff-signatures/${userId}.png`).expect(200).expect('Content-Type', /image\/png/);
  const entry = await db('audit_log').where({ entity: 'user', entity_id: userId, action: 'signature_saved' }).orderBy('id', 'desc').first();
  assert.match(entry.summary, /from a scan or photo/);
});

test('drawn on the pad: the pad’s own messages, as before', async () => {
  const res = await post('/account/signature', { signature: '' });
  assert.equal(res.status, 422);
  assert.match(res.text, /Sign in the box above/);
  assert.equal((await post('/account/signature', { signature: PNG })).status, 302);
  const entry = await db('audit_log').where({ entity: 'user', entity_id: userId, action: 'signature_saved' }).orderBy('id', 'desc').first();
  assert.equal(entry.summary, 'Saved their signature for documents');
});
