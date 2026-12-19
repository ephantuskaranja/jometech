// Pay by the hour (payroll personnel, 2026-12-19). Staff get an hourly rate in place of the daily rate
// (a 10-hour day: daily ÷ 10). Each attendance day keeps its paid hours and any late penalty, worked out
// when it is saved. Payslips keep hours, rate and penalties; old payslips keep their days × daily rate.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('employees', (t) => {
    t.decimal('hourly_rate', 10, 2).nullable().after('daily_rate');    // KES; seen by managers and admins only
  });
  await knex('employees').whereNotNull('daily_rate').update({ hourly_rate: knex.raw('ROUND(daily_rate / 10, 2)') });
  await knex.schema.alterTable('employees', (t) => t.dropColumn('daily_rate'));

  await knex.schema.alterTable('attendance_days', (t) => {
    t.decimal('paid_hours', 4, 2).nullable().after('hours');           // what pay counts; the supervisor can change it
    t.decimal('late_penalty', 10, 2).notNullable().defaultTo(0).after('paid_hours');
  });

  await knex.schema.alterTable('payslips', (t) => {
    t.decimal('hours', 6, 2).nullable().after('days');                 // null on payslips from before hourly pay
    t.decimal('hourly_rate', 10, 2).nullable().after('daily_rate');
    t.decimal('late_penalties', 10, 2).notNullable().defaultTo(0).after('hourly_rate');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('payslips', (t) => { t.dropColumn('hours'); t.dropColumn('hourly_rate'); t.dropColumn('late_penalties'); });
  await knex.schema.alterTable('attendance_days', (t) => { t.dropColumn('paid_hours'); t.dropColumn('late_penalty'); });
  await knex.schema.alterTable('employees', (t) => t.decimal('daily_rate', 10, 2).nullable().after('category'));
  await knex('employees').whereNotNull('hourly_rate').update({ daily_rate: knex.raw('ROUND(hourly_rate * 10, 2)') });
  await knex.schema.alterTable('employees', (t) => t.dropColumn('hourly_rate'));
}
