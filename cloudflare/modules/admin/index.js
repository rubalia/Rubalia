
"use strict";

import { handleAdminDashboard } from "./dashboard.js";
import { handleAdminUsers } from "./users.js";
import { handleAdminProducts } from "./products.js";
import { handleAdminPackages } from "./packages.js";
import { handleAdminOrders } from "./orders.js";
import { handleAdminPayments } from "./payments.js";
import { handleAdminWithdrawals } from "./withdrawals.js";
import { handleAdminActivityMonitor } from "./activity-monitor.js";
import { handleAdminAnnouncements } from "./announcements.js";
import { logActivity } from "../activity-logger.js";

/**
 * RUBALIA NETWORK
 * Admin API Router
 * Cloudflare Workers + D1
 *
 * All routes require an authenticated Admin session.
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

/**
 * Run an admin handler and record mutation activity.
 *
 * Never records request bodies, passwords, tokens,
 * payment credentials or other sensitive payloads.
 */
async function runAdminHandler(
  request,
  env,
  headers,
  adminUser,
  handler
) {
  const method = request.method.toUpperCase();
  const path = new URL(request.url).pathname;

  let response;

  try {
    response = await handler();
  } catch (error) {
    if (method !== "GET" && method !== "HEAD") {
      await logActivity(request, env, {
        user: adminUser,
        eventType: "admin_action",
        action: `${method} ${path}`,
        targetType: "admin_api",
        targetId: path,
        status: "failed",
        metadata: {
          http_status: 500
        }
      });
    }

    throw error;
  }

  if (
    method !== "GET" &&
    method !== "HEAD" &&
    response instanceof Response
  ) {
    await logActivity(request, env, {
      user: adminUser,
      eventType: "admin_action",
      action: `${method} ${path}`,
      targetType: "admin_api",
      targetId: path,
      status: response.ok ? "success" : "failed",
      metadata: {
        http_status: response.status
      }
    });
  }

  return response;
}

export async function handleAdminRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;

  const isAdminRoute =
    path === "/api/admin" ||
    path.startsWith("/api/admin/");

  const isProductRoute =
    path === "/api/products" ||
    path.startsWith("/api/products/");

  const isPackageRoute =
    path === "/api/packages" ||
    path.startsWith("/api/packages/");

  const isOrderRoute =
    path === "/api/orders" ||
    path.startsWith("/api/orders/");

  const isPaymentRoute =
    path === "/api/payment" ||
    path.startsWith("/api/payment/");

  const isWalletRoute =
    path === "/api/wallet" ||
    path.startsWith("/api/wallet/");

  const isWithdrawalRoute =
    path === "/api/wallet/admin/withdrawals" ||
    path.startsWith("/api/wallet/admin/withdrawals/");

  if (
    !isAdminRoute &&
    !isProductRoute &&
    !isPackageRoute &&
    !isOrderRoute &&
    !isPaymentRoute &&
    !isWalletRoute
  ) {
    return null;
  }

  // ==========================================
  // AUTHENTICATION
  // ==========================================

  let auth;

  try {
    auth = await authenticate(request, env);
  } catch (error) {
    console.error("Admin authentication error:", error);

    return json({
      success: false,
      message: "Authentication check failed."
    }, 500, headers);
  }

  if (!auth || auth.error || !auth.user) {
    return json({
      success: false,
      message: auth?.error || "Authentication required."
    }, auth?.status || 401, headers);
  }

  // ==========================================
  // ADMIN AUTHORIZATION
  // ==========================================

  if (
    String(auth.user.role || "").toLowerCase() !== "admin"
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

  // ==========================================
  // ADMIN ACTIVITY MONITOR
  // ==========================================

  if (path === "/api/admin/activity-monitor") {
    return handleAdminActivityMonitor(
      request,
      env,
      headers,
      auth.user
    );
  }

  // ==========================================
  // ADMIN DASHBOARD
  // ==========================================

  if (path === "/api/admin/dashboard") {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminDashboard(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN ANNOUNCEMENTS
  //
  // GET  /api/admin/messages
  // POST /api/admin/messages
  // POST /api/admin/messages/disable
  // ==========================================

  if (
    path === "/api/admin/messages" ||
    path === "/api/admin/messages/disable"
  ) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminAnnouncements(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN USERS
  // ==========================================

  if (
    path === "/api/admin/users" ||
    path === "/api/admin/users/stats" ||
    /^\/api\/admin\/users\/\d+$/.test(path)
  ) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminUsers(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN PRODUCTS
  // ==========================================

  if (isProductRoute) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminProducts(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN PACKAGES
  // ==========================================

  if (isPackageRoute) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminPackages(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN ORDERS
  // ==========================================

  if (isOrderRoute) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminOrders(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN WITHDRAWALS
  // ==========================================

  if (isWithdrawalRoute) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminWithdrawals(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // ADMIN PAYMENTS & OTHER WALLET ROUTES
  // ==========================================

  if (isPaymentRoute || isWalletRoute) {
    return runAdminHandler(
      request,
      env,
      headers,
      auth.user,
      () => handleAdminPayments(
        request,
        env,
        headers,
        auth.user
      )
    );
  }

  // ==========================================
  // UNKNOWN ADMIN ROUTE
  // ==========================================

  return json({
    success: false,
    message: "Admin API endpoint not found."
  }, 404, headers);
}
