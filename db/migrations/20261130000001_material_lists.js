import { tableDefaults, timestamps } from '../../src/core/schema.js';

// Material lists (client meeting 2026-11-29, item 4b): saved sets of materials for a kind of build
// ("New tipper body"), loaded into a purchase request and multiplied ("× 2" for two bodies).

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.createTable('material_lists', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.string('name', 80).notNullable().unique();
    t.string('description', 255).nullable();                               // e.g. Tipper body, 6 m, 5 mm floor
    t.integer('created_by').unsigned().nullable().references('users.id').onDelete('SET NULL');
    timestamps(t, knex);
  });
  await knex.schema.createTable('material_list_lines', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.integer('list_id').unsigned().notNullable().references('material_lists.id').onDelete('CASCADE');
    t.smallint('sort_order').unsigned().notNullable();
    t.integer('item_id').unsigned().notNullable().references('items.id');
    t.decimal('quantity', 14, 3).notNullable();                            // for one build; pieces, for a plate
    t.decimal('length', 10, 2).nullable();
    t.decimal('width', 10, 2).nullable();
    t.enum('size_unit', ['ft', 'mm']).nullable();
    t.decimal('area_sq_ft', 12, 4).nullable();                             // of one piece
    t.index(['list_id', 'sort_order']);
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.dropTable('material_list_lines');
  await knex.schema.dropTable('material_lists');
}
