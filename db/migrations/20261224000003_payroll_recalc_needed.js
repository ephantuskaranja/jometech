// Days on a prepared payroll are locked (the client's choice, 2026-12-22): reopening one needs a manager with
// a reason, and the payroll can't be checked or approved until it is worked out again with the change.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('payrolls', (t) => {
    t.string('recalc_needed', 255).nullable(); // which day was reopened, by whom and why; cleared by Work it out again
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('payrolls', (t) => { t.dropColumn('recalc_needed'); });
}
