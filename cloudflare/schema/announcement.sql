
-- =====================================================
-- RUBALIA NETWORK
-- Announcement System
-- Cloudflare D1 Database
-- =====================================================

CREATE TABLE IF NOT EXISTS admin_announcements (
    id TEXT PRIMARY KEY,

    message_text TEXT NOT NULL
        CHECK (
            length(trim(message_text)) BETWEEN 1 AND 300
        ),

    active INTEGER NOT NULL DEFAULT 0
        CHECK (active IN (0, 1)),

    created_by TEXT,

    created_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Only one announcement can be active at a time.
CREATE UNIQUE INDEX IF NOT EXISTS
idx_admin_announcements_single_active
ON admin_announcements (active)
WHERE active = 1;

-- Admin announcement history.
CREATE INDEX IF NOT EXISTS
idx_admin_announcements_created_at
ON admin_announcements (created_at DESC);

-- Active announcement lookup.
CREATE INDEX IF NOT EXISTS
idx_admin_announcements_active_updated
ON admin_announcements (active, updated_at DESC);
