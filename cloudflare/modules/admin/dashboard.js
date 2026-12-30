
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Dashboard Module
 * Cloudflare Workers + D1
 *
 * Requires an authenticated user object from the main Worker.
 * Only users with role "admin" can access this module.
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

  if (!adminUser || String(adminUser.role).toLowerCase() !== "admin") {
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
    // These are the only dashboard statistics currently
    // supported by the existing D1 database schema.
    const [totalUsers, activeUsers] = await Promise.all([
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM users
      `).first(),

      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM users
        WHERE status = 'active'
      `).first()
    ]);

    return json({
      success: true,
      dashboard: {
        total_users: Number(totalUsers?.total ?? 0),
        active_users: Number(activeUsers?.total ?? 0),

        // These statistics remain unavailable until
        // their respective D1 tables and APIs exist.
        total_products: null,
        active_products: null,

        total_orders: null,
        pending_orders: null,
        delivered_orders: null
      }
    }, 200, headers);

  } catch (error) {
    console.error("Admin dashboard module error:", error);

    return json({
      success: false,
      message: "Unable to load administrator dashboard data."
    }, 500, headers);
  }
}
