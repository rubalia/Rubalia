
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
 * Public:
 * GET  /api/public/admin-message
 *
 * D1 table:
 * admin_announcements
 */

// =====================================================
// RESPONSE
// =====================================================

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

// =====================================================
// HELPERS
// =====================================================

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

function methodNotAllowed(headers, allow) {
  return json({
    success: false,
    message: "Method not allowed."
  }, 405, {
    ...headers,
    Allow: allow
  });
}

async function readAnnouncementBody(request) {
  try {
    const contentLength = Number(
      request.headers.get("Content-Length") || 0
    );

    if (
      Number.isFinite(contentLength) &&
      contentLength > 10000
    ) {
      return {
        error: "Request body is too large.",
        status: 413
      };
    }

    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return {
        error: "Invalid request body.",
        status: 400
      };
    }

    return { body };

  } catch {
    return {
      error: "Invalid JSON request body.",
      status: 400
    };
  }
}

// =====================================================
// LIST ANNOUNCEMENTS
// GET /api/admin/messages
// =====================================================

async function listAnnouncements(env, headers) {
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
        message_text,
        active,
        created_at,
        updated_at
      FROM admin_announcements
      ORDER BY created_at DESC
      LIMIT 200
    `).all();

    const messages = (result.results || [])
      .map(normalizeAnnouncement);

    return json({
      success: true,
      messages
    }, 200, headers);

  } catch (error) {
    console.error("Announcement list error:", error);

    return json({
      success: false,
      message: "Unable to load announcements."
    }, 500, headers);
  }
}

// =====================================================
// PUBLISH ANNOUNCEMENT
// POST /api/admin/messages
// =====================================================

async function publishAnnouncement(
  request,
  env,
  headers,
  adminUser
) {
  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  const adminId = getAdminId(adminUser);

  if (adminId === null || adminId === undefined) {
    return json({
      success: false,
      message: "Admin identity is unavailable."
    }, 401, headers);
  }

  const parsed = await readAnnouncementBody(request);

  if (parsed.error) {
    return json({
      success: false,
      message: parsed.error
    }, parsed.status, headers);
  }

  const rawText = parsed.body.text;

  if (typeof rawText !== "string") {
    return json({
      success: false,
      message: "Announcement message must be text."
    }, 400, headers);
  }

  const text = rawText.trim();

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

  try {
    /*
     * Previous active announcements are disabled.
     * The new announcement is inserted as active.
     *
     * D1 batch executes the statements atomically.
     */

    await env.DB.batch([
      env.DB.prepare(`
        UPDATE admin_announcements
        SET
          active = 0,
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

// =====================================================
// DISABLE ANNOUNCEMENT
// POST /api/admin/messages/disable
// =====================================================

async function disableAnnouncement(env, headers) {
  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  const now = new Date().toISOString();

  try {
    const result = await env.DB.prepare(`
      UPDATE admin_announcements
      SET
        active = 0,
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

// =====================================================
// ADMIN ANNOUNCEMENT ROUTER
//
// Parent Admin Router must authenticate the user
// and verify role === "admin" before calling this.
// =====================================================

export async function handleAdminAnnouncements(
  request,
  env,
  headers,
  adminUser
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // ---------------------------------------------------
  // LIST / PUBLISH
  // ---------------------------------------------------

  if (path === "/api/admin/messages") {
    if (method === "GET") {
      return listAnnouncements(env, headers);
    }

    if (method === "POST") {
      return publishAnnouncement(
        request,
        env,
        headers,
        adminUser
      );
    }

    return methodNotAllowed(headers, "GET, POST");
  }

  // ---------------------------------------------------
  // DISABLE
  // ---------------------------------------------------

  if (path === "/api/admin/messages/disable") {
    if (method !== "POST") {
      return methodNotAllowed(headers, "POST");
    }

    return disableAnnouncement(env, headers);
  }

  return null;
}

// =====================================================
// PUBLIC ACTIVE ANNOUNCEMENT
// GET /api/public/admin-message
//
// No authentication required.
// Read-only endpoint.
// =====================================================

export async function handlePublicAdminMessage(
  request,
  env,
  headers
) {
  const url = new URL(request.url);

  if (url.pathname !== "/api/public/admin-message") {
    return null;
  }

  const method = request.method.toUpperCase();

  if (method !== "GET") {
    return methodNotAllowed(headers, "GET");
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
      message: normalizeAnnouncement(row)
    }, 200, headers);

  } catch (error) {
    console.error("Public announcement error:", error);

    return json({
      success: false,
      message: "Unable to load active announcement."
    }, 500, headers);
  }
}
