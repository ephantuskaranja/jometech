// Offcuts: where the pieces are coming from, in the storekeeper's words, e.g. "Old truck body, KBX 123A"
// (client request 2026-12-14). Needed when they aren't from a job; from a job it adds detail to the job number.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('offcuts', (t) => {
    t.string('coming_from', 150).nullable().after('bending_run_id');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('offcuts', (t) => {
    t.dropColumn('coming_from');
  });
}
