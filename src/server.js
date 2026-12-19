import { createApp } from './app.js';
import { config } from './config.js';
import { logger } from './core/logger.js';
import { db, dbIsUp } from './core/db.js';
import { Cron } from 'croner';
import { markInterrupted, nightly } from './modules/backups/service.js';
import { autoClear } from './modules/visitors/service.js';

const app = createApp();

const server = app.listen(config.port, async (err) => {
  if (err) throw err;
  logger.info(`${config.appName} running at http://localhost:${config.port}`);

  console.log(`Server starting on port ${config.port}`);
  // Say so straight away if the database settings in .env are wrong.
  if (await dbIsUp()) {
    logger.info(`Connected to MySQL database "${config.db.database}"`);
    await markInterrupted().catch((e) => logger.error(`Backups: ${e.message}`));
    await clearVisitors(); // the app may have been down at midnight
  } else logger.warn(`Cannot reach MySQL at ${config.db.host}:${config.db.port} as "${config.db.user}". Check the DB_* settings in .env`);
});

// Nightly database backup at 01:00 Nairobi time, then old nightly ones are cleared out (7 days, 4 weeks, 12 months).
// protect: a slow backup never overlaps the next run.
const nightlyBackup = new Cron('0 1 * * *', { timezone: config.timezone, protect: true, name: 'nightly-backup' }, nightly);

// Visitors the gate forgot to clear out are cleared at midnight, marked as such (visitors/service.js autoClear).
async function clearVisitors() {
  try {
    const n = await autoClear();
    if (n) logger.info(`Visitors: ${n} still signed in from before today, cleared automatically`);
  } catch (e) { logger.error(`Visitors auto clear-out: ${e.message}`); }
}
const midnightVisitors = new Cron('0 0 * * *', { timezone: config.timezone, protect: true, name: 'visitors-auto-clear' }, clearVisitors);

// Finish in-flight requests, then close the database pool, before exiting
// (systemd / PM2 send SIGTERM on restart).
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    nightlyBackup.stop();
    midnightVisitors.stop();
    server.close(async () => {
      await db.destroy();
      process.exit(0);
    });
  });
}
