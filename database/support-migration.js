
"use strict";

const pool = require("../config/database");

// =====================================================
// RUBALIA NETWORK
// LIVE CUSTOMER SUPPORT DATABASE MIGRATION
//
// Existing support ticket data will NOT be deleted.
//
// New tables:
// 1. live_support_chats
// 2. live_support_messages
// 3. live_support_queue
//
// Features:
// - Member live chat
// - Queue serial number
// - Admin and Moderator support
// - Staff assignment
// - One active chat per staff member
// - One active chat per member
// - PostgreSQL-backed queue
// =====================================================

async function runSupportMigration() {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // =================================================
    // 1. LIVE SUPPORT CHATS
    // =================================================

    await client.query(`
      CREATE TABLE IF NOT EXISTS live_support_chats (
        id BIGSERIAL PRIMARY KEY,

        chat_reference VARCHAR(60) NOT NULL UNIQUE,

        user_id BIGINT NOT NULL
          REFERENCES users(id),

        queue_number BIGSERIAL UNIQUE,

        status VARCHAR(20) NOT NULL DEFAULT 'waiting',

        assigned_staff_id BIGINT
          REFERENCES users(id),

        assigned_at TIMESTAMPTZ,

        started_at TIMESTAMPTZ,

        closed_at TIMESTAMPTZ,

        closed_by BIGINT
          REFERENCES users(id),

        last_message_at TIMESTAMPTZ
          NOT NULL DEFAULT NOW(),

        created_at TIMESTAMPTZ
          NOT NULL DEFAULT NOW(),

        updated_at TIMESTAMPTZ
          NOT NULL DEFAULT NOW(),

        CONSTRAINT live_support_chat_status_valid
          CHECK (
            status IN (
              'waiting',
              'active',
              'closed'
            )
          )
      );
    `);

    // =================================================
    // 2. LIVE SUPPORT MESSAGES
    // =================================================

    await client.query(`
      CREATE TABLE IF NOT EXISTS live_support_messages (
        id BIGSERIAL PRIMARY KEY,

        chat_id BIGINT NOT NULL
          REFERENCES live_support_chats(id)
          ON DELETE CASCADE,

        sender_id BIGINT NOT NULL
          REFERENCES users(id),

        sender_role VARCHAR(20) NOT NULL,

        message TEXT NOT NULL,

        created_at TIMESTAMPTZ
          NOT NULL DEFAULT NOW(),

        CONSTRAINT live_support_message_sender_role_valid
          CHECK (
            sender_role IN (
              'member',
              'admin',
              'moderator'
            )
          ),

        CONSTRAINT live_support_message_not_empty
          CHECK (
            LENGTH(TRIM(message)) BETWEEN 1 AND 5000
          )
      );
    `);

    // =================================================
    // 3. LIVE SUPPORT QUEUE
    // =================================================

    await client.query(`
      CREATE TABLE IF NOT EXISTS live_support_queue (
        id BIGSERIAL PRIMARY KEY,

        chat_id BIGINT NOT NULL UNIQUE
          REFERENCES live_support_chats(id)
          ON DELETE CASCADE,

        queue_number BIGINT NOT NULL UNIQUE,

        enqueued_at TIMESTAMPTZ
          NOT NULL DEFAULT NOW()
      );
    `);

    // =================================================
    // 4. INDEXES
    // =================================================

    await client.query(`
      CREATE INDEX IF NOT EXISTS
        idx_live_support_chats_user_created

      ON live_support_chats (
        user_id,
        created_at DESC
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS
        idx_live_support_chats_status_created

      ON live_support_chats (
        status,
        created_at ASC
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS
        idx_live_support_chats_staff_status

      ON live_support_chats (
        assigned_staff_id,
        status
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS
        idx_live_support_messages_chat_created

      ON live_support_messages (
        chat_id,
        created_at ASC,
        id ASC
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS
        idx_live_support_queue_order

      ON live_support_queue (
        queue_number ASC,
        enqueued_at ASC
      );
    `);

    // =================================================
    // 5. ONE OPEN CHAT PER MEMBER
    //
    // A member cannot create multiple waiting or
    // active chats at the same time.
    //
    // A closed chat does not prevent a new chat.
    // =================================================

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS
        idx_live_support_one_open_chat_per_member

      ON live_support_chats (user_id)

      WHERE status IN ('waiting', 'active');
    `);

    // =================================================
    // 6. ONE ACTIVE CHAT PER STAFF MEMBER
    //
    // A staff member can handle only one active
    // conversation at a time.
    //
    // Both Admin and Moderator assignments use
    // the same staff ID constraint.
    // =================================================

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS
        idx_live_support_one_active_chat_per_staff

      ON live_support_chats (assigned_staff_id)

      WHERE
        status = 'active'
        AND assigned_staff_id IS NOT NULL;
    `);

    // =================================================
    // 7. ENSURE QUEUE NUMBER SEQUENCE IS SAFE
    //
    // Keep the sequence synchronized if existing
    // records were inserted or restored manually.
    // =================================================

    await client.query(`
      SELECT setval(
        pg_get_serial_sequence(
          'live_support_chats',
          'queue_number'
        ),
        COALESCE(
          (
            SELECT MAX(queue_number)
            FROM live_support_chats
          ),
          1
        ),
        EXISTS (
          SELECT 1
          FROM live_support_chats
        )
      );
    `);

    // =================================================
    // 8. RESTORE WAITING CHATS TO QUEUE
    //
    // If the server restarts, waiting chats remain
    // in the queue.
    //
    // Existing queue entries are not duplicated.
    // =================================================

    await client.query(`
      INSERT INTO live_support_queue (
        chat_id,
        queue_number,
        enqueued_at
      )
      SELECT
        c.id,
        c.queue_number,
        c.created_at
      FROM live_support_chats c
      WHERE c.status = 'waiting'
      ON CONFLICT (chat_id) DO NOTHING;
    `);

    // =================================================
    // 9. REMOVE QUEUE ENTRIES FOR NON-WAITING CHATS
    //
    // Assigned or closed chats must not remain
    // in the waiting queue.
    // =================================================

    await client.query(`
      DELETE FROM live_support_queue q
      USING live_support_chats c
      WHERE q.chat_id = c.id
        AND c.status <> 'waiting';
    `);

    // =================================================
    // COMMIT
    // =================================================

    await client.query("COMMIT");

    console.log(
      "Live Customer Support migration completed."
    );

    console.log(
      "Existing support ticket data preserved."
    );

    console.log(
      "Live support chat database enabled."
    );

    console.log(
      "Live support queue database enabled."
    );

    console.log(
      "Staff assignment constraints enabled."
    );

  } catch (error) {

    await client.query("ROLLBACK");

    console.error(
      "Live Support migration failed:",
      error.message
    );

    throw error;

  } finally {

    client.release();

  }
}

module.exports = {
  runSupportMigration
};
