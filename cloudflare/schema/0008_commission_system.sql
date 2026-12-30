
-- =========================================================
-- RUBALIA NETWORK
-- COMMISSION SYSTEM
-- Cloudflare D1 / SQLite
-- Migration: 0008_commission_system
--
-- Commission is calculated from actual order profit.
-- 10-level unilevel commission structure.
--
-- Existing user, order and wallet data is preserved.
-- =========================================================

PRAGMA foreign_keys = ON;

-- =========================================================
-- 1. COMMISSION SETTINGS
-- =========================================================

CREATE TABLE IF NOT EXISTS commission_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    setting_key TEXT NOT NULL UNIQUE
        CHECK (length(trim(setting_key)) > 0),

    setting_value TEXT NOT NULL
        CHECK (json_valid(setting_value)),

    updated_by INTEGER,

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (updated_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);

-- Default 10-level commission rates.
INSERT OR IGNORE INTO commission_settings (
    setting_key,
    setting_value
)
VALUES (
    'level_rates',
    '[20,15,10,8,6,5,4,3,2,2]'
);

-- Gateway fee percentage.
-- Admin can configure this later.
INSERT OR IGNORE INTO commission_settings (
    setting_key,
    setting_value
)
VALUES (
    'gateway_fee_percent',
    '0'
);

-- =========================================================
-- 2. ORDER PROFIT LEDGER
-- One financial calculation per eligible order.
-- =========================================================

CREATE TABLE IF NOT EXISTS company_profit_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    order_id INTEGER NOT NULL UNIQUE,

    order_total REAL NOT NULL DEFAULT 0
        CHECK (order_total >= 0),

    product_cost REAL NOT NULL DEFAULT 0
        CHECK (product_cost >= 0),

    delivery_cost REAL NOT NULL DEFAULT 0
        CHECK (delivery_cost >= 0),

    packaging_cost REAL NOT NULL DEFAULT 0
        CHECK (packaging_cost >= 0),

    other_cost REAL NOT NULL DEFAULT 0
        CHECK (other_cost >= 0),

    gateway_fee REAL NOT NULL DEFAULT 0
        CHECK (gateway_fee >= 0),

    gross_profit REAL NOT NULL DEFAULT 0,

    total_commission REAL NOT NULL DEFAULT 0
        CHECK (total_commission >= 0),

    company_share REAL NOT NULL DEFAULT 0,

    unallocated_commission REAL NOT NULL DEFAULT 0
        CHECK (unallocated_commission >= 0),

    calculation_status TEXT NOT NULL DEFAULT 'calculated'
        CHECK (
            calculation_status IN (
                'calculated',
                'reversed'
            )
        ),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (order_id)
        REFERENCES orders(id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_company_profit_order
ON company_profit_ledger(order_id);

CREATE INDEX IF NOT EXISTS idx_company_profit_status
ON company_profit_ledger(calculation_status);

-- =========================================================
-- 3. COMMISSION LEDGER
-- One commission record per order, beneficiary and level.
-- =========================================================

CREATE TABLE IF NOT EXISTS commission_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    order_id INTEGER NOT NULL,

    beneficiary_id INTEGER NOT NULL,

    customer_id INTEGER NOT NULL,

    level INTEGER NOT NULL
        CHECK (level BETWEEN 1 AND 10),

    rate_percent REAL NOT NULL
        CHECK (
            rate_percent >= 0
            AND rate_percent <= 100
        ),

    profit_base REAL NOT NULL
        CHECK (profit_base >= 0),

    amount REAL NOT NULL
        CHECK (amount >= 0),

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'credited',
                'unallocated',
                'reversed'
            )
        ),

    credited_at TEXT,

    reversed_at TEXT,

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (order_id)
        REFERENCES orders(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (beneficiary_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (customer_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    UNIQUE (order_id, beneficiary_id, level)
);

CREATE INDEX IF NOT EXISTS idx_commission_beneficiary
ON commission_ledger(beneficiary_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commission_order
ON commission_ledger(order_id);

CREATE INDEX IF NOT EXISTS idx_commission_status
ON commission_ledger(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commission_customer
ON commission_ledger(customer_id);

-- =========================================================
-- 4. PREVENT DUPLICATE COMMISSION LEVELS
-- One beneficiary cannot receive two records
-- for the same order and level.
-- =========================================================

CREATE UNIQUE INDEX IF NOT EXISTS idx_commission_unique_order_level
ON commission_ledger(order_id, level);

-- =========================================================
-- 5. END
-- =========================================================
