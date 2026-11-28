// A proforma can go to a prospect (an enquiry's caller who isn't a customer yet): customer_id stays empty,
// the name and phone come from its enquiry. The customer is created, or found by phone, only when the
// proforma is accepted (the enquiry is won), so callers who never buy don't fill the customer list.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('proformas', (t) => {
    t.integer('customer_id').unsigned().nullable().alter();
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  // Only when every proforma has a customer again (accept or delete prospect proformas first).
  await knex.schema.alterTable('proformas', (t) => {
    t.integer('customer_id').unsigned().notNullable().alter();
  });
}
