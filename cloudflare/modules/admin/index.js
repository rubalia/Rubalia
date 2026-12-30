
"use strict";

import { handleAdminDashboard } from "./dashboard.js";
import { handleAdminUsers } from "./users.js";
import { handleAdminProducts } from "./products.js";
import { handleAdminPackages } from "./packages.js";
import { handleAdminOrders } from "./orders.js";
import { handleAdminPayments } from "./payments.js";
import { handleAdminWithdrawals } from "./withdrawals.js";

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
  // ADMIN DASHBOARD
  // ==========================================

  if (path === "/api/admin/dashboard") {
    return handleAdminDashboard(
      request,
      env,
      headers,
      auth.user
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
    return handleAdminUsers(
      request,
      env,
      headers,
      auth.user
    );
  }

  // ==========================================
  // ADMIN PRODUCTS
  // ==========================================

  if (isProductRoute) {
    return handleAdminProducts(
      request,
      env,
      headers,
      auth.user
    );
  }

  // ==========================================
  // ADMIN PACKAGES
  // ==========================================

  if (isPackageRoute) {
    return handleAdminPackages(
      request,
      env,
      headers,
      auth.user
    );
  }

  // ==========================================
  // ADMIN ORDERS
  // ==========================================

  if (isOrderRoute) {
    return handleAdminOrders(
      request,
      env,
      headers,
      auth.user
    );
  }

  // ==========================================
  // ADMIN WITHDRAWALS
  // ==========================================

  if (isWithdrawalRoute) {
    return handleAdminWithdrawals(
      request,
      env,
      headers,
      auth.user
    );
  }

  // ==========================================
  // ADMIN PAYMENTS & OTHER WALLET ROUTES
  // ==========================================

  if (isPaymentRoute || isWalletRoute) {
    return handleAdminPayments(
      request,
      env,
      headers,
      auth.user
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
