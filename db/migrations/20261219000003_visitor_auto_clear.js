// Visitors still signed in at midnight are cleared out automatically (tester's request, 2026-12-19), and
// marked so: nobody saw them leave, so the gate's miss stays visible and the next morning someone checks.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('visitors', (t) => {
    t.boolean('auto_cleared').notNullable().defaultTo(false).after('cleared_by');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('visitors', (t) => t.dropColumn('auto_cleared'));
}
