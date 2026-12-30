
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Orders API Module
 * Cloudflare Workers + D1
 *
 * Routes:
 * GET   /api/orders/admin/all
 * PATCH /api/orders/:id/status
 *
 * Checkout, wallet, payment verification,
 * refund and commission processing are
 * intentionally handled separately.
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

function validId(value) {
  return /^[1-9]\d{0,14}$/.test(String(value));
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

/**
 * GET /api/orders/admin/all
 *
 * Returns orders with customer and item details.
 */
async function handleGetAll(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      o.id,
      o.user_id,
      o.order_number,
      o.total_amount,
      o.shipping_name,
      o.shipping_phone,
      o.shipping_address,
      o.status,
      o.payment_method,
      o.payment_status,
      o.delivered_at,
      o.refund_period_ends_at,
      o.commission_status,
      o.refund_status,
      o.refund_requested_at,
      o.refund_confirmed_at,
      o.refund_confirmed_by,
      o.refund_admin_note,
      o.order_location_latitude,
      o.order_location_longitude,
      o.order_location_accuracy,
      o.order_location_captured_at,
      o.order_location_source,
      o.created_at,
      o.updated_at,
      u.full_name AS customer_name,
      u.email AS customer_email
    FROM orders o
    LEFT JOIN users u
      ON u.id = o.user_id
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

  // Fetch item records in safe-sized batches.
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

  const responseOrders = orders.map(order => ({
    ...order,
    items: itemsByOrder.get(Number(order.id)) || []
  }));

  return json({
    success: true,
    orders: responseOrders
  }, 200, headers);
}

/**
 * PATCH /api/orders/:id/status
 *
 * Only paid and non-refunded orders can be processed.
 * Cancelled orders cannot be reopened.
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

  const newStatus = String(body.status || "")
    .trim()
    .toLowerCase();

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

  if (existing.status === "cancelled") {
    return json({
      success: false,
      message: "Cancelled orders cannot be reopened."
    }, 409, headers);
  }

  if (existing.status === newStatus) {
    return json({
      success: false,
      message: "Order already has this status."
    }, 400, headers);
  }

  if (existing.payment_status !== "paid") {
    return json({
      success: false,
      message: "Order payment must be verified as paid before processing."
    }, 409, headers);
  }

  if (
    existing.refund_status === "completed" ||
    existing.payment_status === "refunded"
  ) {
    return json({
      success: false,
      message: "Refunded orders cannot be processed."
    }, 409, headers);
  }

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
      AND status != 'cancelled'
      AND payment_status = 'paid'
      AND refund_status NOT IN ('completed')
  `).bind(
    newStatus,
    newStatus,
    id
  ).run();

  if (!updateResult.meta?.changes) {
    return json({
      success: false,
      message: "Order could not be updated. Its status or payment may have changed."
    }, 409, headers);
  }

  const updated = await env.DB.prepare(`
    SELECT
      id,
      order_number,
      status,
      payment_status,
      refund_status,
      delivered_at,
      updated_at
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
    String(adminUser.role || "").toLowerCase() !== "admin"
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

    const match = path.match(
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

    if (
      path === "/api/orders" ||
      path.startsWith("/api/orders/")
    ) {
      return json({
        success: false,
        message: "Orders API endpoint not found or method not allowed."
      }, 404, headers);
    }

    return null;

  } catch (error) {
    console.error("Admin orders API error:", error);

    return json({
      success: false,
      message: "Unable to process order request."
    }, 500, headers);
  }
}
