// A delivery the gate didn't log (the guard was away): stores log it themselves so they can receive the goods.
// Marked as a gate override, with the reason, so it can always be traced (reworks 2026-11-30).

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('gate_deliveries', (t) => {
    t.boolean('gate_override').notNullable().defaultTo(false).after('note');
    t.string('override_reason', 255).nullable().after('gate_override');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('gate_deliveries', (t) => {
    t.dropColumn('override_reason');
    t.dropColumn('gate_override');
  });
}
