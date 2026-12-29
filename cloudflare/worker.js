
"use strict";

/**
 * RUBALIA NETWORK
 * CLOUDFLARE WORKERS BACKEND
 * Main Branch
 */

const FRONTEND_ORIGIN = "https://rubalia.github.io";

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

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");

  const configured = String(
    env.FRONTEND_URL || FRONTEND_ORIGIN
  );

  const allowed = new Set(
    configured.split(",").map(value => {
      try {
        return new URL(value.trim()).origin;
      } catch {
        return "";
      }
    }).filter(Boolean)
  );

  allowed.add(FRONTEND_ORIGIN);

  if (!origin || !allowed.has(origin)) {
    return {};
  }

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods":
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

export default {
  async fetch(request, env) {

    const headers = getCorsHeaders(request, env);
    const url = new URL(request.url);

    // CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers
      });
    }

    // Health Check
    if (
      url.pathname === "/api/health" &&
      request.method === "GET"
    ) {

      try {

        if (!env.DB) {
          return json({
            success: false,
            service: "rubalia-network-api",
            database: "not_configured"
          }, 503, headers);
        }

        await env.DB
          .prepare("SELECT 1 AS ok")
          .first();

        return json({
          success: true,
          service: "rubalia-network-api",
          database: "connected",
          runtime: "cloudflare-workers"
        }, 200, headers);

      } catch (error) {

        console.error(
          "Database health check failed:",
          error.message
        );

        return json({
          success: false,
          service: "rubalia-network-api",
          database: "unavailable"
        }, 503, headers);

      }
    }

    // Unknown API
    return json({
      success: false,
      message: "API endpoint not found."
    }, 404, headers);

  }
};
