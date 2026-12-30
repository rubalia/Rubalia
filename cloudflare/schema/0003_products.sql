-- =========================================================
-- RUBALIA NETWORK
-- PRODUCTS MANAGEMENT
-- Cloudflare D1 / SQLite
-- Migration: 0003
-- =========================================================

CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    name TEXT NOT NULL
        CHECK (length(trim(name)) BETWEEN 1 AND 180),

    category TEXT NOT NULL
        CHECK (length(trim(category)) BETWEEN 1 AND 100),

    sku TEXT UNIQUE COLLATE NOCASE,

    description TEXT,

    price REAL NOT NULL DEFAULT 0
        CHECK (price >= 0),

    stock INTEGER NOT NULL DEFAULT 0
        CHECK (stock >= 0),

    cost_price REAL NOT NULL DEFAULT 0
        CHECK (cost_price >= 0),

    delivery_cost REAL NOT NULL DEFAULT 0
        CHECK (delivery_cost >= 0),

    packaging_cost REAL NOT NULL DEFAULT 0
        CHECK (packaging_cost >= 0),

    other_cost REAL NOT NULL DEFAULT 0
        CHECK (other_cost >= 0),

    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'active', 'archived')),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Product status filter
CREATE INDEX IF NOT EXISTS idx_products_status
ON products(status);

-- Product category filter
CREATE INDEX IF NOT EXISTS idx_products_category
ON products(category);

-- Product name search
CREATE INDEX IF NOT EXISTS idx_products_name
ON products(name);

-- Product creation date
CREATE INDEX IF NOT EXISTS idx_products_created_at
ON products(created_at DESC);
