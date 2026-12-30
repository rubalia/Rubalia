
"use strict";

/**
 * RUBALIA NETWORK
 * Public Packages API
 * Cloudflare Workers + D1
 *
 * Route:
 * GET /api/packages
 *
 * Public access:
 * Returns active packages only.
 * No authentication required.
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

export async function handlePublicPackages(
  request,
  env,
  headers
) {
  const url = new URL(request.url);

  if (
    url.pathname !== "/api/packages" ||
    request.method.toUpperCase() !== "GET"
  ) {
    return null;
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  try {
    const result = await env.DB.prepare(`
      SELECT
        id,
        name,
        category,
        description,
        image_url,
        price,
        stock,
        status
      FROM packages
      WHERE status = 'active'
      ORDER BY id DESC
      LIMIT 5000
    `).all();

    return json({
      success: true,
      packages: result.results || []
    }, 200, headers);

  } catch (error) {
    console.error("Public packages API error:", error);

    return json({
      success: false,
      message: "Unable to load packages."
    }, 500, headers);
  }
}
