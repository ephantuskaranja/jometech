import { tableDefaults } from '../../src/core/schema.js';

// Bending runs (client meeting 2026-11-29): sheets go from the store to the bending area (a third-party bender
// or Jome-Tech's own, the flow is the same), and come back as bent parts, offcuts and waste.
//
//   sent      the sheets leave store stock: "at bending" (status at_bending), at the value they left at
//   returned  bent parts: for a job (charged to it) or into stock (items in "Bent parts"); offcuts back into
//             stock as numbered pieces (offcuts.bending_run_id); waste in sq ft; the bender's charge if any.
//             The parts cost = sheets + charge - offcuts (waste is part of making them).
//   cancelled the sheets come back to the store untouched (only while at bending)

const enumOf = (values) => `ENUM(${values.map((v) => `'${v}'`).join(', ')}) NOT NULL`;
const MOVES = ['receive', 'reverse', 'issue', 'return', 'opening', 'adjust', 'transfer_out', 'transfer_in', 'offcut'];

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.createTable('bending_runs', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.string('number', 20).notNullable().unique();                       // BND-2026-0001
    t.integer('site_id').unsigned().notNullable().references('sites.id');
    t.enum('purpose', ['job', 'stock']).notNullable();
    t.integer('job_id').unsigned().nullable().references('jobs.id').onDelete('SET NULL');
    t.string('bender', 150).notNullable();                                // "Own bending area", or the bender's name
    t.enum('status', ['at_bending', 'returned', 'cancelled']).notNullable().defaultTo('at_bending');
    t.string('notes', 500).nullable();
    t.decimal('sheets_value', 16, 4).notNullable().defaultTo(0);
    t.decimal('bending_charge', 14, 2).notNullable().defaultTo(0);
    t.decimal('offcuts_value', 16, 4).notNullable().defaultTo(0);
    t.decimal('waste_sq_ft', 12, 4).notNullable().defaultTo(0);
    t.decimal('parts_value', 16, 4).notNullable().defaultTo(0);
    t.string('return_note', 500).nullable();
    t.integer('sent_by').unsigned().nullable().references('users.id').onDelete('SET NULL');
    t.datetime('sent_at').notNullable().defaultTo(knex.fn.now());
    t.integer('returned_by').unsigned().nullable().references('users.id').onDelete('SET NULL');
    t.datetime('returned_at').nullable();
    t.string('cancel_reason', 255).nullable();
    t.index(['site_id', 'status']);
    t.index(['job_id']);
  });
  await knex.schema.createTable('bending_run_sheets', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.integer('run_id').unsigned().notNullable().references('bending_runs.id').onDelete('CASCADE');
    t.integer('item_id').unsigned().notNullable().references('items.id');
    t.string('size_key', 40).notNullable();
    t.decimal('length', 10, 2).nullable();
    t.decimal('width', 10, 2).nullable();
    t.enum('size_unit', ['ft', 'mm']).nullable();
    t.decimal('area_sq_ft', 12, 4).nullable();
    t.decimal('quantity', 14, 3).notNullable();                          // pieces
    t.decimal('stock_qty', 16, 3).notNullable();                         // sq ft
    t.decimal('unit_cost', 14, 4).notNullable();
    t.decimal('value', 16, 4).notNullable();
    t.index(['run_id']);
  });
  await knex.schema.createTable('bending_run_parts', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.integer('run_id').unsigned().notNullable().references('bending_runs.id').onDelete('CASCADE');
    t.string('description', 200).notNullable();
    t.decimal('quantity', 14, 3).notNullable();
    t.integer('item_id').unsigned().nullable().references('items.id');  // for stock: the bent part in stock
    t.decimal('value', 16, 4).notNullable().defaultTo(0);
    t.index(['run_id']);
  });
  await knex.schema.alterTable('offcuts', (t) => {
    t.integer('bending_run_id').unsigned().nullable().references('bending_runs.id').onDelete('SET NULL').after('from_job_id');
  });
  await knex.raw(`ALTER TABLE \`offcuts\` MODIFY \`source\` ${enumOf(['job', 'recorded', 'bending'])}`);
  await knex.raw(`ALTER TABLE \`stock_movements\` MODIFY \`type\` ${enumOf([...MOVES, 'bending_out', 'bending_back', 'bending_in'])}`);
  await knex.schema.alterTable('stock_movements', (t) => {
    t.integer('bending_run_id').unsigned().nullable().references('bending_runs.id').onDelete('SET NULL');
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.alterTable('stock_movements', (t) => { t.dropForeign('bending_run_id'); t.dropColumn('bending_run_id'); });
  await knex('stock_movements').whereIn('type', ['bending_out', 'bending_back', 'bending_in']).delete();
  await knex.raw(`ALTER TABLE \`stock_movements\` MODIFY \`type\` ${enumOf(MOVES)}`);
  await knex('offcuts').where({ source: 'bending' }).delete();
  await knex.raw(`ALTER TABLE \`offcuts\` MODIFY \`source\` ${enumOf(['job', 'recorded'])}`);
  await knex.schema.alterTable('offcuts', (t) => { t.dropForeign('bending_run_id'); t.dropColumn('bending_run_id'); });
  await knex.schema.dropTable('bending_run_parts');
  await knex.schema.dropTable('bending_run_sheets');
  await knex.schema.dropTable('bending_runs');
}
