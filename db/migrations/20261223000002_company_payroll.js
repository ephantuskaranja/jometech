// One payroll for the whole company each week (user, 2026-12-23): payroll is done as one, not per site.
// A company payroll has no site (site_id null); site payrolls made before this stay as they were.
// Attendance is still confirmed per site and day by its supervisor.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('payrolls', (t) => {
    t.integer('site_id').unsigned().nullable().alter();
  });
  // One company payroll a week: the (site_id, week_start) unique key lets several NULL sites through.
  await knex.raw('ALTER TABLE payrolls ADD COLUMN company_week DATE AS (IF(site_id IS NULL, week_start, NULL)) STORED, ADD UNIQUE KEY payrolls_company_week_unique (company_week)');
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.raw('ALTER TABLE payrolls DROP INDEX payrolls_company_week_unique, DROP COLUMN company_week');
  await knex('payrolls').whereNull('site_id').delete(); // payslips and adjustments go with them
  await knex.schema.alterTable('payrolls', (t) => {
    t.integer('site_id').unsigned().notNullable().alter();
  });
}
