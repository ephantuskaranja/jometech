// To check → "Pay full day" (user, 2026-12-23): someone who worked less than a full day can be paid one when that
// was agreed, with the reason in the note. The punches' hours stay (attendance_days.hours) beside the paid hours.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('attendance_days', (t) => {
    t.boolean('full_day').notNullable().defaultTo(false);
    t.integer('full_day_by').unsigned().nullable().references('id').inTable('users').onDelete('SET NULL');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('attendance_days', (t) => {
    t.dropForeign(['full_day_by']);
    t.dropColumn('full_day');
    t.dropColumn('full_day_by');
  });
}
