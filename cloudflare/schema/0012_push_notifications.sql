
-- =====================================================
-- RUBALIA NETWORK
-- 0012 PUSH NOTIFICATIONS
-- Cloudflare D1 / SQLite
--
-- Additive migration.
-- Does not delete or reset existing data.
-- =====================================================

PRAGMA foreign_keys = ON;

-- =====================================================
-- ANDROID FCM DEVICES
-- =====================================================

CREATE TABLE IF NOT EXISTS push_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL,

    token TEXT NOT NULL UNIQUE,

    platform TEXT NOT NULL DEFAULT 'android'
        CHECK (platform IN ('android')),

    created_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    updated_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    last_seen_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_push_devices_user
ON push_devices(user_id);

CREATE INDEX IF NOT EXISTS idx_push_devices_platform
ON push_devices(platform);


-- =====================================================
-- WEB PUSH SUBSCRIPTIONS
-- Browser notifications
-- =====================================================

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL,

    endpoint TEXT NOT NULL UNIQUE,

    p256dh TEXT NOT NULL,

    auth TEXT NOT NULL,

    expiration_time INTEGER,

    user_agent TEXT,

    created_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    updated_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    last_seen_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
ON push_subscriptions(user_id);


-- =====================================================
-- ADMIN PUSH MESSAGE LIBRARY
-- =====================================================

CREATE TABLE IF NOT EXISTS admin_push_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    title TEXT NOT NULL
        CHECK (length(title) BETWEEN 2 AND 100),

    message TEXT NOT NULL
        CHECK (length(message) BETWEEN 2 AND 500),

    notification_link TEXT,

    audience TEXT NOT NULL DEFAULT 'all'
        CHECK (
            audience IN (
                'all',
                'partners',
                'customers',
                'admins'
            )
        ),

    category TEXT NOT NULL DEFAULT 'General'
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

    priority TEXT NOT NULL DEFAULT 'Medium'
        CHECK (
            priority IN (
                'Critical',
                'High',
                'Medium',
                'Low'
            )
        ),

    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (
            status IN (
                'draft',
                'sent',
                'failed'
            )
        ),

    recipient_count INTEGER NOT NULL DEFAULT 0
        CHECK (recipient_count >= 0),

    device_count INTEGER NOT NULL DEFAULT 0
        CHECK (device_count >= 0),

    success_count INTEGER NOT NULL DEFAULT 0
        CHECK (success_count >= 0),

    failure_count INTEGER NOT NULL DEFAULT 0
        CHECK (failure_count >= 0),

    created_by INTEGER,

    created_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    updated_at TEXT NOT NULL
        DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

    sent_at TEXT,

    FOREIGN KEY (created_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_push_created
ON admin_push_messages(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_push_status
ON admin_push_messages(status);

CREATE INDEX IF NOT EXISTS idx_admin_push_audience
ON admin_push_messages(audience, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_push_created_by
ON admin_push_messages(created_by, created_at DESC);


-- =====================================================
-- USER NOTIFICATION PRIORITY
-- =====================================================

-- Add only when the existing notifications table
-- does not already contain this column.

ALTER TABLE notifications
ADD COLUMN priority TEXT NOT NULL DEFAULT 'Medium'
CHECK (
    priority IN (
        'Critical',
        'High',
        'Medium',
        'Low'
    )
);
