
"use strict";

const express = require("express");
const crypto = require("crypto");

const pool = require("../config/database");
const { authenticateToken } = require("../middleware/auth");
const { requireAdmin } = require("../middleware/admin");
const { sendAdminPush } = require("../services/admin-push");

const {
  prepareOrderCommission,
  releaseOrderCommission
} = require("../services/commission.service");

const router = express.Router();

const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "processing",
  "shipped",
  "delivered",
  "cancelled"
];

const MAX_ITEMS = 30;
const MAX_QUANTITY = 100;

// =====================================================
// VALIDATION HELPERS
// =====================================================

function validId(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function validQuantity(value) {
  return Number.isInteger(Number(value)) &&
    Number(value) > 0 &&
    Number(value) <= MAX_QUANTITY;
}

function moneyCents(value) {
  const number = Number(value ?? 0);

  if (!Number.isFinite(number) || number < 0) {
    throw new Error("Invalid cost information.");
  }

  return Math.round(number * 100);
}

function moneyValue(cents) {
  return (cents / 100).toFixed(2);
}

function cleanShipping(body) {
  const shippingName = String(body.shippingName || "").trim();
  const shippingPhone = String(body.shippingPhone || "").trim();
  const shippingAddress = String(body.shippingAddress || "").trim();

  if (
    shippingName.length < 2 ||
    shippingName.length > 120 ||
    shippingPhone.length < 6 ||
    shippingPhone.length > 30 ||
    shippingAddress.length < 5 ||
    shippingAddress.length > 2000
  ) {
    return null;
  }

  return {
    shippingName,
    shippingPhone,
    shippingAddress
  };
}

// =====================================================
// ORDER GPS LOCATION VALIDATION
// Optional: order can proceed without GPS.
// No live tracking.
// =====================================================

function cleanOrderLocation(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw Object.assign(
      new Error("Invalid order location data."),
      { statusCode: 400 }
    );
  }

  const latitude = Number(value.latitude);
  const longitude = Number(value.longitude);
  const accuracy = Number(value.accuracy);

  if (
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90
  ) {
    throw Object.assign(
      new Error("Invalid GPS latitude."),
      { statusCode: 400 }
    );
  }

  if (
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    throw Object.assign(
      new Error("Invalid GPS longitude."),
      { statusCode: 400 }
    );
  }

  if (
    !Number.isFinite(accuracy) ||
    accuracy < 0 ||
    accuracy > 100000
  ) {
    throw Object.assign(
      new Error("Invalid GPS accuracy."),
      { statusCode: 400 }
    );
  }

  const capturedAt = value.capturedAt
    ? new Date(value.capturedAt)
    : new Date();

  if (Number.isNaN(capturedAt.getTime())) {
    throw Object.assign(
      new Error("Invalid GPS capture time."),
      { statusCode: 400 }
    );
  }

  if (capturedAt.getTime() > Date.now() + 5 * 60 * 1000) {
    throw Object.assign(
      new Error("Invalid GPS capture time."),
      { statusCode: 400 }
    );
  }

  return {
    latitude,
    longitude,
    accuracy,
    capturedAt: capturedAt.toISOString(),
    source: "gps"
  };
}

function makeOrderNumber() {
  return (
    "RUB-" +
    Date.now() +
    "-" +
    crypto.randomBytes(3).toString("hex").toUpperCase()
  );
}

// =====================================================
// PRODUCT COST SNAPSHOT
// =====================================================

function buildProductSnapshot(product) {
  return {
    version: 1,
    itemType: "product",
    productCost: moneyValue(moneyCents(product.cost_price)),
    deliveryCost: moneyValue(moneyCents(product.delivery_cost)),
    packagingCost: moneyValue(moneyCents(product.packaging_cost)),
    otherCost: moneyValue(moneyCents(product.other_cost))
  };
}

// =====================================================
// PACKAGE COST SNAPSHOT
// Supports 1, 2 or 3 products.
// Empty optional products are ignored.
// =====================================================

function buildPackageSnapshot(pkg) {
  const componentCosts = [
    pkg.p1_cost,
    pkg.p2_cost,
    pkg.p3_cost
  ]
    .filter(value => value !== null && value !== undefined)
    .map(value => ({
      productCost: moneyValue(moneyCents(value))
    }));

  if (!componentCosts.length) {
    throw new Error("Package must contain at least one product.");
  }

  return {
    version: 2,
    itemType: "package",
    componentCosts,
    deliveryCost: moneyValue(moneyCents(pkg.delivery_cost)),
    packagingCost: moneyValue(moneyCents(pkg.packaging_cost)),
    otherCost: moneyValue(moneyCents(pkg.other_cost))
  };
}

// =====================================================
// POST /api/orders
// Customer: Wallet payment দিয়ে অর্ডার তৈরি
// =====================================================

router.post("/", authenticateToken, async (req, res, next) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const body = req.body || {};

    if (String(body.paymentMethod || "").toLowerCase() !== "wallet") {
      return res.status(400).json({
        success: false,
        message:
          "Only Wallet Balance payment is accepted through this endpoint. Cash on Delivery is not available."
      });
    }

    const items = body.items;

    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > MAX_ITEMS
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide between 1 and 30 order items."
      });
    }

    const shipping = cleanShipping(body);

    if (!shipping) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid shipping details."
      });
    }

    // GPS location is optional.
    const orderLocation = cleanOrderLocation(
      body.orderLocation
    );

    // Combine duplicate items.
    const itemMap = new Map();

    for (const item of items) {
      const type = String(item.type || "product").toLowerCase();

      if (type !== "product" && type !== "package") {
        return res.status(400).json({
          success: false,
          message: "Invalid order item type."
        });
      }

      const id = Number(
        type === "package"
          ? (item.packageId || item.id)
          : (item.productId || item.id)
      );

      const quantity = Number(item.quantity);

      if (!validId(id) || !validQuantity(quantity)) {
        return res.status(400).json({
          success: false,
          message: "One or more order items are invalid."
        });
      }

      const key = `${type}:${id}`;
      const previous = itemMap.get(key);

      const totalQuantity =
        (previous ? previous.quantity : 0) + quantity;

      if (totalQuantity > MAX_QUANTITY) {
        return res.status(400).json({
          success: false,
          message: "Maximum quantity per item is 100."
        });
      }

      itemMap.set(key, {
        type,
        id,
        quantity: totalQuantity
      });
    }

    await client.query("BEGIN");
    transactionStarted = true;

    // Create wallet if it does not exist.
    await client.query(
      `INSERT INTO wallets (user_id)
       VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [req.auth.id]
    );

    const walletResult = await client.query(
      `SELECT id, balance
       FROM wallets
       WHERE user_id = $1
       FOR UPDATE`,
      [req.auth.id]
    );

    if (!walletResult.rows.length) {
      throw Object.assign(
        new Error("Wallet could not be accessed."),
        { statusCode: 400 }
      );
    }

    const wallet = walletResult.rows[0];

    let totalCents = 0;
    const orderItems = [];

    for (const requested of itemMap.values()) {
      const isPackage = requested.type === "package";

      let result;

      if (isPackage) {
        result = await client.query(
          `
          SELECT
            pa.id,
            pa.name,
            pa.price,
            pa.stock,
            pa.delivery_cost,
            pa.packaging_cost,
            pa.other_cost,

            p1.cost_price AS p1_cost,
            p2.cost_price AS p2_cost,
            p3.cost_price AS p3_cost

          FROM packages pa

          JOIN products p1
            ON p1.id = pa.product_1_id

          LEFT JOIN products p2
            ON p2.id = pa.product_2_id

          LEFT JOIN products p3
            ON p3.id = pa.product_3_id

          WHERE pa.id = $1
            AND pa.status = 'active'
            AND p1.status = 'active'
            AND (
              pa.product_2_id IS NULL
              OR p2.status = 'active'
            )
            AND (
              pa.product_3_id IS NULL
              OR p3.status = 'active'
            )

          FOR UPDATE OF pa
          `,
          [requested.id]
        );

      } else {
        result = await client.query(
          `
          SELECT
            id,
            name,
            price,
            stock,
            cost_price,
            delivery_cost,
            packaging_cost,
            other_cost
          FROM products
          WHERE id = $1
            AND status = 'active'
          FOR UPDATE
          `,
          [requested.id]
        );
      }

      if (!result.rows.length) {
        throw Object.assign(
          new Error(
            isPackage
              ? "A selected package or one of its products is unavailable."
              : "A selected product is unavailable."
          ),
          { statusCode: 400 }
        );
      }

      const item = result.rows[0];

      if (Number(item.stock) < requested.quantity) {
        throw Object.assign(
          new Error(`Insufficient stock for ${item.name}.`),
          { statusCode: 409 }
        );
      }

      const unitCents = moneyCents(item.price);
      const subtotalCents = unitCents * requested.quantity;

      totalCents += subtotalCents;

      if (
        !Number.isSafeInteger(totalCents) ||
        totalCents > 99999999999900
      ) {
        throw new Error("Invalid order total.");
      }

      const costSnapshot = isPackage
        ? buildPackageSnapshot(item)
        : buildProductSnapshot(item);

      orderItems.push({
        type: requested.type,
        productId: isPackage ? null : item.id,
        packageId: isPackage ? item.id : null,
        productName: item.name,
        unitPrice: unitCents / 100,
        quantity: requested.quantity,
        subtotal: subtotalCents / 100,
        costSnapshot
      });
    }

    if (totalCents <= 0) {
      throw Object.assign(
        new Error("Order total must be greater than zero."),
        { statusCode: 400 }
      );
    }

    const totalAmount = totalCents / 100;
    const balanceCents = moneyCents(wallet.balance);

    if (balanceCents < totalCents) {
      throw Object.assign(
        new Error(
          "Insufficient wallet balance. Please add funds before placing this order."
        ),
        { statusCode: 409 }
      );
    }

    // Debit wallet.
    const debit = await client.query(
      `UPDATE wallets
       SET balance = balance - $1,
           updated_at = NOW()
       WHERE id = $2
         AND balance >= $1
       RETURNING balance`,
      [totalAmount.toFixed(2), wallet.id]
    );

    if (!debit.rows.length) {
      throw Object.assign(
        new Error("Insufficient wallet balance."),
        { statusCode: 409 }
      );
    }

    const orderNumber = makeOrderNumber();

    const orderResult = await client.query(
      `INSERT INTO orders (
        user_id,
        order_number,
        total_amount,
        shipping_name,
        shipping_phone,
        shipping_address,
        status,
        payment_method,
        payment_status,
        commission_status,
        order_location_latitude,
        order_location_longitude,
        order_location_accuracy,
        order_location_captured_at,
        order_location_source
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        'pending', 'wallet', 'paid', 'not_eligible',
        $7, $8, $9, $10, $11
      )
      RETURNING *`,
      [
        req.auth.id,
        orderNumber,
        totalAmount.toFixed(2),
        shipping.shippingName,
        shipping.shippingPhone,
        shipping.shippingAddress,
        orderLocation ? orderLocation.latitude : null,
        orderLocation ? orderLocation.longitude : null,
        orderLocation ? orderLocation.accuracy : null,
        orderLocation ? orderLocation.capturedAt : null,
        orderLocation ? orderLocation.source : null
      ]
    );

    const order = orderResult.rows[0];

    for (const item of orderItems) {
      await client.query(
        `INSERT INTO order_items (
          order_id,
          product_id,
          package_id,
          item_type,
          product_name,
          unit_price,
          quantity,
          subtotal,
          cost_snapshot
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          order.id,
          item.productId,
          item.packageId,
          item.type,
          item.productName,
          item.unitPrice.toFixed(2),
          item.quantity,
          item.subtotal.toFixed(2),
          JSON.stringify(item.costSnapshot)
        ]
      );

      // Reduce stock.
      const stockResult = await client.query(
        item.type === "package"
          ? `UPDATE packages
             SET stock = stock - $1,
                 updated_at = NOW()
             WHERE id = $2
               AND stock >= $1
             RETURNING id`
          : `UPDATE products
             SET stock = stock - $1,
                 updated_at = NOW()
             WHERE id = $2
               AND stock >= $1
             RETURNING id`,
        [
          item.quantity,
          item.type === "package"
            ? item.packageId
            : item.productId
        ]
      );

      if (!stockResult.rows.length) {
        throw Object.assign(
          new Error(
            `Stock changed while placing order: ${item.productName}.`
          ),
          { statusCode: 409 }
        );
      }
    }

    // Record wallet transaction.
    await client.query(
      `INSERT INTO wallet_transactions (
        wallet_id,
        transaction_type,
        amount,
        reference,
        description,
        status
      )
      VALUES ($1, 'purchase', $2, $3, $4, 'completed')`,
      [
        wallet.id,
        totalAmount.toFixed(2),
        orderNumber,
        "Payment for order " + orderNumber
      ]
    );

    // Commit order before sending notification.
    await client.query("COMMIT");
    transactionStarted = false;

    // ADMIN PUSH: NEW ORDER
    sendAdminPush("new_order", {
      reference: orderNumber,
      message: `A new order of ${totalAmount.toFixed(2)} has been placed.`
    }).catch(error => {
      console.error(
        "New order Admin push failed:",
        error.message
      );
    });

    return res.status(201).json({
      success: true,
      message:
        "Wallet payment successful. Your order has been placed and is waiting for Admin confirmation.",
      order: {
        id: order.id,
        order_number: order.order_number,
        total_amount: order.total_amount,
        status: order.status,
        payment_method: order.payment_method,
        payment_status: order.payment_status,
        created_at: order.created_at,
        shipping_name: order.shipping_name,
        shipping_phone: order.shipping_phone,
        shipping_address: order.shipping_address,
        order_location_latitude: order.order_location_latitude,
        order_location_longitude: order.order_location_longitude,
        order_location_accuracy: order.order_location_accuracy,
        order_location_captured_at: order.order_location_captured_at,
        order_location_source: order.order_location_source,
        items: orderItems.map(item => ({
          type: item.type,
          productId: item.productId,
          packageId: item.packageId,
          productName: item.productName,
          unitPrice: item.unitPrice,
          quantity: item.quantity,
          subtotal: item.subtotal
        })),
        wallet_balance: debit.rows[0].balance
      }
    });

  } catch (error) {
    if (transactionStarted) {
      await client.query("ROLLBACK").catch(() => {});
    }

    if (error.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message
      });
    }

    next(error);

  } finally {
    client.release();
  }
});

// =====================================================
// GET /api/orders
// Customer: নিজের অর্ডার দেখবে।
// =====================================================

router.get("/", authenticateToken, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT
        o.id,
        o.order_number,
        o.total_amount,
        o.shipping_name,
        o.shipping_phone,
        o.shipping_address,
        o.status,
        o.payment_method,
        o.payment_status,
        o.commission_status,
        o.refund_status,
        o.refund_period_ends_at,
        o.refund_requested_at,
        o.refund_confirmed_at,
        o.refund_admin_note,
        o.order_location_latitude,
        o.order_location_longitude,
        o.order_location_accuracy,
        o.order_location_captured_at,
        o.order_location_source,
        o.created_at,
        o.updated_at,

        COALESCE(
          json_agg(
            json_build_object(
              'type', COALESCE(oi.item_type, 'product'),
              'productId', oi.product_id,
              'packageId', oi.package_id,
              'productName', oi.product_name,
              'unitPrice', oi.unit_price,
              'quantity', oi.quantity,
              'subtotal', oi.subtotal
            )
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'
        ) AS items

       FROM orders o

       LEFT JOIN order_items oi
         ON oi.order_id = o.id

       WHERE o.user_id = $1

       GROUP BY o.id
       ORDER BY o.created_at DESC`,
      [req.auth.id]
    );

    return res.json({
      success: true,
      orders: result.rows
    });

  } catch (error) {
    next(error);
  }
});

// =====================================================
// GET /api/orders/admin/all
// Admin: সব অর্ডার দেখবে।
// =====================================================

router.get(
  "/admin/all",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    try {
      const result = await pool.query(
        `SELECT
          o.id,
          o.order_number,
          o.user_id,
          u.full_name AS customer_name,
          u.email AS customer_email,
          o.total_amount,
          o.shipping_name,
          o.shipping_phone,
          o.shipping_address,
          o.status,
          o.payment_method,
          o.payment_status,
          o.commission_status,
          o.refund_status,
          o.refund_period_ends_at,
          o.refund_requested_at,
          o.refund_confirmed_at,
          o.refund_admin_note,
          o.order_location_latitude,
          o.order_location_longitude,
          o.order_location_accuracy,
          o.order_location_captured_at,
          o.order_location_source,
          o.created_at,
          o.updated_at,

          COALESCE(
            json_agg(
              json_build_object(
                'type', COALESCE(oi.item_type, 'product'),
                'productId', oi.product_id,
                'packageId', oi.package_id,
                'productName', oi.product_name,
                'unitPrice', oi.unit_price,
                'quantity', oi.quantity,
                'subtotal', oi.subtotal
              )
            ) FILTER (WHERE oi.id IS NOT NULL),
            '[]'
          ) AS items

         FROM orders o

         JOIN users u
           ON u.id = o.user_id

         LEFT JOIN order_items oi
           ON oi.order_id = o.id

         GROUP BY o.id, u.full_name, u.email
         ORDER BY o.created_at DESC
         LIMIT 500`
      );

      return res.json({
        success: true,
        orders: result.rows
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// PATCH /api/orders/:id/status
// Admin: অর্ডারের অবস্থা পরিবর্তন করবে.
// =====================================================

router.patch(
  "/:id/status",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    const client = await pool.connect();
    let transactionStarted = false;

    try {
      const orderId = Number(req.params.id);
      const status = String(req.body.status || "")
        .trim()
        .toLowerCase();

      if (!validId(orderId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid order ID."
        });
      }

      if (!ORDER_STATUSES.includes(status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid order status."
        });
      }

      await client.query("BEGIN");
      transactionStarted = true;

      const currentResult = await client.query(
        `SELECT
          id,
          order_number,
          status,
          payment_method,
          payment_status,
          commission_status,
          refund_status
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId]
      );

      if (!currentResult.rows.length) {
        throw Object.assign(
          new Error("Order not found."),
          { statusCode: 404 }
        );
      }

      const current = currentResult.rows[0];

      if (
        current.payment_status !== "paid" &&
        current.payment_method !== "legacy"
      ) {
        throw Object.assign(
          new Error(
            "This order cannot be processed because its payment has not been verified."
          ),
          { statusCode: 409 }
        );
      }

      if (current.payment_status === "refunded") {
        throw Object.assign(
          new Error("A refunded order cannot be changed."),
          { statusCode: 409 }
        );
      }

      if (current.refund_status === "completed") {
        throw Object.assign(
          new Error("A completed refund order cannot be changed."),
          { statusCode: 409 }
        );
      }

      if (current.status === "cancelled" && status !== "cancelled") {
        throw Object.assign(
          new Error("A cancelled order cannot be reopened."),
          { statusCode: 409 }
        );
      }

      if (current.status === status) {
        await client.query("COMMIT");
        transactionStarted = false;

        return res.json({
          success: true,
          message: "Order already has this status.",
          order: current
        });
      }

      let result;
      let commissionResult = null;

      if (status === "delivered") {
        if (current.status === "cancelled") {
          throw Object.assign(
            new Error("A cancelled order cannot be delivered."),
            { statusCode: 409 }
          );
        }

        await client.query(
          `UPDATE orders
           SET
             status = 'delivered',
             delivered_at = NOW(),
             updated_at = NOW()
           WHERE id = $1`,
          [orderId]
        );

        if (current.payment_status === "paid") {
          const prepared = await prepareOrderCommission(
            client,
            orderId
          );

          if (
            prepared.success &&
            prepared.status === "pending"
          ) {
            commissionResult = await releaseOrderCommission(
              client,
              orderId
            );

          } else if (
            prepared.success &&
            prepared.status === "released"
          ) {
            commissionResult = {
              success: true,
              duplicate: true,
              message: "Commission has already been released."
            };

          } else {
            commissionResult = {
              success: false,
              status: "not_eligible",
              message:
                prepared.message || "Commission was not prepared."
            };
          }
        }

        result = await client.query(
          `SELECT
             id,
             order_number,
             status,
             payment_method,
             payment_status,
             delivered_at,
             commission_status,
             refund_period_ends_at,
             refund_status,
             updated_at
           FROM orders
           WHERE id = $1`,
          [orderId]
        );

      } else if (status === "cancelled") {
        result = await client.query(
          `UPDATE orders
           SET
             status = 'cancelled',
             updated_at = NOW()
           WHERE id = $1
           RETURNING
             id,
             order_number,
             status,
             payment_method,
             payment_status,
             commission_status,
             refund_status,
             updated_at`,
          [orderId]
        );

      } else {
        if (current.status === "delivered") {
          throw Object.assign(
            new Error(
              "A delivered order cannot be moved to another processing status. Cancel it first if a refund discussion is required."
            ),
            { statusCode: 409 }
          );
        }

        result = await client.query(
          `UPDATE orders
           SET
             status = $1,
             updated_at = NOW()
           WHERE id = $2
           RETURNING
             id,
             order_number,
             status,
             payment_method,
             payment_status,
             commission_status,
             refund_status,
             updated_at`,
          [status, orderId]
        );
      }

      await client.query("COMMIT");
      transactionStarted = false;

      let message;

      if (status === "delivered") {
        if (commissionResult && commissionResult.success) {
          message =
            "Order delivered. Eligible commissions have been credited to member wallets.";
        } else {
          message =
            "Order delivered. Commission was not credited. Please check commission settings and legal approval.";
        }

      } else if (status === "cancelled") {
        message =
          "Order cancelled. No money has been refunded. Admin must contact the customer and confirm a refund separately.";

      } else {
        message = "Order status updated successfully.";
      }

      return res.json({
        success: true,
        message,
        commission: commissionResult,
        order: result.rows[0]
      });

    } catch (error) {
      if (transactionStarted) {
        await client.query("ROLLBACK").catch(() => {});
      }

      if (error.statusCode) {
        return res.status(error.statusCode).json({
          success: false,
          message: error.message
        });
      }

      next(error);

    } finally {
      client.release();
    }
  }
);

module.exports = router;
