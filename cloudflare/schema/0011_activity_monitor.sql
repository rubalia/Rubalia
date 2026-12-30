
-- =====================================================
-- RUBALIA NETWORK
-- ACTIVITY MONITOR & SECURITY EVENT LOG
-- Migration: 0011_activity_monitor
-- Cloudflare D1 / SQLite
--
-- Safe additive migration:
-- Does not delete or modify existing records.
-- =====================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    -- Actor snapshot
    actor_user_id INTEGER,
    actor_name TEXT,
    actor_email TEXT,
    actor_role TEXT,

    -- Event information
    event_type TEXT NOT NULL,
    action TEXT NOT NULL,

    -- Optional target information
    target_type TEXT,
    target_id TEXT,

    -- Event result
    status TEXT NOT NULL DEFAULT 'success'
        CHECK (status IN ('success', 'failed', 'warning')),

    -- Request information
    ip_address TEXT,
    user_agent TEXT,
    device_info TEXT,

    -- Additional non-sensitive event details
    metadata_json TEXT
        CHECK (
            metadata_json IS NULL
            OR json_valid(metadata_json)
        ),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    FOREIGN KEY (actor_user_id)
        REFERENCES users(id)
        ON DELETE SET NULL
);

-- Recent activity timeline
CREATE INDEX IF NOT EXISTS idx_activity_logs_created
ON activity_logs(created_at DESC, id DESC);

-- Filter by event category
CREATE INDEX IF NOT EXISTS idx_activity_logs_event_type
ON activity_logs(event_type, created_at DESC);

-- Filter by actor
CREATE INDEX IF NOT EXISTS idx_activity_logs_actor
ON activity_logs(actor_user_id, created_at DESC);

-- Filter by status
CREATE INDEX IF NOT EXISTS idx_activity_logs_status
ON activity_logs(status, created_at DESC);

-- Filter by target
CREATE INDEX IF NOT EXISTS idx_activity_logs_target
ON activity_logs(target_type, target_id);

-- Admin activity reporting
CREATE INDEX IF NOT EXISTS idx_activity_logs_role
ON activity_logs(actor_role, created_at DESC);

-- =====================================================
-- END OF MIGRATION
-- =====================================================
