
-- =========================================================
-- RUBALIA NETWORK
-- PACKAGES MANAGEMENT
-- Cloudflare D1 / SQLite
-- Migration: 0004
-- =========================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    name TEXT NOT NULL
        CHECK (length(trim(name)) BETWEEN 2 AND 180),

    category TEXT NOT NULL
        CHECK (length(trim(category)) BETWEEN 1 AND 100),

    description TEXT,

    image_url TEXT,

    product_1_id INTEGER NOT NULL,
    product_2_id INTEGER,
    product_3_id INTEGER,

    price REAL NOT NULL DEFAULT 0
        CHECK (price >= 0),

    stock INTEGER NOT NULL DEFAULT 0
        CHECK (stock >= 0),

    delivery_cost REAL NOT NULL DEFAULT 0
        CHECK (delivery_cost >= 0),

    packaging_cost REAL NOT NULL DEFAULT 0
        CHECK (packaging_cost >= 0),

    other_cost REAL NOT NULL DEFAULT 0
        CHECK (other_cost >= 0),

    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (
            status IN (
                'draft',
                'active',
                'inactive',
                'archived'
            )
        ),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    CONSTRAINT packages_products_different
        CHECK (
            (product_2_id IS NULL OR product_1_id <> product_2_id)
            AND
            (product_3_id IS NULL OR product_1_id <> product_3_id)
            AND
            (
                product_2_id IS NULL
                OR product_3_id IS NULL
                OR product_2_id <> product_3_id
            )
        ),

    FOREIGN KEY (product_1_id)
        REFERENCES products(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (product_2_id)
        REFERENCES products(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (product_3_id)
        REFERENCES products(id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_packages_status
ON packages(status);

CREATE INDEX IF NOT EXISTS idx_packages_category
ON packages(category);

CREATE INDEX IF NOT EXISTS idx_packages_product_1
ON packages(product_1_id);

CREATE INDEX IF NOT EXISTS idx_packages_product_2
ON packages(product_2_id);

CREATE INDEX IF NOT EXISTS idx_packages_product_3
ON packages(product_3_id);

CREATE INDEX IF NOT EXISTS idx_packages_created_at
ON packages(created_at DESC);
g
