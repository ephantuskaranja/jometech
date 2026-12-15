// Running costs (client request, 2026-12-15): as many entries in a month as there were payments, each with its
// own day, instead of one amount per cost. `month` stays, always the month of `spent_on`: the totals are by month.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.alterTable('running_costs', (t) => {
    t.date('spent_on').nullable().after('month');
    t.index(['site_id', 'month', 'category'], 'running_costs_site_month_category_index'); // before the unique one goes: the site's foreign key needs an index
  });
  await knex.schema.alterTable('running_costs', (t) => t.dropUnique(['site_id', 'month', 'category']));
  // What was entered as a month's amount becomes one entry: on the day it was typed if that is in the month, else the month's last day.
  await knex.raw(`UPDATE running_costs SET updated_at = updated_at, spent_on = IF(
    DATE_FORMAT(DATE_ADD(created_at, INTERVAL 3 HOUR), '%Y-%m') = month, DATE(DATE_ADD(created_at, INTERVAL 3 HOUR)), LAST_DAY(CONCAT(month, '-01')))`);
  await knex.schema.alterTable('running_costs', (t) => t.date('spent_on').notNullable().alter());
}

/** Back to one amount per cost and month: the entries are added up into the first. @param {import('knex').Knex} knex */
export async function down(knex) {
  const many = await knex('running_costs').select('site_id', 'month', 'category').min({ id: 'id' }).sum({ total: 'amount' })
    .groupBy('site_id', 'month', 'category').having(knex.raw('COUNT(*) > 1'));
  for (const { id, total, ...where } of many) {
    await knex('running_costs').where({ id }).update({ amount: total });
    await knex('running_costs').where(where).whereNot({ id }).delete();
  }
  await knex.schema.alterTable('running_costs', (t) => t.unique(['site_id', 'month', 'category']));
  await knex.schema.alterTable('running_costs', (t) => {
    t.dropIndex(['site_id', 'month', 'category'], 'running_costs_site_month_category_index');
    t.dropColumn('spent_on');
  });
}
