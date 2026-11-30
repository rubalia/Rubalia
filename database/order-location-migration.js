
"use strict";

const pool = require("../config/database");

/**
 * RUBALIA NETWORK
 * Order GPS Location Migration
 *
 * Purpose:
 * Store one-time GPS location captured
 * during customer checkout.
 *
 * No live tracking.
 * Existing orders remain unchanged.
 */

async function runOrderLocationMigration() {
  try {

    // =========================================
    // ADD GPS COLUMNS TO EXISTING ORDERS TABLE
    // =========================================

    await pool.query(`
      ALTER TABLE orders

      ADD COLUMN IF NOT EXISTS
        order_location_latitude NUMERIC(10,7),

      ADD COLUMN IF NOT EXISTS
        order_location_longitude NUMERIC(10,7),

      ADD COLUMN IF NOT EXISTS
        order_location_accuracy NUMERIC(10,2),

      ADD COLUMN IF NOT EXISTS
        order_location_captured_at TIMESTAMPTZ,

      ADD COLUMN IF NOT EXISTS
        order_location_source VARCHAR(20);
    `);


    // =========================================
    // LATITUDE VALIDATION
    // =========================================

    await pool.query(`
      ALTER TABLE orders

      DROP CONSTRAINT IF EXISTS
        orders_location_latitude_range;
    `);

    await pool.query(`
      ALTER TABLE orders

      ADD CONSTRAINT orders_location_latitude_range

      CHECK (
        order_location_latitude IS NULL

        OR order_location_latitude
        BETWEEN -90 AND 90
      );
    `);


    // =========================================
    // LONGITUDE VALIDATION
    // =========================================

    await pool.query(`
      ALTER TABLE orders

      DROP CONSTRAINT IF EXISTS
        orders_location_longitude_range;
    `);

    await pool.query(`
      ALTER TABLE orders

      ADD CONSTRAINT orders_location_longitude_range

      CHECK (
        order_location_longitude IS NULL

        OR order_location_longitude
        BETWEEN -180 AND 180
      );
    `);


    // =========================================
    // GPS ACCURACY VALIDATION
    // =========================================

    await pool.query(`
      ALTER TABLE orders

      DROP CONSTRAINT IF EXISTS
        orders_location_accuracy_range;
    `);

    await pool.query(`
      ALTER TABLE orders

      ADD CONSTRAINT orders_location_accuracy_range

      CHECK (
        order_location_accuracy IS NULL

        OR order_location_accuracy
        BETWEEN 0 AND 100000
      );
    `);


    // =========================================
    // LOCATION SOURCE VALIDATION
    // =========================================

    await pool.query(`
      ALTER TABLE orders

      DROP CONSTRAINT IF EXISTS
        orders_location_source_valid;
    `);

    await pool.query(`
      ALTER TABLE orders

      ADD CONSTRAINT orders_location_source_valid

      CHECK (
        order_location_source IS NULL

        OR order_location_source = 'gps'
      );
    `);


    // =========================================
    // LOCATION INDEX
    // =========================================

    await pool.query(`
      CREATE INDEX IF NOT EXISTS
        idx_orders_location_available

      ON orders(id)

      WHERE
        order_location_latitude IS NOT NULL

        AND order_location_longitude IS NOT NULL;
    `);


    console.log(
      "RUBALIA NETWORK: Order GPS Location Migration completed."
    );

  } catch (error) {

    console.error(
      "Order GPS Location Migration failed:",
      error.message
    );

    throw error;
  }
}


module.exports = {
  runOrderLocationMigration
};
