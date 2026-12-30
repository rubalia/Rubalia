
-- =========================================================
-- RUBALIA NETWORK
-- ORDER PAYMENT COLLECTION MIGRATION
-- Cloudflare D1 / SQLite
-- Migration: 0006_order_payment_collection
--
-- Supports:
-- 1. Online Payment
-- 2. Cash on Delivery (COD)
--
-- Existing orders and customer data are preserved.
-- =========================================================

-- Add payment collection method to existing orders.
-- Default is online for existing and new records.

ALTER TABLE orders
ADD COLUMN payment_collection TEXT NOT NULL DEFAULT 'online'
CHECK (
    payment_collection IN (
        'online',
        'cash_on_delivery'
    )
);

-- Index for filtering by payment collection.
CREATE INDEX IF NOT EXISTS idx_orders_payment_collection
ON orders(payment_collection);

-- Combined index for order and payment status filtering.
CREATE INDEX IF NOT EXISTS idx_orders_collection_status
ON orders(
    payment_collection,
    payment_status,
    status
);

-- =========================================================
-- END OF MIGRATION 0006
-- =========================================================
