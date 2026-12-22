// A full day pays the full daily rate whatever the day (payroll personnel, 2026-12-23): Saturday is 8.5 hours
// and a Sunday opened for work 8.25, against 10 on a weekday. Each day's hours count as their share of that
// day: pay_hours = hours × (a weekday's full hours ÷ that day's full hours). Wages = pay_hours × hourly rate.
// Null on payslips from before: their hours are what was paid.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('payslips', (t) => {
    t.decimal('pay_hours', 8, 4).nullable();
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('payslips', (t) => { t.dropColumn('pay_hours'); });
}
