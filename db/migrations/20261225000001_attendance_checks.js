// Attendance → To check gets actions (user, 2026-12-22): a late arrival can be excused (no late deduction that
// day, with the reason in the note), and a row someone has looked at is marked checked so it leaves To check.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('attendance_days', (t) => {
    t.boolean('late_excused').notNullable().defaultTo(false);
    t.integer('late_excused_by').unsigned().nullable().references('id').inTable('users').onDelete('SET NULL');
    t.integer('checked_by').unsigned().nullable().references('id').inTable('users').onDelete('SET NULL');
    t.datetime('checked_at').nullable();
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('attendance_days', (t) => {
    t.dropForeign(['late_excused_by']);
    t.dropForeign(['checked_by']);
    t.dropColumn('late_excused');
    t.dropColumn('late_excused_by');
    t.dropColumn('checked_by');
    t.dropColumn('checked_at');
  });
}
