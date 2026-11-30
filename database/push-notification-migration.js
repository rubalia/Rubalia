
"use strict";

const pool = require("../config/database");

async function runPushNotificationMigration() {
  // =========================================
  // REGISTERED PUSH DEVICES
  // =========================================

  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_devices (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      platform VARCHAR(20) NOT NULL DEFAULT 'android',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_push_devices_user
    ON push_devices(user_id);
  `);

  // =========================================
  // ADMIN PUSH MESSAGE LIBRARY
  // =========================================

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_push_messages (
      id BIGSERIAL PRIMARY KEY,
      title VARCHAR(180) NOT NULL,
      message TEXT NOT NULL,
      notification_link TEXT,
      audience VARCHAR(20) NOT NULL DEFAULT 'all',
      category VARCHAR(30) NOT NULL DEFAULT 'General',
      priority VARCHAR(20) NOT NULL DEFAULT 'Medium',
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      recipient_count INTEGER NOT NULL DEFAULT 0,
      device_count INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      created_by BIGINT
        REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ,

      CONSTRAINT admin_push_audience_valid
        CHECK (audience IN ('all', 'partners', 'customers', 'admins')),

      CONSTRAINT admin_push_status_valid
        CHECK (status IN ('draft', 'sent', 'failed')),

      CONSTRAINT admin_push_category_valid
        CHECK (
          category IN (
            'System',
            'Security',
            'Payment',
            'Order',
            'Maintenance',
            'General'
          )
        ),

      CONSTRAINT admin_push_priority_valid
        CHECK (priority IN ('Critical', 'High', 'Medium', 'Low')),

      CONSTRAINT admin_push_counts_nonnegative
        CHECK (
          recipient_count >= 0
          AND device_count >= 0
          AND success_count >= 0
          AND failure_count >= 0
        )
    );
  `);

  // =========================================
  // SAFE UPDATES FOR EXISTING INSTALLATIONS
  // =========================================

  await pool.query(`
    ALTER TABLE admin_push_messages
    ADD COLUMN IF NOT EXISTS category
      VARCHAR(30) NOT NULL DEFAULT 'General',
    ADD COLUMN IF NOT EXISTS priority
      VARCHAR(20) NOT NULL DEFAULT 'Medium';
  `);

  await pool.query(`
    ALTER TABLE admin_push_messages
    DROP CONSTRAINT IF EXISTS admin_push_audience_valid;
  `);

  await pool.query(`
    ALTER TABLE admin_push_messages
    ADD CONSTRAINT admin_push_audience_valid
    CHECK (
      audience IN ('all', 'partners', 'customers', 'admins')
    );
  `);

  await pool.query(`
    ALTER TABLE admin_push_messages
    DROP CONSTRAINT IF EXISTS admin_push_category_valid;
  `);

  await pool.query(`
    ALTER TABLE admin_push_messages
    ADD CONSTRAINT admin_push_category_valid
    CHECK (
      category IN (
        'System',
        'Security',
        'Payment',
        'Order',
        'Maintenance',
        'General'
      )
    );
  `);

  await pool.query(`
    ALTER TABLE admin_push_messages
    DROP CONSTRAINT IF EXISTS admin_push_priority_valid;
  `);

  await pool.query(`
    ALTER TABLE admin_push_messages
    ADD CONSTRAINT admin_push_priority_valid
    CHECK (priority IN ('Critical', 'High', 'Medium', 'Low'));
  `);

  // =========================================
  // USER NOTIFICATION PRIORITY
  // Existing notifications are preserved.
  // =========================================

  await pool.query(`
    ALTER TABLE notifications
    ADD COLUMN IF NOT EXISTS priority
      VARCHAR(20) NOT NULL DEFAULT 'Medium';
  `);

  await pool.query(`
    ALTER TABLE notifications
    DROP CONSTRAINT IF EXISTS notifications_priority_valid;
  `);

  await pool.query(`
    ALTER TABLE notifications
    ADD CONSTRAINT notifications_priority_valid
    CHECK (priority IN ('Critical', 'High', 'Medium', 'Low'));
  `);

  // =========================================
  // INDEXES
  // =========================================

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_admin_push_messages_created
    ON admin_push_messages(created_at DESC);
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_admin_push_messages_status
    ON admin_push_messages(status);
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_admin_push_messages_admin
    ON admin_push_messages(created_by, created_at DESC);
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_admin_push_messages_audience
    ON admin_push_messages(audience, created_at DESC);
  `);

  console.log("Push devices migration completed.");
  console.log("Admin push message library migration completed.");
  console.log("System notification category and priority migration completed.");
}

module.exports = {
  runPushNotificationMigration
};
