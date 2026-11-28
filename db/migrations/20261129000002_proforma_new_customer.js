// A proforma straight to someone who isn't a customer yet, with no enquiry (client meeting 2026-11-29:
// Enquiries are hidden, work starts at Proformas): their name and phone are kept on the proforma.
// They become a customer (found by phone, or added) only when the proforma is accepted.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('proformas', (t) => {
    t.string('prospect_name', 150).nullable().after('customer_id');
    t.string('prospect_phone', 20).nullable().after('prospect_name');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('proformas', (t) => {
    t.dropColumn('prospect_name');
    t.dropColumn('prospect_phone');
  });
}
