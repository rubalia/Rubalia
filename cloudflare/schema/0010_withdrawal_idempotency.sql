-- RUBALIA NETWORK
-- Withdrawal idempotency protection
-- Cloudflare D1 / SQLite

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS withdrawal_idempotency (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    withdrawal_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
    FOREIGN KEY (withdrawal_id)
        REFERENCES withdrawal_requests(id) ON DELETE RESTRICT,

    UNIQUE (user_id, idempotency_key),
    UNIQUE (withdrawal_id)
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_idempotency_user
ON withdrawal_idempotency(user_id, created_at DESC);
