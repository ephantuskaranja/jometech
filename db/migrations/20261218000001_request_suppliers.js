// Purchase requests are back (client request, 2026-12-16). Whoever asks doesn't know the supplier: the manager
// chooses one for each item while approving, which makes the orders. So a request can end up on several orders,
// and which order an item is on is kept per line, not per request.
//
//   pending ──▶ ordered        (declined, or cancelled by whoever asked or by stores)
//
// "Approved, to be ordered by stores" is gone: those requests wait for approval again, for a supplier.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('purchase_request_lines', (t) => {
    t.integer('order_id').unsigned().nullable().references('purchase_orders.id').onDelete('SET NULL');
    t.boolean('left_out').notNullable().defaultTo(false); // the approver left this item out
  });
  await knex.raw('UPDATE purchase_request_lines l JOIN purchase_requests r ON r.id = l.request_id SET l.order_id = r.order_id WHERE r.order_id IS NOT NULL');
  await knex.raw("UPDATE purchase_requests SET updated_at = updated_at, status = 'pending', decided_by = NULL, decided_at = NULL WHERE status = 'approved'");
  await knex.schema.alterTable('purchase_requests', (t) => {
    t.dropForeign('order_id');
    t.dropColumn('order_id');
    t.enum('status', ['pending', 'ordered', 'declined', 'cancelled']).notNullable().defaultTo('pending').alter();
  });
}

/** Back to one order per request: the first one its items are on. @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('purchase_requests', (t) => {
    t.enum('status', ['pending', 'approved', 'declined', 'ordered', 'cancelled']).notNullable().defaultTo('pending').alter();
    t.integer('order_id').unsigned().nullable().references('purchase_orders.id').onDelete('SET NULL');
  });
  await knex.raw('UPDATE purchase_requests r SET r.updated_at = r.updated_at, r.order_id = (SELECT MIN(l.order_id) FROM purchase_request_lines l WHERE l.request_id = r.id)');
  await knex.schema.alterTable('purchase_request_lines', (t) => {
    t.dropForeign('order_id');
    t.dropColumn('order_id');
    t.dropColumn('left_out');
  });
}
