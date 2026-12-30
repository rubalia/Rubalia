
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Activity Monitor API
 * Cloudflare Workers + D1
 *
 * GET /api/admin/activity-monitor
 *
 * Requires 0011_activity_monitor.sql.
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

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isSafeInteger(number)
    ? Math.min(max, Math.max(min, number))
    : fallback;
}

function validDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toISOString()
    : null;
}

export async function handleAdminActivityMonitor(
  request,
  env,
  headers,
  adminUser
) {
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

  const url = new URL(request.url);

  if (
    url.pathname !== "/api/admin/activity-monitor" ||
    request.method.toUpperCase() !== "GET"
  ) {
    return json({
      success: false,
      message: "Activity Monitor endpoint not found."
    }, 404, headers);
  }

  const page = boundedInteger(
    url.searchParams.get("page"), 1, 1, 1000000
  );

  const limit = boundedInteger(
    url.searchParams.get("limit"), 25, 1, 100
  );

  const eventType = String(
    url.searchParams.get("event_type") || ""
  ).trim().slice(0, 80);

  const status = String(
    url.searchParams.get("status") || ""
  ).trim().toLowerCase();

  const search = String(
    url.searchParams.get("search") || ""
  ).trim().slice(0, 120);

  const from = validDate(url.searchParams.get("from"));
  const to = validDate(url.searchParams.get("to"));

  if (url.searchParams.has("from") && !from) {
    return json({
      success: false,
      message: "Invalid from date."
    }, 400, headers);
  }

  if (url.searchParams.has("to") && !to) {
    return json({
      success: false,
      message: "Invalid to date."
    }, 400, headers);
  }

  if (
    status &&
    !["success", "failed", "warning"].includes(status)
  ) {
    return json({
      success: false,
      message: "Invalid activity status."
    }, 400, headers);
  }

  if (from && to && Date.parse(from) > Date.parse(to)) {
    return json({
      success: false,
      message: "The from date must not be after the to date."
    }, 400, headers);
  }

  const conditions = [];
  const params = [];

  if (eventType) {
    conditions.push("event_type = ?");
    params.push(eventType);
  }

  if (status) {
    conditions.push("status = ?");
    params.push(status);
  }

  if (from) {
    conditions.push("created_at >= ?");
    params.push(from);
  }

  if (to) {
    conditions.push("created_at <= ?");
    params.push(to);
  }

  if (search) {
    conditions.push(`(
      actor_name LIKE ?
      OR actor_email LIKE ?
      OR action LIKE ?
      OR target_type LIKE ?
      OR target_id LIKE ?
    )`);

    const term = "%" + search + "%";
    params.push(term, term, term, term, term);
  }

  const where = conditions.length
    ? "WHERE " + conditions.join(" AND ")
    : "";

  try {
    const now = new Date().toISOString();

    // Session is considered active when it has not been
    // revoked, has not expired, and was active within 24 hours.
    const idleCutoff = new Date(
      Date.now() - 24 * 60 * 60 * 1000
    ).toISOString();

    const [
      activeSessions,
      totals,
      eventBreakdown,
      countResult,
      activityResult
    ] = await Promise.all([
      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM user_sessions
        WHERE revoked_at IS NULL
          AND expires_at > ?
          AND last_activity_at > ?
      `).bind(now, idleCutoff).first(),

      env.DB.prepare(`
        SELECT
          COUNT(*) AS total_activities,
          SUM(CASE
            WHEN LOWER(COALESCE(actor_role, '')) = 'admin'
            THEN 1 ELSE 0
          END) AS admin_activities,
          SUM(CASE
            WHEN status IN ('failed', 'warning')
              OR LOWER(event_type) LIKE '%security%'
              OR LOWER(event_type) LIKE '%login_failed%'
            THEN 1 ELSE 0
          END) AS security_alerts
        FROM activity_logs
      `).first(),

      env.DB.prepare(`
        SELECT event_type, COUNT(*) AS total
        FROM activity_logs
        GROUP BY event_type
        ORDER BY total DESC, event_type ASC
        LIMIT 20
      `).all(),

      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM activity_logs
        ${where}
      `).bind(...params).first(),

      env.DB.prepare(`
        SELECT
          id,
          actor_user_id,
          actor_name,
          actor_email,
          actor_role,
          event_type,
          action,
          target_type,
          target_id,
          status,
          ip_address,
          user_agent,
          device_info,
          metadata_json,
          created_at
        FROM activity_logs
        ${where}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      `).bind(
        ...params,
        limit,
        (page - 1) * limit
      ).all()
    ]);

    const totalRecords = Number(countResult?.total || 0);

    return json({
      success: true,

      summary: {
        active_sessions: Number(activeSessions?.total || 0),
        total_activities: Number(totals?.total_activities || 0),
        admin_activities: Number(totals?.admin_activities || 0),
        security_alerts: Number(totals?.security_alerts || 0)
      },

      breakdown: (eventBreakdown.results || []).map(row => ({
        event_type: row.event_type,
        total: Number(row.total || 0)
      })),

      activities: activityResult.results || [],

      pagination: {
        page,
        limit,
        total: totalRecords,
        total_pages: Math.max(1, Math.ceil(totalRecords / limit))
      },

      monitoring: {
        activity_log_table: "connected",
        session_source: "user_sessions",
        event_collection: "requires_event_instrumentation"
      }
    }, 200, headers);

  } catch (error) {
    console.error("Admin Activity Monitor API error:", error);

    return json({
      success: false,
      message: "Unable to load activity monitoring data. Confirm that migration 0011_activity_monitor.sql has been applied."
    }, 500, headers);
  }
}
