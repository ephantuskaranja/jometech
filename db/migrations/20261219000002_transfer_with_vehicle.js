// Stock going with a customer's vehicle sent to the other site (tester's request, 2026-12-19): the transfer
// rides on that vehicle's move, so the guard clears both out (and logs both in) with one tap.
//
//   vehicle_movements ──< stock_transfers.movement_id      cleared when the move is cancelled before it leaves

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('stock_transfers', (t) => {
    t.integer('movement_id').unsigned().nullable().references('vehicle_movements.id').onDelete('SET NULL');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('stock_transfers', (t) => {
    t.dropForeign(['movement_id']);
    t.dropColumn('movement_id');
  });
}
