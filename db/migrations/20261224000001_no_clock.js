// Staff who don't clock in (office staff, 2026-12-23): no punches are needed. On each attendance day at their
// site they come already marked Present, a full day; the supervisor changes it only when they were away.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('employees', (t) => {
    t.boolean('no_clock').notNullable().defaultTo(false);
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('employees', (t) => { t.dropColumn('no_clock'); });
}
