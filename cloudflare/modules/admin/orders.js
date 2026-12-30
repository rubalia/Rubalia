
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Orders API
 * Cloudflare Workers + D1
 *
 * GET   /api/orders/admin/all
 * PATCH /api/orders/:id/status
 * PATCH /api/orders/:id/payment-status
 */

const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "processing",
  "shipped",
  "delivered",
  "cancelled"
];

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers
    }
  });
}

async function readJson(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > 10000) return null;

    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return null;
    }

    return body;
  } catch {
    return null;
  }
}

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

/**
 * GET /api/orders/admin/all
 *
 * Returns orders and their item details.
 */
async function handleGetAll(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      o.*,
      u.full_name AS customer_name,
      u.email AS customer_email
    FROM orders o
    LEFT JOIN users u ON u.id = o.user_id
    ORDER BY o.id DESC
    LIMIT 5000
  `).all();

  const orders = result.results || [];

  if (!orders.length) {
    return json({
      success: true,
      orders: []
    }, 200, headers);
  }

  const itemsByOrder = new Map();

  // Process in chunks to stay within SQLite bind limits.
  for (let start = 0; start < orders.length; start += 400) {
    const batch = orders.slice(start, start + 400);
    const ids = batch.map(order => order.id);
    const placeholders = ids.map(() => "?").join(",");

    const itemResult = await env.DB.prepare(`
      SELECT
        id,
        order_id,
        product_id,
        package_id,
        item_type,
        product_name,
        unit_price,
        quantity,
        subtotal,
        cost_snapshot,
        created_at
      FROM order_items
      WHERE order_id IN (${placeholders})
      ORDER BY id ASC
    `).bind(...ids).all();

    for (const item of itemResult.results || []) {
      const orderId = Number(item.order_id);

      if (!itemsByOrder.has(orderId)) {
        itemsByOrder.set(orderId, []);
      }

      itemsByOrder.get(orderId).push({
        ...item,
        productName: item.product_name,
        unitPrice: item.unit_price
      });
    }
  }

  return json({
    success: true,
    orders: orders.map(order => ({
      ...order,
      payment_collection:
        order.payment_collection || "online",
      items: itemsByOrder.get(Number(order.id)) || []
    }))
  }, 200, headers);
}

/**
 * PATCH /api/orders/:id/status
 *
 * ONLINE:
 * - Payment must be paid before order processing.
 * - Unpaid online orders may be cancelled.
 *
 * CASH ON DELIVERY:
 * - Orders may proceed while payment is pending.
 * - Payment is confirmed separately after delivery.
 */
async function handleUpdateStatus(
  request,
  env,
  headers,
  id
) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const newStatus = normalize(body.status);

  if (!ORDER_STATUSES.includes(newStatus)) {
    return json({
      success: false,
      message: "Invalid order status."
    }, 400, headers);
  }

  const existing = await env.DB.prepare(`
    SELECT
      id,
      status,
      payment_method,
      COALESCE(payment_collection, 'online') AS payment_collection,
      payment_status,
      refund_status
    FROM orders
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  if (!existing) {
    return json({
      success: false,
      message: "Order not found."
    }, 404, headers);
  }

  const currentStatus = normalize(existing.status);
  const currentPaymentStatus = normalize(existing.payment_status);
  const refundStatus = normalize(existing.refund_status);
  const collection = normalize(existing.payment_collection);

  if (currentStatus === "cancelled") {
    return json({
      success: false,
      message: "Cancelled orders cannot be reopened."
    }, 409, headers);
  }

  if (currentStatus === newStatus) {
    return json({
      success: false,
      message: "Order already has this status."
    }, 400, headers);
  }

  if (
    refundStatus === "completed" ||
    currentPaymentStatus === "refunded"
  ) {
    return json({
      success: false,
      message: "Refunded orders cannot be processed."
    }, 409, headers);
  }

  const isCOD = collection === "cash_on_delivery";

  // Online orders require verified payment before processing.
  // Cancellation is allowed even if online payment is pending.
  if (
    !isCOD &&
    newStatus !== "cancelled" &&
    currentPaymentStatus !== "paid"
  ) {
    return json({
      success: false,
      message:
        "Online payment must be verified before processing this order."
    }, 409, headers);
  }

  // Do not allow a COD order to be marked paid through
  // the order-status endpoint. Use payment-status endpoint.
  const updateResult = await env.DB.prepare(`
    UPDATE orders
    SET
      status = ?,

      delivered_at = CASE
        WHEN ? = 'delivered'
        THEN COALESCE(
          delivered_at,
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        )
        ELSE delivered_at
      END,

      updated_at =
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')

    WHERE id = ?
      AND status = ?
      AND payment_status = ?
      AND COALESCE(payment_collection, 'online') = ?
      AND status != 'cancelled'
      AND COALESCE(refund_status, 'not_requested') != 'completed'
      AND payment_status != 'refunded'
      AND (
        ? = 'cancelled'
        OR ? = 'cash_on_delivery'
        OR payment_status = 'paid'
      )
  `).bind(
    newStatus,
    newStatus,
    id,
    existing.status,
    existing.payment_status,
    collection,
    newStatus,
    collection
  ).run();

  if (!updateResult.meta?.changes) {
    return json({
      success: false,
      message:
        "Order could not be updated. Its status may have changed. Reload and try again."
    }, 409, headers);
  }

  const updated = await env.DB.prepare(`
    SELECT *
    FROM orders
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  return json({
    success: true,
    message: "Order status updated successfully.",
    order: updated
  }, 200, headers);
}

/**
 * PATCH /api/orders/:id/payment-status
 *
 * COD payment can only be confirmed:
 * - After delivery.
 * - When current payment_status is pending.
 * - When order is not refunded.
 */
async function handleUpdatePaymentStatus(
  request,
  env,
  headers,
  id
) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const newPaymentStatus = normalize(body.payment_status);

  if (newPaymentStatus !== "paid") {
    return json({
      success: false,
      message: "Only payment confirmation is supported here."
    }, 400, headers);
  }

  const existing = await env.DB.prepare(`
    SELECT
      id,
      status,
      COALESCE(payment_collection, 'online') AS payment_collection,
      payment_status,
      refund_status
    FROM orders
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  if (!existing) {
    return json({
      success: false,
      message: "Order not found."
    }, 404, headers);
  }

  if (
    normalize(existing.payment_collection) !==
    "cash_on_delivery"
  ) {
    return json({
      success: false,
      message:
        "This endpoint is only for Cash on Delivery orders."
    }, 409, headers);
  }

  if (normalize(existing.status) !== "delivered") {
    return json({
      success: false,
      message:
        "COD payment can only be confirmed after delivery."
    }, 409, headers);
  }

  if (
    normalize(existing.refund_status) === "completed" ||
    normalize(existing.payment_status) === "refunded"
  ) {
    return json({
      success: false,
      message:
        "Refunded orders cannot receive payment confirmation."
    }, 409, headers);
  }

  if (normalize(existing.payment_status) === "paid") {
    return json({
      success: false,
      message: "Payment is already confirmed."
    }, 409, headers);
  }

  // COD must be pending before cash confirmation.
  if (normalize(existing.payment_status) !== "pending") {
    return json({
      success: false,
      message:
        "COD payment must be pending before it can be confirmed."
    }, 409, headers);
  }

  const result = await env.DB.prepare(`
    UPDATE orders
    SET
      payment_status = 'paid',
      updated_at =
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')

    WHERE id = ?
      AND status = 'delivered'
      AND payment_collection = 'cash_on_delivery'
      AND payment_status = 'pending'
      AND COALESCE(refund_status, 'not_requested') != 'completed'
  `).bind(id).run();

  if (!result.meta?.changes) {
    return json({
      success: false,
      message:
        "Payment confirmation failed. Reload the order and check its current status."
    }, 409, headers);
  }

  const updated = await env.DB.prepare(`
    SELECT *
    FROM orders
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  return json({
    success: true,
    message: "COD payment confirmed successfully.",
    order: updated
  }, 200, headers);
}

/**
 * ADMIN ORDERS ROUTER
 */
export async function handleAdminOrders(
  request,
  env,
  headers,
  adminUser
) {
  const method = request.method.toUpperCase();
  const path = new URL(request.url).pathname;

  if (
    !adminUser ||
    normalize(adminUser.role) !== "admin"
  ) {
    return json({
      success: false,
      message: "Administrator permission required."
    }, 403, headers);
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  try {
    if (
      path === "/api/orders/admin/all" &&
      method === "GET"
    ) {
      return await handleGetAll(env, headers);
    }

    let match = path.match(
      /^\/api\/orders\/([1-9]\d{0,14})\/status$/
    );

    if (match && method === "PATCH") {
      return await handleUpdateStatus(
        request,
        env,
        headers,
        match[1]
      );
    }

    match = path.match(
      /^\/api\/orders\/([1-9]\d{0,14})\/payment-status$/
    );

    if (match && method === "PATCH") {
      return await handleUpdatePaymentStatus(
        request,
        env,
        headers,
        match[1]
      );
    }

    return json({
      success: false,
      message:
        "Orders API endpoint not found or method not allowed."
    }, 404, headers);

  } catch (error) {
    console.error("Admin orders API error:", error);

    return json({
      success: false,
      message: "Unable to process order request."
    }, 500, headers);
  }
}
