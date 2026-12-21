// The Delivery Note (the release note, laid out like the paper one, 2026-12-21): the condition the vehicle
// is handed over in, one line each ("The unit is in good working condition"), written by the staff releasing it
// and signed for by the collector. Empty on releases made before it.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('vehicle_releases', (t) => {
    t.text('conditions').nullable();
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('vehicle_releases', (t) => {
    t.dropColumn('conditions');
  });
}
