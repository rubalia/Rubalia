
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Announcements Module
 * Cloudflare Workers + D1
 *
 * Routes:
 * GET  /api/admin/messages
 * POST /api/admin/messages
 * POST /api/admin/messages/disable
 *
 * D1 table: admin_announcements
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

function getAdminId(adminUser) {
  return adminUser?.id ??
    adminUser?.user_id ??
    adminUser?.userId ??
    null;
}

function normalizeAnnouncement(row) {
  if (!row) return null;

  return {
    id: row.id,
    text: row.message_text,
    active: Number(row.active) === 1,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function listAnnouncements(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      id,
      message_text,
      active,
      created_at,
      updated_at
    FROM admin_announcements
    ORDER BY created_at DESC
    LIMIT 200
  `).all();

  const messages = (result.results || []).map(normalizeAnnouncement);

  return json({
    success: true,
    messages
  }, 200, headers);
}

async function publishAnnouncement(request, env, headers, adminUser) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({
      success: false,
      message: "Invalid JSON request body."
    }, 400, headers);
  }

  const text = String(body?.text || "").trim();

  if (!text) {
    return json({
      success: false,
      message: "Announcement message is required."
    }, 400, headers);
  }

  if (text.length > 300) {
    return json({
      success: false,
      message: "Announcement cannot exceed 300 characters."
    }, 400, headers);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const adminId = getAdminId(adminUser);

  try {
    /*
     * D1 batch executes these statements atomically.
     * Previous active announcements are disabled before
     * the new announcement is inserted.
     */
    await env.DB.batch([
      env.DB.prepare(`
        UPDATE admin_announcements
        SET active = 0,
            updated_at = ?
        WHERE active = 1
      `).bind(now),

      env.DB.prepare(`
        INSERT INTO admin_announcements (
          id,
          message_text,
          active,
          created_by,
          created_at,
          updated_at
        )
        VALUES (?, ?, 1, ?, ?, ?)
      `).bind(
        id,
        text,
        adminId,
        now,
        now
      )
    ]);

    return json({
      success: true,
      message: "Announcement published successfully.",
      announcement: {
        id,
        text,
        active: true,
        created_at: now,
        updated_at: now
      }
    }, 201, headers);

  } catch (error) {
    console.error("Announcement publish error:", error);

    return json({
      success: false,
      message: "Unable to publish announcement."
    }, 500, headers);
  }
}

async function disableAnnouncement(env, headers) {
  const now = new Date().toISOString();

  try {
    const result = await env.DB.prepare(`
      UPDATE admin_announcements
      SET active = 0,
          updated_at = ?
      WHERE active = 1
    `).bind(now).run();

    return json({
      success: true,
      message: result.meta?.changes
        ? "Running announcement disabled successfully."
        : "There is no active announcement."
    }, 200, headers);

  } catch (error) {
    console.error("Announcement disable error:", error);

    return json({
      success: false,
      message: "Unable to disable announcement."
    }, 500, headers);
  }
}

/**
 * Admin-only announcement routes.
 * Authentication and Admin authorization are handled
 * by the parent Admin Router.
 */
export async function handleAdminAnnouncements(
  request,
  env,
  headers,
  adminUser
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === "/api/admin/messages") {
    if (method === "GET") {
      try {
        return await listAnnouncements(env, headers);
      } catch (error) {
        console.error("Announcement list error:", error);

        return json({
          success: false,
          message: "Unable to load announcements."
        }, 500, headers);
      }
    }

    if (method === "POST") {
      return publishAnnouncement(
        request,
        env,
        headers,
        adminUser
      );
    }

    return json({
      success: false,
      message: "Method not allowed."
    }, 405, {
      ...headers,
      Allow: "GET, POST"
    });
  }

  if (path === "/api/admin/messages/disable") {
    if (method !== "POST") {
      return json({
        success: false,
        message: "Method not allowed."
      }, 405, {
        ...headers,
        Allow: "POST"
      });
    }

    return disableAnnouncement(env, headers);
  }

  return null;
}

/**
 * Public active announcement endpoint.
 * The main Worker Router must explicitly call this
 * handler for GET /api/public/admin-message.
 *
 * No authentication is required for this read-only route.
 */
export async function handlePublicAdminMessage(
  request,
  env,
  headers
) {
  if (
    new URL(request.url).pathname !==
    "/api/public/admin-message"
  ) {
    return null;
  }

  if (request.method !== "GET") {
    return json({
      success: false,
      message: "Method not allowed."
    }, 405, {
      ...headers,
      Allow: "GET"
    });
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  try {
    const row = await env.DB.prepare(`
      SELECT
        id,
        message_text,
        active,
        created_at,
        updated_at
      FROM admin_announcements
      WHERE active = 1
      ORDER BY updated_at DESC
      LIMIT 1
    `).first();

    return json({
      success: true,
      message: row ? normalizeAnnouncement(row) : null
    }, 200, headers);

  } catch (error) {
    console.error("Public announcement error:", error);

    return json({
      success: false,
      message: "Unable to load active announcement."
    }, 500, headers);
  }
}
