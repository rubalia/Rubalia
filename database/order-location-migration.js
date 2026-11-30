
"use strict";

const pool = require("../config/database");

async function runOrderLocationMigration() {
  await pool.query(`
    ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS order_location_latitude NUMERIC(10,7),
      ADD COLUMN IF NOT EXISTS order_location_longitude NUMERIC(10,7),
      ADD COLUMN IF NOT EXISTS order_location_accuracy NUMERIC(10,2),
      ADD COLUMN IF NOT EXISTS order_location_captured_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS order_location_source VARCHAR(20);
  `);

  await pool.query(`
    ALTER TABLE orders
    DROP CONSTRAINT IF EXISTS orders_location_latitude_range;
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD CONSTRAINT orders_location_latitude_range
    CHECK (
      order_location_latitude IS NULL
      OR order_location_latitude BETWEEN -90 AND 90
    );
  `);

  await pool.query(`
    ALTER TABLE orders
    DROP CONSTRAINT IF EXISTS orders_location_longitude_range;
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD CONSTRAINT orders_location_longitude_range
    CHECK (
      order_location_longitude IS NULL
      OR order_location_longitude BETWEEN -180 AND 180
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_orders_location_available
    ON orders(id)
    WHERE order_location_latitude IS NOT NULL
      AND order_location_longitude IS NOT NULL;
  `);

  console.log("Order location migration completed.");
}

module.exports = {
  runOrderLocationMigration
};
