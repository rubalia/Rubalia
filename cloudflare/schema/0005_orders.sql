
-- =========================================================
-- RUBALIA NETWORK
-- ORDERS DATABASE SCHEMA
-- Cloudflare D1 / SQLite
-- Migration: 0005_orders
--
-- Existing users, products and packages are preserved.
-- No existing table or data is deleted.
-- =========================================================

PRAGMA foreign_keys = ON;

-- =========================================================
-- ORDERS
-- =========================================================

CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL,

    order_number TEXT NOT NULL UNIQUE
        CHECK (length(trim(order_number)) BETWEEN 1 AND 40),

    total_amount REAL NOT NULL
        CHECK (total_amount >= 0),

    shipping_name TEXT NOT NULL
        CHECK (length(trim(shipping_name)) BETWEEN 2 AND 120),

    shipping_phone TEXT NOT NULL
        CHECK (length(trim(shipping_phone)) BETWEEN 6 AND 30),

    shipping_address TEXT NOT NULL
        CHECK (length(trim(shipping_address)) BETWEEN 5 AND 2000),

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'confirmed',
                'processing',
                'shipped',
                'delivered',
                'cancelled'
            )
        ),

    payment_method TEXT NOT NULL DEFAULT 'legacy'
        CHECK (
            payment_method IN (
                'legacy',
                'wallet',
                'bkash',
                'nagad',
                'rocket',
                'upay',
                'muktopay',
                'usdt_bep20',
                'sslcommerz',
                'redotpay',
                'binance',
                'bank_transfer'
            )
        ),

    payment_status TEXT NOT NULL DEFAULT 'unverified'
        CHECK (
            payment_status IN (
                'unverified',
                'pending',
                'paid',
                'failed',
                'refunded'
            )
        ),

    -- Commission workflow
    commission_status TEXT NOT NULL DEFAULT 'not_eligible'
        CHECK (
            commission_status IN (
                'not_eligible',
                'pending',
                'released',
                'reversed'
            )
        ),

    delivered_at TEXT,
    refund_period_ends_at TEXT,

    -- Refund workflow
    refund_status TEXT NOT NULL DEFAULT 'not_requested'
        CHECK (
            refund_status IN (
                'not_requested',
                'pending',
                'completed',
                'rejected'
            )
        ),

    refund_requested_at TEXT,
    refund_confirmed_at TEXT,
    refund_confirmed_by INTEGER,
    refund_admin_note TEXT,

    -- One-time checkout GPS location.
    -- This is not live tracking.
    order_location_latitude REAL
        CHECK (
            order_location_latitude IS NULL
            OR order_location_latitude BETWEEN -90 AND 90
        ),

    order_location_longitude REAL
        CHECK (
            order_location_longitude IS NULL
            OR order_location_longitude BETWEEN -180 AND 180
        ),

    order_location_accuracy REAL
        CHECK (
            order_location_accuracy IS NULL
            OR order_location_accuracy BETWEEN 0 AND 100000
        ),

    order_location_captured_at TEXT,

    order_location_source TEXT
        CHECK (
            order_location_source IS NULL
            OR order_location_source = 'gps'
        ),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    updated_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (refund_confirmed_by)
        REFERENCES users(id)
        ON DELETE SET NULL
);

-- Order indexes
CREATE INDEX IF NOT EXISTS idx_orders_user_id
ON orders(user_id);

CREATE INDEX IF NOT EXISTS idx_orders_created_at
ON orders(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_status
ON orders(status);

CREATE INDEX IF NOT EXISTS idx_orders_payment_status
ON orders(payment_status);

CREATE INDEX IF NOT EXISTS idx_orders_refund_status
ON orders(refund_status);

CREATE INDEX IF NOT EXISTS idx_orders_commission_status
ON orders(commission_status);

CREATE INDEX IF NOT EXISTS idx_orders_location_available
ON orders(id)
WHERE
    order_location_latitude IS NOT NULL
    AND order_location_longitude IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_refund_pending
ON orders(updated_at DESC)
WHERE
    status = 'cancelled'
    AND refund_status IN ('not_requested', 'pending');

CREATE INDEX IF NOT EXISTS idx_orders_commission_maturity
ON orders(refund_period_ends_at, id)
WHERE
    commission_status = 'pending'
    AND status = 'delivered'
    AND payment_status = 'paid';


-- =========================================================
-- ORDER ITEMS
-- =========================================================

CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    order_id INTEGER NOT NULL,

    product_id INTEGER,
    package_id INTEGER,

    item_type TEXT NOT NULL DEFAULT 'product'
        CHECK (
            item_type IN ('product', 'package')
        ),

    -- Product/package name snapshot at purchase time.
    product_name TEXT NOT NULL
        CHECK (length(trim(product_name)) BETWEEN 1 AND 180),

    unit_price REAL NOT NULL
        CHECK (unit_price >= 0),

    quantity INTEGER NOT NULL
        CHECK (quantity BETWEEN 1 AND 100),

    subtotal REAL NOT NULL
        CHECK (subtotal >= 0),

    -- JSON cost snapshot used for commission calculations.
    cost_snapshot TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(cost_snapshot)),

    created_at TEXT NOT NULL DEFAULT
        (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

    FOREIGN KEY (order_id)
        REFERENCES orders(id)
        ON DELETE CASCADE,

    FOREIGN KEY (product_id)
        REFERENCES products(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (package_id)
        REFERENCES packages(id)
        ON DELETE RESTRICT,

    CHECK (
        (
            item_type = 'product'
            AND product_id IS NOT NULL
            AND package_id IS NULL
        )
        OR
        (
            item_type = 'package'
            AND package_id IS NOT NULL
            AND product_id IS NULL
        )
    )
);

-- Order item indexes
CREATE INDEX IF NOT EXISTS idx_order_items_order_id
ON order_items(order_id);

CREATE INDEX IF NOT EXISTS idx_order_items_product_id
ON order_items(product_id);

CREATE INDEX IF NOT EXISTS idx_order_items_package_id
ON order_items(package_id);

CREATE INDEX IF NOT EXISTS idx_order_items_item_type
ON order_items(item_type);

-- =========================================================
-- END OF MIGRATION 0005
-- =========================================================
