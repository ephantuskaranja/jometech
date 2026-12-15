import { Router } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpError } from '../../core/validate.js';
import { ROLES } from '../../core/permissions.js';
import { FLOW, LOOP, SUPPLY, ALONGSIDE, BASICS, SHEETS } from './training.js';

// The guides, always at hand: the PDFs kept in docs/ (refreshed with the guides, deployed with the app).
// User guide for everyone logged in; the test guide for admins (it is for whoever tests the modules).

export const router = Router();
const docs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../docs');

const GUIDES = {
  'user-guide': { file: 'Jome-Tech User Guide.pdf', adminOnly: false },
  'test-guide': { file: 'Jome-Tech Test Guide for Modules.pdf', adminOnly: true },
};

// Training sheets, to print: the whole flow on one page, then a page per role ticked. Opens on the
// reader's own role; whoever trains the team ticks the others.
router.get('/help/training', (req, res) => {
  const names = Object.fromEntries(ROLES.map((r) => [r.key, r.name]));
  const asked = 'show' in req.query; // the form was used, even with everything unticked
  const wanted = asked ? [].concat(req.query.role ?? []).map(String) : req.user.roles.map((r) => r.key);
  // In the order the work goes round, not the order they were ticked.
  const chosen = Object.keys(SHEETS).filter((key) => wanted.includes(key));
  res.render('help/views/training', {
    layout: false, title: 'Training sheets', names, chosen,
    withFlow: asked ? req.query.flow === '1' : true,
    flow: FLOW, loop: LOOP, supply: SUPPLY, alongside: ALONGSIDE, basics: BASICS, sheets: SHEETS,
  });
});

router.get('/help/:guide', (req, res, next) => {
  const guide = GUIDES[req.params.guide];
  if (!guide) return next();
  if (guide.adminOnly && !req.user.isAdmin) throw httpError(403, 'The test guide is for admins.');
  // Opens in the browser's PDF viewer (read, print, download); always the copy just deployed.
  res.set('Cache-Control', 'no-cache');
  res.sendFile(guide.file, { root: docs, headers: { 'Content-Disposition': `inline; filename="${guide.file}"` } }, (err) => {
    if (err) next(err.status === 404 ? httpError(404, 'The guide isn’t on this server yet.') : err);
  });
});
