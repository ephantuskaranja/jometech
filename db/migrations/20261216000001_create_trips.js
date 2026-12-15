import { tableDefaults, timestamps } from '../../src/core/schema.js';

// Trips (client request, 2026-12-15): where Jome-Tech's own vehicles (the pickup, others later) went and why.
//
//   company_vehicles ──< trips ──< trip_stops      one trip can go to several places, each for its own reason and site
//
// No distance and no cost: fuel and vehicle maintenance are entered monthly under Running costs, so a job
// carries them once. Customers' vehicles are a different list (vehicles), as are their moves between sites.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.schema.createTable('company_vehicles', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.string('name', 60).notNullable();                                    // "Pickup"
    t.string('reg_no', 20).notNullable().unique();                         // KDA 123A
    t.boolean('is_active').notNullable().defaultTo(true);                  // switched off when sold, never deleted
    timestamps(t, knex);
  });
  await knex.schema.createTable('trips', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.string('number', 20).notNullable().unique();                         // TRP-2026-0001
    t.integer('vehicle_id').unsigned().notNullable().references('company_vehicles.id');
    t.date('trip_on').notNullable();
    t.string('driver_name', 100).notNullable();                            // from the staff list, or typed
    t.integer('recorded_by').unsigned().nullable().references('users.id').onDelete('SET NULL');
    timestamps(t, knex);
    t.index(['trip_on']);
    t.index(['vehicle_id', 'trip_on']);
  });
  await knex.schema.createTable('trip_stops', (t) => {
    tableDefaults(t);
    t.increments('id');
    t.integer('trip_id').unsigned().notNullable().references('trips.id').onDelete('CASCADE');
    t.integer('position').unsigned().notNullable();
    t.string('place', 150).notNullable();
    t.string('reason', 20).notNullable();                                  // src/modules/trips/service.js REASONS
    t.integer('site_id').unsigned().notNullable().references('sites.id');  // the site it was for
    t.string('note', 255).nullable();
    t.index(['place']);
  });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.schema.dropTable('trip_stops');
  await knex.schema.dropTable('trips');
  await knex.schema.dropTable('company_vehicles');
  await knex('audit_log').whereIn('entity', ['trip', 'company_vehicle']).delete();
  await knex('number_sequences').where({ seq_key: 'TRP' }).delete();
}
