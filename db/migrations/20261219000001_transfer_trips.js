// Stock sent in one of our own vehicles (tester's request, 2026-12-19): the transfer records the trip it made
// (Vehicles → Trips), so the pickup's run to the other site is logged without typing it twice.
//
//   trips ──< stock_transfers.trip_id      several transfers can ride on one trip (same vehicle, day and driver)

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('stock_transfers', (t) => {
    t.integer('trip_id').unsigned().nullable().references('trips.id').onDelete('SET NULL');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('stock_transfers', (t) => {
    t.dropForeign(['trip_id']);
    t.dropColumn('trip_id');
  });
}
