
-- =========================================================
-- RUBALIA NETWORK
-- WALLET WITHDRAWAL REQUESTS
-- Cloudflare D1 / SQLite
-- Migration: 0009_wallet_withdrawals
--
-- Existing wallet and user data are preserved.
-- =========================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS withdrawal_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    request_reference TEXT NOT NULL UNIQUE,

    user_id INTEGER NOT NULL,
    wallet_id INTEGER NOT NULL,

    amount REAL NOT NULL
        CHECK (amount > 0),

    fee REAL NOT NULL DEFAULT 0
        CHECK (fee >= 0),

    payment_method TEXT NOT NULL
        CHECK (
            payment_method IN (
                'bkash',
                'nagad',
                'rocket',
                'bank'
            )
        ),

    account_name TEXT NOT NULL
        CHECK (
            length(trim(account_name)) BETWEEN 2 AND 120
        ),

    -- Full account number must be encrypted by the Worker.
    account_number_encrypted TEXT NOT NULL,
    account_number_iv TEXT NOT NULL,

    account_number_masked TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'approved',
                'processing',
                'paid',
                'rejected'
            )
        ),

    payment_reference TEXT,
    admin_note TEXT,

    approved_by INTEGER,
    approved_at TEXT,

    processing_at TEXT,

    paid_by INTEGER,
    paid_at TEXT,

    rejected_by INTEGER,
    rejected_at TEXT,

    requested_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (wallet_id)
        REFERENCES wallets(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (approved_by)
        REFERENCES users(id)
        ON DELETE SET NULL,

    FOREIGN KEY (paid_by)
        REFERENCES users(id)
        ON DELETE SET NULL,

    FOREIGN KEY (rejected_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_user
ON withdrawal_requests(user_id, requested_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawals_status
ON withdrawal_requests(status, requested_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawals_wallet
ON withdrawal_requests(wallet_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_payment_reference
ON withdrawal_requests(payment_reference)
WHERE payment_reference IS NOT NULL
  AND length(trim(payment_reference)) > 0;

-- =========================================================
-- END MIGRATION 0009
-- =========================================================
