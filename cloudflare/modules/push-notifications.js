
"use strict";

/**
 * RUBALIA NETWORK
 * Push Notification API
 * Cloudflare Workers + D1
 *
 * D1 schema: manually executed 0012 SQL
 *
 * Android:
 * POST   /api/push/device-token
 * DELETE /api/push/device-token
 *
 * Web:
 * POST   /api/push/subscription
 * DELETE /api/push/subscription
 *
 * Admin:
 * GET    /api/push/messages
 * POST   /api/push/messages
 * PATCH  /api/push/messages/:id
 * DELETE /api/push/messages/:id
 * POST   /api/push/messages/:id/send
 * POST   /api/push/broadcast
 *
 * FCM/Web Push delivery remains disabled until
 * provider credentials and delivery implementation
 * are configured.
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

function clean(value, max = 500) {
  return typeof value === "string"
    ? value.trim().slice(0, max)
    : "";
}

async function readBody(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > 20000) return null;

    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return null;
    }

    return body;
  } catch {
    return null;
  }
}

function isAdmin(user) {
  return String(user?.role || "").toLowerCase() === "admin";
}

async function authenticateUser(request, env, authenticate) {
  try {
    const auth = await authenticate(request, env);

    if (!auth || auth.error || !auth.user) {
      return {
        error: auth?.error || "Authentication required.",
        status: auth?.status || 401
      };
    }

    return { user: auth.user };
  } catch (error) {
    console.error("Push authentication error:", error);

    return {
      error: "Authentication check failed.",
      status: 500
    };
  }
}

function validateNotification(body) {
  const title = clean(body?.title, 100);
  const message = clean(body?.message, 500);
  const link = clean(body?.link, 2000);
  const audience = clean(
    body?.audience || "all",
    30
  ).toLowerCase();

  const category = clean(
    body?.category || "general",
    50
  );

  const priority = clean(
    body?.priority || "Medium",
    20
  );

  if (title.length < 2) {
    return { error: "Title must contain at least 2 characters." };
  }

  if (message.length < 2) {
    return { error: "Message must contain at least 2 characters." };
  }

  if (!["all", "partners", "customers"].includes(audience)) {
    return { error: "Invalid audience." };
  }

  if (!["Critical", "High", "Medium", "Low"].includes(priority)) {
    return { error: "Invalid priority." };
  }

  if (link) {
    try {
      const parsed = new URL(link);

      if (parsed.protocol !== "https:") {
        return { error: "Notification link must use HTTPS." };
      }
    } catch {
      return { error: "Invalid notification link." };
    }
  }

  return {
    value: {
      title,
      message,
      link: link || null,
      audience,
      category,
      priority
    }
  };
}

// =====================================================
// ANDROID DEVICE TOKEN
// =====================================================

async function registerDevice(request, env, headers, user) {
  const body = await readBody(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request."
    }, 400, headers);
  }

  const token = clean(
    body.token || body.device_token,
    4096
  );

  const deviceInfo = clean(
    body.deviceInfo || body.device_info || "",
    500
  );

  if (token.length < 50) {
    return json({
      success: false,
      message: "Invalid device token."
    }, 400, headers);
  }

  try {
    await env.DB.prepare(`
      INSERT INTO push_devices (
        user_id,
        device_token,
        platform,
        device_info,
        is_active
      )
      VALUES (?, ?, 'android', ?, 1)
      ON CONFLICT(device_token)
      DO UPDATE SET
        user_id = excluded.user_id,
        device_info = excluded.device_info,
        is_active = 1,
        updated_at = datetime('now')
    `).bind(
      user.id,
      token,
      deviceInfo || null
    ).run();

    return json({
      success: true,
      message: "Device registered successfully."
    }, 200, headers);

  } catch (error) {
    console.error("Device registration failed:", error);

    return json({
      success: false,
      message: "Could not register device."
    }, 500, headers);
  }
}

async function removeDevice(request, env, headers, user) {
  const body = await readBody(request);

  const token = clean(
    body?.token || body?.device_token,
    4096
  );

  if (!token) {
    return json({
      success: false,
      message: "Device token required."
    }, 400, headers);
  }

  try {
    await env.DB.prepare(`
      DELETE FROM push_devices
      WHERE user_id = ?
        AND device_token = ?
    `).bind(user.id, token).run();

    return json({
      success: true,
      message: "Device removed."
    }, 200, headers);

  } catch (error) {
    console.error("Device removal failed:", error);

    return json({
      success: false,
      message: "Could not remove device."
    }, 500, headers);
  }
}

// =====================================================
// WEB PUSH SUBSCRIPTION
// =====================================================

async function registerSubscription(
  request,
  env,
  headers,
  user
) {
  const body = await readBody(request);
  const subscription = body?.subscription || body;

  const endpoint = clean(subscription?.endpoint, 4000);
  const p256dh = clean(
    subscription?.keys?.p256dh || subscription?.p256dh,
    500
  );
  const auth = clean(
    subscription?.keys?.auth || subscription?.auth,
    500
  );

  if (
    !endpoint ||
    !endpoint.startsWith("https://") ||
    !p256dh ||
    !auth
  ) {
    return json({
      success: false,
      message: "Invalid Web Push subscription."
    }, 400, headers);
  }

  const expiration = subscription?.expirationTime;

  const expirationTime =
    Number.isFinite(expiration)
      ? Math.floor(expiration)
      : null;

  const userAgent = clean(
    request.headers.get("User-Agent") || "",
    500
  );

  try {
    await env.DB.prepare(`
      INSERT INTO push_subscriptions (
        user_id,
        endpoint,
        p256dh,
        auth,
        expiration_time,
        user_agent
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint)
      DO UPDATE SET
        user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        expiration_time = excluded.expiration_time,
        user_agent = excluded.user_agent,
        updated_at = datetime('now'),
        last_seen_at = datetime('now')
    `).bind(
      user.id,
      endpoint,
      p256dh,
      auth,
      expirationTime,
      userAgent || null
    ).run();

    return json({
      success: true,
      message: "Web Push subscription saved."
    }, 200, headers);

  } catch (error) {
    console.error("Subscription registration failed:", error);

    return json({
      success: false,
      message: "Could not save Web Push subscription."
    }, 500, headers);
  }
}

async function removeSubscription(
  request,
  env,
  headers,
  user
) {
  const body = await readBody(request);

  const endpoint = clean(
    body?.endpoint || body?.subscription?.endpoint,
    4000
  );

  if (!endpoint) {
    return json({
      success: false,
      message: "Subscription endpoint required."
    }, 400, headers);
  }

  try {
    await env.DB.prepare(`
      DELETE FROM push_subscriptions
      WHERE user_id = ?
        AND endpoint = ?
    `).bind(user.id, endpoint).run();

    return json({
      success: true,
      message: "Subscription removed."
    }, 200, headers);

  } catch (error) {
    console.error("Subscription removal failed:", error);

    return json({
      success: false,
      message: "Could not remove subscription."
    }, 500, headers);
  }
}

// =====================================================
// ADMIN: LIST NOTIFICATIONS
// =====================================================

async function listMessages(env, headers) {
  try {
    const result = await env.DB.prepare(`
      SELECT
        id,
        title,
        message,
        link,
        audience,
        category,
        priority,
        status,
        recipient_count,
        device_count,
        success_count,
        failure_count,
        created_by,
        created_at,
        updated_at,
        sent_at
      FROM admin_push_messages
      ORDER BY created_at DESC
      LIMIT 200
    `).all();

    return json({
      success: true,
      messages: result.results || []
    }, 200, headers);

  } catch (error) {
    console.error("Notification list failed:", error);

    return json({
      success: false,
      message: "Could not load notifications."
    }, 500, headers);
  }
}

// =====================================================
// ADMIN: CREATE DRAFT
// =====================================================

async function createDraft(request, env, headers, admin) {
  const body = await readBody(request);
  const validation = validateNotification(body);

  if (validation.error) {
    return json({
      success: false,
      message: validation.error
    }, 400, headers);
  }

  const item = validation.value;

  try {
    const result = await env.DB.prepare(`
      INSERT INTO admin_push_messages (
        title,
        message,
        link,
        audience,
        category,
        priority,
        status,
        created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, 'draft', ?)
    `).bind(
      item.title,
      item.message,
      item.link,
      item.audience,
      item.category,
      item.priority,
      admin.id
    ).run();

    const id = result.meta?.last_row_id;

    const notification = id
      ? await env.DB.prepare(`
          SELECT *
          FROM admin_push_messages
          WHERE id = ?
          LIMIT 1
        `).bind(id).first()
      : null;

    return json({
      success: true,
      message: "Notification draft saved.",
      notification
    }, 201, headers);

  } catch (error) {
    console.error("Draft creation failed:", error);

    return json({
      success: false,
      message: "Could not save notification draft."
    }, 500, headers);
  }
}

// =====================================================
// ADMIN: UPDATE DRAFT
// =====================================================

async function updateDraft(request, env, headers, id) {
  const body = await readBody(request);
  const validation = validateNotification(body);

  if (validation.error) {
    return json({
      success: false,
      message: validation.error
    }, 400, headers);
  }

  const item = validation.value;

  try {
    const result = await env.DB.prepare(`
      UPDATE admin_push_messages
      SET
        title = ?,
        message = ?,
        link = ?,
        audience = ?,
        category = ?,
        priority = ?,
        updated_at = datetime('now')
      WHERE id = ?
        AND status = 'draft'
    `).bind(
      item.title,
      item.message,
      item.link,
      item.audience,
      item.category,
      item.priority,
      id
    ).run();

    if (!result.meta?.changes) {
      return json({
        success: false,
        message: "Draft not found or already sent."
      }, 404, headers);
    }

    const notification = await env.DB.prepare(`
      SELECT *
      FROM admin_push_messages
      WHERE id = ?
      LIMIT 1
    `).bind(id).first();

    return json({
      success: true,
      message: "Notification draft updated.",
      notification
    }, 200, headers);

  } catch (error) {
    console.error("Draft update failed:", error);

    return json({
      success: false,
      message: "Could not update notification draft."
    }, 500, headers);
  }
}

// =====================================================
// ADMIN: DELETE DRAFT
// =====================================================

async function deleteDraft(env, headers, id) {
  try {
    const result = await env.DB.prepare(`
      DELETE FROM admin_push_messages
      WHERE id = ?
        AND status = 'draft'
    `).bind(id).run();

    if (!result.meta?.changes) {
      return json({
        success: false,
        message: "Draft not found or already sent."
      }, 404, headers);
    }

    return json({
      success: true,
      message: "Notification draft deleted."
    }, 200, headers);

  } catch (error) {
    console.error("Draft deletion failed:", error);

    return json({
      success: false,
      message: "Could not delete draft."
    }, 500, headers);
  }
}

// =====================================================
// ADMIN: SEND
// =====================================================

async function sendMessage(env, headers, id) {
  const saved = await env.DB.prepare(`
    SELECT id, status
    FROM admin_push_messages
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  if (!saved) {
    return json({
      success: false,
      message: "Notification not found."
    }, 404, headers);
  }

  if (saved.status !== "draft") {
    return json({
      success: false,
      message: "Only draft notifications can be sent."
    }, 409, headers);
  }

  return json({
    success: false,
    code: "PUSH_DELIVERY_NOT_CONFIGURED",
    message:
      "Push delivery is not configured. FCM and Web Push providers must be connected before sending.",
    notification_id: id
  }, 503, headers);
}

// =====================================================
// MAIN PUSH ROUTER
// =====================================================

export async function handlePushRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (
    path !== "/api/push" &&
    !path.startsWith("/api/push/")
  ) {
    return null;
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database unavailable."
    }, 503, headers);
  }

  const auth = await authenticateUser(
    request,
    env,
    authenticate
  );

  if (auth.error) {
    return json({
      success: false,
      message: auth.error
    }, auth.status, headers);
  }

  const user = auth.user;

  // Member device routes

  if (
    path === "/api/push/device-token" &&
    method === "POST"
  ) {
    return registerDevice(
      request,
      env,
      headers,
      user
    );
  }

  if (
    path === "/api/push/device-token" &&
    method === "DELETE"
  ) {
    return removeDevice(
      request,
      env,
      headers,
      user
    );
  }

  // Member Web Push routes

  if (
    path === "/api/push/subscription" &&
    method === "POST"
  ) {
    return registerSubscription(
      request,
      env,
      headers,
      user
    );
  }

  if (
    path === "/api/push/subscription" &&
    method === "DELETE"
  ) {
    return removeSubscription(
      request,
      env,
      headers,
      user
    );
  }

  // Admin-only routes

  if (!isAdmin(user)) {
    return json({
      success: false,
      message: "Administrator permission required."
    }, 403, headers);
  }

  if (
    path === "/api/push/messages" &&
    method === "GET"
  ) {
    return listMessages(env, headers);
  }

  if (
    path === "/api/push/messages" &&
    method === "POST"
  ) {
    return createDraft(
      request,
      env,
      headers,
      user
    );
  }

  if (
    path === "/api/push/broadcast" &&
    method === "POST"
  ) {
    return json({
      success: false,
      code: "PUSH_DELIVERY_NOT_CONFIGURED",
      message:
        "Broadcast is unavailable until FCM and Web Push delivery are configured."
    }, 503, headers);
  }

  const match = path.match(
    /^\/api\/push\/messages\/([1-9]\d*)(?:\/(send))?$/
  );

  if (match) {
    const id = Number(match[1]);
    const action = match[2] || null;

    if (!Number.isSafeInteger(id)) {
      return json({
        success: false,
        message: "Invalid notification ID."
      }, 400, headers);
    }

    if (action === "send" && method === "POST") {
      return sendMessage(env, headers, id);
    }

    if (!action && method === "PATCH") {
      return updateDraft(
        request,
        env,
        headers,
        id
      );
    }

    if (!action && method === "DELETE") {
      return deleteDraft(
        env,
        headers,
        id
      );
    }
  }

  return json({
    success: false,
    message: "Push API endpoint not found."
  }, 404, headers);
}
