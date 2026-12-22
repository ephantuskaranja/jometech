// Overtime (payroll personnel, 2026-12-21): only when someone clocks out more than an hour (pay rules) after
// the day's end, counted from the end, and only once the supervisor approves it on the attendance day.
// Paid with the week's wages at the hourly rate × the overtime rate (pay rules, 1 to start with).

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('attendance_days', (t) => {
    t.decimal('overtime_offered', 4, 2).notNullable().defaultTo(0); // from the punches, when it qualifies
    t.decimal('overtime_hours', 4, 2).notNullable().defaultTo(0);   // approved: what is paid
    t.integer('overtime_approved_by').unsigned().nullable().references('users.id');
  });
  await knex.schema.alterTable('payslips', (t) => {
    t.decimal('overtime_hours', 5, 2).notNullable().defaultTo(0);
    t.decimal('overtime_rate', 4, 2).notNullable().defaultTo(1);    // × the hourly rate, as the rules said when it was worked out
    t.decimal('overtime_pay', 12, 2).notNullable().defaultTo(0);
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('payslips', (t) => {
    t.dropColumn('overtime_hours'); t.dropColumn('overtime_rate'); t.dropColumn('overtime_pay');
  });
  await knex.schema.alterTable('attendance_days', (t) => {
    t.dropForeign(['overtime_approved_by']);
    t.dropColumn('overtime_offered'); t.dropColumn('overtime_hours'); t.dropColumn('overtime_approved_by');
  });
}
