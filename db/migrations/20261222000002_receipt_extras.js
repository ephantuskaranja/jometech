// Goods received beyond the order (tester's request, 2026-12-21): stores may receive more than is left on a
// line, with a warning and the reason, but the extra stays out of stock until a manager approves it. Approved:
// it goes into stock at the line's price and its cost is added to the GRN. Refused: it goes back to the supplier.
// A manager receiving it approves it on the spot.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('goods_receipts', (t) => {
    t.string('extra_reason', 255).nullable();
  });
  await knex.schema.alterTable('goods_receipt_lines', (t) => {
    t.decimal('extra_qty', 12, 3).notNullable().defaultTo(0);   // beyond what was left on the order line
    t.string('extra_status', 10).nullable();                     // waiting | accepted | refused; null = no extra
    t.integer('extra_decided_by').unsigned().nullable().references('users.id');
    t.datetime('extra_decided_at').nullable();
    t.string('extra_note', 255).nullable();                      // why it was refused
    t.index(['extra_status']);
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('goods_receipt_lines', (t) => {
    t.dropForeign(['extra_decided_by']);
    t.dropIndex(['extra_status']);
    t.dropColumn('extra_qty'); t.dropColumn('extra_status'); t.dropColumn('extra_decided_by'); t.dropColumn('extra_decided_at'); t.dropColumn('extra_note');
  });
  await knex.schema.alterTable('goods_receipts', (t) => {
    t.dropColumn('extra_reason');
  });
}
