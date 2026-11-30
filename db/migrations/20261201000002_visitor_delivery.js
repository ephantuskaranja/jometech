// A driver signed in at the gate as a visitor for a Delivery: the same entry logs the delivery (DLV) against its
// purchase order, or as no order, so stores can receive it. The visitor keeps a link to that delivery (reworks 2026-11-30).

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('visitors', (t) => {
    t.integer('delivery_id').unsigned().nullable().references('gate_deliveries.id').onDelete('SET NULL');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('visitors', (t) => {
    t.dropForeign(['delivery_id']);
    t.dropColumn('delivery_id');
  });
}
