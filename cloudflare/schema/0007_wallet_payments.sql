
-- =========================================================
-- RUBALIA NETWORK
-- WALLET & PAYMENT MANAGEMENT
-- Cloudflare D1 / SQLite
-- Migration: 0007_wallet_payments
--
-- Safe migration:
-- - Does not delete or modify existing user/order data.
-- - Creates wallet, ledger, deposit, payment and gateway tables.
-- - Uses unique references to prevent duplicate processing.
-- =========================================================

PRAGMA foreign_keys = ON;

-- =========================================================
-- 1. USER WALLETS
-- One wallet per user.
-- =========================================================

CREATE TABLE IF NOT EXISTS wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL UNIQUE,

    balance REAL NOT NULL DEFAULT 0
        CHECK (balance >= 0),

    currency TEXT NOT NULL DEFAULT 'BDT'
        CHECK (currency IN ('BDT', 'USD', 'USDT')),

    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'frozen', 'closed')),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wallets_status
ON wallets(status);


-- =========================================================
-- 2. WALLET TRANSACTIONS
-- Permanent wallet accounting ledger.
-- =========================================================

CREATE TABLE IF NOT EXISTS wallet_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    wallet_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,

    transaction_type TEXT NOT NULL
        CHECK (
            transaction_type IN (
                'deposit',
                'withdrawal',
                'purchase',
                'refund',
                'commission',
                'adjustment'
            )
        ),

    direction TEXT NOT NULL
        CHECK (direction IN ('credit', 'debit')),

    amount REAL NOT NULL
        CHECK (amount > 0),

    balance_before REAL NOT NULL
        CHECK (balance_before >= 0),

    balance_after REAL NOT NULL
        CHECK (balance_after >= 0),

    reference_type TEXT,
    reference_id INTEGER,
    transaction_reference TEXT,

    description TEXT,
    created_by INTEGER,

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (wallet_id)
        REFERENCES wallets(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (created_by)
        REFERENCES users(id)
        ON DELETE SET NULL,

    CHECK (
        (
            direction = 'credit'
            AND balance_after = balance_before + amount
        )
        OR
        (
            direction = 'debit'
            AND balance_after = balance_before - amount
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet
ON wallet_transactions(wallet_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user
ON wallet_transactions(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_reference
ON wallet_transactions(reference_type, reference_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_transactions_unique_reference
ON wallet_transactions(reference_type, reference_id, transaction_type)
WHERE reference_type IS NOT NULL
  AND reference_id IS NOT NULL;


-- =========================================================
-- 3. PROFILE WALLET DEPOSIT REQUESTS
-- =========================================================

CREATE TABLE IF NOT EXISTS deposit_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    request_reference TEXT NOT NULL UNIQUE,

    user_id INTEGER NOT NULL,
    wallet_id INTEGER NOT NULL,

    gateway TEXT NOT NULL
        CHECK (
            gateway IN (
                'bkash',
                'nagad',
                'rocket',
                'upay',
                'muktopay',
                'usdt_bep20'
            )
        ),

    amount REAL NOT NULL
        CHECK (amount > 0),

    currency TEXT NOT NULL DEFAULT 'BDT'
        CHECK (currency IN ('BDT', 'USDT')),

    transaction_reference TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'approved',
                'rejected'
            )
        ),

    admin_note TEXT,

    processed_by INTEGER,
    processed_at TEXT,

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (wallet_id)
        REFERENCES wallets(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (processed_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_deposit_requests_user
ON deposit_requests(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_deposit_requests_status
ON deposit_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_deposit_requests_gateway
ON deposit_requests(gateway);

CREATE UNIQUE INDEX IF NOT EXISTS idx_deposit_transaction_unique
ON deposit_requests(gateway, transaction_reference);


-- =========================================================
-- 4. PRODUCT / PACKAGE PAYMENT REQUESTS
-- =========================================================

CREATE TABLE IF NOT EXISTS payment_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    payment_reference TEXT NOT NULL UNIQUE,

    user_id INTEGER NOT NULL,

    gateway TEXT NOT NULL
        CHECK (
            gateway IN (
                'bkash',
                'nagad',
                'rocket',
                'upay',
                'muktopay',
                'usdt_bep20'
            )
        ),

    amount REAL NOT NULL
        CHECK (amount > 0),

    currency TEXT NOT NULL DEFAULT 'BDT'
        CHECK (currency IN ('BDT', 'USDT')),

    transaction_reference TEXT,

    expected_usdt REAL
        CHECK (
            expected_usdt IS NULL
            OR expected_usdt > 0
        ),

    checkout_data TEXT NOT NULL
        CHECK (json_valid(checkout_data)),

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'approved',
                'rejected'
            )
        ),

    order_id INTEGER,

    admin_note TEXT,

    verified_by INTEGER,
    verified_at TEXT,

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (order_id)
        REFERENCES orders(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (verified_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_requests_user
ON payment_requests(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_requests_status
ON payment_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_requests_gateway
ON payment_requests(gateway);

CREATE INDEX IF NOT EXISTS idx_payment_requests_order
ON payment_requests(order_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_transaction_unique
ON payment_requests(gateway, transaction_reference)
WHERE transaction_reference IS NOT NULL
  AND length(trim(transaction_reference)) > 0;


-- =========================================================
-- 5. PAYMENT GATEWAY SETTINGS
-- Admin-controlled payment instructions and account details.
-- =========================================================

CREATE TABLE IF NOT EXISTS gateway_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    gateway TEXT NOT NULL UNIQUE
        CHECK (
            gateway IN (
                'bkash',
                'nagad',
                'rocket',
                'upay',
                'muktopay',
                'usdt_bep20'
            )
        ),

    enabled INTEGER NOT NULL DEFAULT 0
        CHECK (enabled IN (0, 1)),

    display_name TEXT NOT NULL,

    account_number TEXT,

    wallet_address TEXT,

    network TEXT,

    usdt_rate REAL
        CHECK (
            usdt_rate IS NULL
            OR usdt_rate > 0
        ),

    instructions TEXT NOT NULL DEFAULT '',

    updated_by INTEGER,

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (updated_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);


-- =========================================================
-- 6. DEFAULT GATEWAY SETTINGS
-- All gateways start DISABLED.
-- Admin must configure them before enabling.
-- =========================================================

INSERT OR IGNORE INTO gateway_settings (
    gateway,
    enabled,
    display_name,
    network
)
VALUES
    ('bkash', 0, 'bKash', NULL),
    ('nagad', 0, 'Nagad', NULL),
    ('rocket', 0, 'Rocket', NULL),
    ('upay', 0, 'Upay', NULL),
    ('muktopay', 0, 'MuktoPay', NULL),
    ('usdt_bep20', 0, 'USDT (BEP20)', 'BEP20');


-- =========================================================
-- END MIGRATION 0007
-- =========================================================
