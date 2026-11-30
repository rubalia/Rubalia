
"use strict";

const pool = require("../config/database");

async function runEmailManagementMigration() {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(`
      CREATE TABLE IF NOT EXISTS email_templates (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        category VARCHAR(30) NOT NULL
          CHECK (category IN ('Account','Orders','Partners','System')),
        subject VARCHAR(255) NOT NULL,
        body TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_by BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_email_templates_category
      ON email_templates(category);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS email_management_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sender_name VARCHAR(120) NOT NULL DEFAULT 'Rubalia Network',
        reply_to VARCHAR(255),
        environment VARCHAR(20) NOT NULL DEFAULT 'Development'
          CHECK (environment IN ('Development','Staging','Production')),
        daily_limit INTEGER NOT NULL DEFAULT 100
          CHECK (daily_limit >= 0 AND daily_limit <= 100000),
        updated_by BIGINT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      INSERT INTO email_management_settings (id)
      VALUES (1)
      ON CONFLICT (id) DO NOTHING;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS email_notification_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        welcome_email BOOLEAN NOT NULL DEFAULT TRUE,
        email_verification BOOLEAN NOT NULL DEFAULT TRUE,
        password_reset BOOLEAN NOT NULL DEFAULT TRUE,
        order_confirmation BOOLEAN NOT NULL DEFAULT TRUE,
        order_status_update BOOLEAN NOT NULL DEFAULT TRUE,
        partner_application_status BOOLEAN NOT NULL DEFAULT TRUE,
        new_announcement BOOLEAN NOT NULL DEFAULT FALSE,
        updated_by BIGINT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      INSERT INTO email_notification_preferences (id)
      VALUES (1)
      ON CONFLICT (id) DO NOTHING;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS email_delivery_logs (
        id BIGSERIAL PRIMARY KEY,
        recipient VARCHAR(255) NOT NULL,
        subject VARCHAR(255) NOT NULL,
        template_id BIGINT
          REFERENCES email_templates(id)
          ON DELETE SET NULL,
        template_name VARCHAR(120),
        provider VARCHAR(40) NOT NULL DEFAULT 'Resend',
        provider_message_id VARCHAR(255),
        status VARCHAR(20) NOT NULL
          CHECK (status IN ('accepted','failed')),
        error_message TEXT,
        sent_by BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_email_delivery_logs_created
      ON email_delivery_logs(created_at DESC);
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_email_delivery_logs_status
      ON email_delivery_logs(status);
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_email_delivery_logs_recipient
      ON email_delivery_logs(recipient);
    `);

    await client.query("COMMIT");

    console.log(
      "RUBALIA: Email Management migration completed successfully."
    );

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Email Management migration failed:", error);
    throw error;

  } finally {
    client.release();
  }
}

module.exports = {
  runEmailManagementMigration
};
