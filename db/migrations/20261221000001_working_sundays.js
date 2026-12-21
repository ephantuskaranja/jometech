import { tableDefaults } from '../../src/core/schema.js';

// Sundays opened for work at a site (special occasions, decided by supervisors and managers, 2026-12-21).
// A Sunday not opened isn't worked: punches on it are flagged and not paid.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.createTable('working_sundays', (t) => {
    tableDefaults(t);
    t.integer('site_id').unsigned().notNullable().references('sites.id');
    t.date('day').notNullable();
    t.string('reason', 255).notNullable();
    t.integer('opened_by').unsigned().nullable().references('users.id').onDelete('SET NULL');
    t.datetime('opened_at').notNullable().defaultTo(knex.fn.now());
    t.primary(['site_id', 'day']);
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.dropTable('working_sundays');
}
