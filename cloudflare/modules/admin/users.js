
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Users API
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

function isAdmin(user) {
  return user && String(user.role).toLowerCase() === "admin";
}

function publicUser(user) {
  return {
    id: user.id,
    user_id: user.id,
    member_id: `RUB${String(user.id).padStart(6, "0")}`,
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    status: user.status,
    sponsor_id: user.sponsor_id ?? null,
    partner_activated_at: user.partner_activated_at ?? null,
    avatar_url: user.avatar_url ?? null,
    created_at: user.created_at,
    updated_at: user.updated_at
  };
}

function integer(value, fallback, min, max) {
  const n = Number(value);
  return Number.isInteger(n)
    ? Math.min(max, Math.max(min, n))
    : fallback;
}

export async function handleAdminUsers(
  request,
  env,
  headers,
  adminUser
) {
  if (!isAdmin(adminUser)) {
    return json({
      success: false,
      message: "Administrator permission required."
    }, 403, headers);
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection unavailable."
    }, 503, headers);
  }

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  try {
    // USER STATISTICS
    if (path === "/api/admin/users/stats") {
      if (method !== "GET") {
        return json({
          success: false,
          message: "Method not allowed."
        }, 405, headers);
      }

      const stats = await env.DB.prepare(`
        SELECT
          COUNT(*) AS total_users,
          SUM(CASE WHEN status = 'active'
              THEN 1 ELSE 0 END) AS active_users,
          SUM(CASE WHEN status <> 'active'
              THEN 1 ELSE 0 END) AS inactive_users,
          SUM(CASE WHEN role = 'partner'
              THEN 1 ELSE 0 END) AS total_partners
        FROM users
      `).first();

      return json({
        success: true,
        stats: {
          total_users: Number(stats?.total_users ?? 0),
          active_users: Number(stats?.active_users ?? 0),
          inactive_users: Number(stats?.inactive_users ?? 0),
          total_partners: Number(stats?.total_partners ?? 0)
        }
      }, 200, headers);
    }

    // USER LIST
    if (path === "/api/admin/users") {
      if (method !== "GET") {
        return json({
          success: false,
          message: "Method not allowed."
        }, 405, headers);
      }

      const page = integer(
        url.searchParams.get("page"), 1, 1, 1000000
      );

      const limit = integer(
        url.searchParams.get("limit"), 20, 1, 100
      );

      const search = String(
        url.searchParams.get("search") || ""
      ).trim().slice(0, 120);

      const role = String(
        url.searchParams.get("role") || ""
      ).trim().toLowerCase();

      const status = String(
        url.searchParams.get("status") || ""
      ).trim().toLowerCase();

      const conditions = [];
      const params = [];

      if (search) {
        conditions.push(`
          (
            CAST(id AS TEXT) LIKE ?
            OR full_name LIKE ?
            OR email LIKE ?
          )
        `);

        const term = `%${search}%`;
        params.push(term, term, term);
      }

      if (role && role !== "all") {
        conditions.push("LOWER(role) = ?");
        params.push(role);
      }

      if (status && status !== "all") {
        conditions.push("LOWER(status) = ?");
        params.push(status);
      }

      const where = conditions.length
        ? "WHERE " + conditions.join(" AND ")
        : "";

      const count = await env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM users
        ${where}
      `).bind(...params).first();

      const total = Number(count?.total ?? 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const offset = (page - 1) * limit;

      const result = await env.DB.prepare(`
        SELECT
          id,
          full_name,
          email,
          role,
          status,
          sponsor_id,
          partner_activated_at,
          avatar_url,
          created_at,
          updated_at
        FROM users
        ${where}
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      `).bind(...params, limit, offset).all();

      return json({
        success: true,
        users: (result.results || []).map(publicUser),
        pagination: {
          page,
          limit,
          total,
          totalPages,
          total_pages: totalPages
        }
      }, 200, headers);
    }

    // USER DETAILS
    const match = path.match(
      /^\/api\/admin\/users\/(\d+)$/
    );

    if (match) {
      if (method !== "GET") {
        return json({
          success: false,
          message: "Method not allowed."
        }, 405, headers);
      }

      const id = Number(match[1]);

      if (!Number.isSafeInteger(id) || id < 1) {
        return json({
          success: false,
          message: "Invalid user ID."
        }, 400, headers);
      }

      const user = await env.DB.prepare(`
        SELECT
          id,
          full_name,
          email,
          role,
          status,
          sponsor_id,
          partner_activated_at,
          avatar_url,
          created_at,
          updated_at
        FROM users
        WHERE id = ?
        LIMIT 1
      `).bind(id).first();

      if (!user) {
        return json({
          success: false,
          message: "User not found."
        }, 404, headers);
      }

      return json({
        success: true,
        user: publicUser(user)
      }, 200, headers);
    }

    return null;

  } catch (error) {
    console.error("Admin Users API error:", error);

    return json({
      success: false,
      message: "Unable to load administrator user data."
    }, 500, headers);
  }
}
