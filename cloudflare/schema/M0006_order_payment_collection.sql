-- RUBALIA NETWORK
-- Migration: 0006_order_payment_collection
-- Supports Online Payment and Cash on Delivery.
-- Existing orders and order items are preserved.

ALTER TABLE orders
ADD COLUMN payment_collection TEXT NOT NULL DEFAULT 'online'
CHECK (
    payment_collection IN (
        'online',
        'cash_on_delivery'
    )
);

CREATE INDEX IF NOT EXISTS idx_orders_payment_collection
ON orders(payment_collection);

CREATE INDEX IF NOT EXISTS idx_orders_collection_status
ON orders(payment_collection, payment_status, status);
