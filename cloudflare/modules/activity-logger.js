
"use strict";

/**
 * RUBALIA NETWORK
 * Activity Logger
 * Cloudflare Workers + D1
 *
 * Requires:
 * cloudflare/schema/0011_activity_monitor.sql
 */

export async function logActivity(
  request,
  env,
  {
    user = null,
    eventType = "system_event",
    action = "System event",
    targetType = null,
    targetId = null,
    status = "success",
    metadata = null
  } = {}
) {
  if (!env?.DB) return false;

  const allowedStatuses = ["success", "failed", "warning"];

  const safeStatus = allowedStatuses.includes(status)
    ? status
    : "warning";

  const actorId = user?.id
    ? Number(user.id)
    : null;

  const actorName = user?.full_name
    ? String(user.full_name).slice(0, 180)
    : null;

  const actorEmail = user?.email
    ? String(user.email).slice(0, 255)
    : null;

  const actorRole = user?.role
    ? String(user.role).slice(0, 40)
    : null;

  const ipAddress = (
    request?.headers?.get("CF-Connecting-IP") ||
    request?.headers?.get("X-Forwarded-For") ||
    ""
  ).split(",")[0].trim().slice(0, 100) || null;

  const userAgent = (
    request?.headers?.get("User-Agent") || ""
  ).slice(0, 1000) || null;

  let metadataJson = null;

  if (metadata && typeof metadata === "object") {
    try {
      metadataJson = JSON.stringify(metadata).slice(0, 5000);
    } catch {
      metadataJson = null;
    }
  }

  try {
    await env.DB.prepare(`
      INSERT INTO activity_logs (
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
        metadata_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      Number.isSafeInteger(actorId) && actorId > 0
        ? actorId
        : null,
      actorName,
      actorEmail,
      actorRole,
      String(eventType).slice(0, 80),
      String(action).slice(0, 255),
      targetType ? String(targetType).slice(0, 80) : null,
      targetId !== null && targetId !== undefined
        ? String(targetId).slice(0, 120)
        : null,
      safeStatus,
      ipAddress,
      userAgent,
      null,
      metadataJson
    ).run();

    return true;
  } catch (error) {
    // Logging failure must not break the main user action.
    console.error("Activity logging failed:", error);
    return false;
  }
}
