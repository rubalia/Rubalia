
"use strict";

const pool = require("../config/database");

async function runAdminSettingsMigration() {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(`
      CREATE TABLE IF NOT EXISTS admin_settings (
        id SMALLINT PRIMARY KEY DEFAULT 1
          CHECK (id = 1),

        company JSONB NOT NULL DEFAULT '{}'::jsonb,
        website JSONB NOT NULL DEFAULT '{}'::jsonb,
        notifications JSONB NOT NULL DEFAULT '{}'::jsonb,
        system JSONB NOT NULL DEFAULT '{}'::jsonb,

        updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      INSERT INTO admin_settings (
        id,
        company,
        website,
        notifications,
        system
      )
      VALUES (
        1,
        '{
          "name": "Rubalia Network",
          "email": "",
          "phone": "",
          "country": "Bangladesh",
          "currency": "BDT",
          "address": "",
          "description": ""
        }'::jsonb,

        '{
          "title": "Rubalia Network",
          "tagline": "",
          "language": "English",
          "timezone": "Asia/Dhaka",
          "mode": "Online",
          "footerText": "Rubalia Network",
          "bannerEnabled": true,
          "contactEnabled": true
        }'::jsonb,

        '{
          "newUsers": true,
          "applications": true,
          "orders": true,
          "payments": true,
          "withdrawals": true,
          "support": true,
          "security": true
        }'::jsonb,

        '{
          "dateFormat": "DD/MM/YYYY",
          "numberFormat": "International",
          "itemsPerPage": 20,
          "theme": "Light",
          "compactLayout": false,
          "deleteConfirm": true
        }'::jsonb
      )
      ON CONFLICT (id) DO NOTHING;
    `);

    await client.query("COMMIT");

    console.log(
      "Admin settings migration completed. Existing data preserved."
    );

  } catch (error) {
    await client.query("ROLLBACK");

    console.error(
      "Admin settings migration failed:",
      error.message
    );

    throw error;

  } finally {
    client.release();
  }
}

module.exports = {
  runAdminSettingsMigration
};
