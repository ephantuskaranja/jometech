import { tableDefaults } from '../../src/core/schema.js';

// Offcuts (client meeting 2026-11-29, critical for Jome-Tech): what is left of a plate after cutting or
// bending goes back into stock, traceable piece by piece.
//
//   An offcut is the SAME plate item with its own size, one numbered piece (OFC-2026-0001). It is stock
//   like any sheet: its own stock_balances line (size_key = its number, quantity 1), valued at its area x
//   the plate's average cost per sq ft. Where it came from: a job (the job's material cost goes down by
//   its value), later a bending run, or recorded as already in the store. Where it went: issued to a job
//   (status used), or back in stock if that issue is returned.

const enumOf = (values) => `ENUM(${values.map((v) => `'${v}'`).join(', ')}) NOT NULL`;
const BEFORE = ['receive', 'reverse', 'issue', 'return', 'opening', 'adjust', 'transfer_out', 'transfer_in'];

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.createTable('offcuts', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.string('number', 20).notNullable().unique();                       // OFC-2026-0001
    t.integer('site_id').unsigned().notNullable().references('sites.id');
    t.integer('item_id').unsigned().notNullable().references('items.id'); // the plate it is cut from
    t.decimal('length', 10, 2).notNullable();
    t.decimal('width', 10, 2).notNullable();
    t.enum('size_unit', ['ft', 'mm']).notNullable();
    t.decimal('area_sq_ft', 12, 4).notNullable();
    t.decimal('unit_cost', 14, 4).notNullable();                          // per sq ft when it came back
    t.decimal('value', 16, 4).notNullable();
    t.enum('source', ['job', 'recorded']).notNullable();                  // later: 'bending'
    t.integer('from_job_id').unsigned().nullable().references('jobs.id').onDelete('SET NULL');
    t.string('note', 255).nullable();
    t.enum('status', ['in_stock', 'used']).notNullable().defaultTo('in_stock');
    t.integer('used_job_id').unsigned().nullable().references('jobs.id').onDelete('SET NULL');
    t.integer('used_issue_id').unsigned().nullable().references('material_issues.id').onDelete('SET NULL');
    t.datetime('used_at').nullable();
    t.integer('created_by').unsigned().nullable().references('users.id').onDelete('SET NULL');
    t.datetime('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['site_id', 'status']);
    t.index(['from_job_id']);
  });
  await knex.raw(`ALTER TABLE \`stock_movements\` MODIFY \`type\` ${enumOf([...BEFORE, 'offcut'])}`);
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex('stock_movements').where({ type: 'offcut' }).delete();
  await knex.raw(`ALTER TABLE \`stock_movements\` MODIFY \`type\` ${enumOf(BEFORE)}`);
  await knex.schema.dropTable('offcuts');
}
