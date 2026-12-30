"use strict";

/**
 * RUBALIA NETWORK
 * Admin Dashboard API
 * Cloudflare Workers + D1
 */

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

export async function handleAdminDashboard(
  request,
  env,
  headers,
  adminUser
) {
  if (request.method.toUpperCase() !== "GET") {
    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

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
    const [
      totalUsers,
      activeUsers,
      totalProducts,
      activeProducts,
      totalOrders,
      pendingOrders,
      deliveredOrders
    ] = await Promise.all([

      // TOTAL USERS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM users
      `).first(),

      // ACTIVE USERS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM users
        WHERE status = 'active'
      `).first(),

      // TOTAL PRODUCTS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM products
      `).first(),

      // ACTIVE PRODUCTS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM products
        WHERE status = 'active'
      `).first(),

      // TOTAL ORDERS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM orders
      `).first(),

      // PENDING ORDERS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM orders
        WHERE status = 'pending'
      `).first(),

      // DELIVERED ORDERS
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM orders
        WHERE status = 'delivered'
      `).first()

    ]);

    return json({
      success: true,

      dashboard: {
        total_users: Number(totalUsers?.total ?? 0),
        active_users: Number(activeUsers?.total ?? 0),

        total_products: Number(totalProducts?.total ?? 0),
        active_products: Number(activeProducts?.total ?? 0),

        total_orders: Number(totalOrders?.total ?? 0),
        pending_orders: Number(pendingOrders?.total ?? 0),
        delivered_orders: Number(deliveredOrders?.total ?? 0)
      }

    }, 200, headers);

  } catch (error) {
    console.error(
      "Admin Dashboard API Error:",
      error
    );

    return json({
      success: false,
      message: "Unable to load administrator dashboard data."
    }, 500, headers);
  }
}
