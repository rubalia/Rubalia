
"use strict";

/**
 * RUBALIA NETWORK
 * Push Notification API
 * Cloudflare Workers + D1 + Firebase FCM HTTP v1
 *
 * Required Worker secret:
 * FCM_SERVICE_ACCOUNT
 *
 * Secret value: Complete Firebase service-account JSON.
 *
 * Android:
 * POST   /api/push/device-token
 * DELETE /api/push/device-token
 *
 * Web subscription storage:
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
 */

let cachedAccessToken = "";
let cachedAccessTokenExpiry = 0;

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
    body?.category || "General",
    50
  );

  const priority = clean(
    body?.priority || "Medium",
    20
  );

  if (title.length < 2) {
    return {
      error: "Title must contain at least 2 characters."
    };
  }

  if (message.length < 2) {
    return {
      error: "Message must contain at least 2 characters."
    };
  }

  if (!["all", "partners", "customers"].includes(audience)) {
    return {
      error: "Invalid audience."
    };
  }

  if (!["Critical", "High", "Medium", "Low"].includes(priority)) {
    return {
      error: "Invalid priority."
    };
  }

  if (link) {
    try {
      const parsed = new URL(link);

      if (
        parsed.protocol !== "https:" ||
        parsed.origin !== "https://rubalia.github.io" ||
        !parsed.pathname.startsWith("/Rubalia/")
      ) {
        return {
          error: "Notification link must be a valid RUBALIA HTTPS URL."
        };
      }
    } catch {
      return {
        error: "Invalid notification link."
      };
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
// BASE64URL HELPERS
// =====================================================

function base64UrlEncodeBytes(input) {
  let binary = "";

  for (const byte of input) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlEncodeText(value) {
  return base64UrlEncodeBytes(
    new TextEncoder().encode(value)
  );
}

function base64UrlDecodeBytes(value) {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded = normalized.padEnd(
    Math.ceil(normalized.length / 4) * 4,
    "="
  );

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function pemToBytes(pem) {
  const normalized = String(pem || "")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");

  if (!normalized) {
    throw new Error("Firebase private key is missing.");
  }

  return base64UrlDecodeBytes(
    normalized
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
  );
}

// =====================================================
// FIREBASE SERVICE ACCOUNT
// =====================================================

function getFirebaseServiceAccount(env) {
  const raw = env.FCM_SERVICE_ACCOUNT;

  if (!raw || typeof raw !== "string") {
    throw new Error(
      "FCM_SERVICE_ACCOUNT Worker secret is not configured."
    );
  }

  let account;

  try {
    account = JSON.parse(raw);
  } catch {
    throw new Error(
      "FCM_SERVICE_ACCOUNT must contain valid service-account JSON."
    );
  }

  if (
    !account.project_id ||
    !account.client_email ||
    !account.private_key
  ) {
    throw new Error(
      "Firebase service account is missing project_id, client_email or private_key."
    );
  }

  return account;
}

// =====================================================
// FIREBASE OAUTH ACCESS TOKEN
// =====================================================

async function createFirebaseAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);

  if (
    cachedAccessToken &&
    cachedAccessTokenExpiry > now + 60
  ) {
    return cachedAccessToken;
  }

  const account = getFirebaseServiceAccount(env);

  const header = {
    alg: "RS256",
    typ: "JWT"
  };

  const claims = {
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  };

  const unsigned =
    base64UrlEncodeText(JSON.stringify(header)) +
    "." +
    base64UrlEncodeText(JSON.stringify(claims));

  const privateKeyBytes = pemToBytes(
    account.private_key
  );

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    privateKeyBytes,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(unsigned)
  );

  const assertion =
    unsigned +
    "." +
    base64UrlEncodeBytes(
      new Uint8Array(signature)
    );

  const response = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type:
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion
      })
    }
  );

  const result = await response.json().catch(() => ({}));

  if (
    !response.ok ||
    !result.access_token
  ) {
    console.error(
      "Firebase OAuth error:",
      result.error || result.error_description || response.status
    );

    throw new Error(
      "Could not authenticate with Firebase."
    );
  }

  cachedAccessToken = result.access_token;

  cachedAccessTokenExpiry =
    now + Number(result.expires_in || 3600);

  return cachedAccessToken;
}

// =====================================================
// SEND ONE FCM MESSAGE
// =====================================================

async function sendFCMMessage(
  env,
  deviceToken,
  notification
) {
  const account = getFirebaseServiceAccount(env);
  const accessToken = await createFirebaseAccessToken(env);

  const endpoint =
    "https://fcm.googleapis.com/v1/projects/" +
    encodeURIComponent(account.project_id) +
    "/messages:send";

  const data = {
    title: String(notification.title || "RUBALIA NETWORK"),
    body: String(notification.message || ""),
    url: String(notification.link || ""),
    link: String(notification.link || ""),
    notification_id: String(notification.id || ""),
    category: String(notification.category || "General"),
    priority: String(notification.priority || "Medium")
  };

  const response = await fetch(endpoint, {
    method: "POST",

    headers: {
      "Authorization": "Bearer " + accessToken,
      "Content-Type": "application/json"
    },

    body: JSON.stringify({
      message: {
        token: deviceToken,

        notification: {
          title: data.title,
          body: data.body
        },

        data,

        android: {
          priority: "HIGH",
          notification: {
            channel_id: "rubalia_general",
            sound: "default",
            default_vibrate_timings: true
          }
        }
      }
    })
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorCode =
      result?.error?.details?.find(
        item =>
          item["@type"] ===
          "type.googleapis.com/google.firebase.fcm.v1.FcmError"
      )?.errorCode ||
      result?.error?.status ||
      "FCM_SEND_FAILED";

    return {
      success: false,
      invalidToken: [
        "UNREGISTERED",
        "INVALID_ARGUMENT"
      ].includes(errorCode),
      errorCode
    };
  }

  return {
    success: true,
    messageId: result.name || null
  };
}

// =====================================================
// SEND TO DEVICES WITH LIMITED CONCURRENCY
// =====================================================

async function sendToDevices(env, devices, notification) {
  let successCount = 0;
  let failureCount = 0;

  const invalidTokens = [];
  const concurrency = 10;

  for (
    let start = 0;
    start < devices.length;
    start += concurrency
  ) {
    const batch = devices.slice(
      start,
      start + concurrency
    );

    const results = await Promise.all(
      batch.map(async device => {
        try {
          return {
            device,
            result: await sendFCMMessage(
              env,
              device.device_token,
              notification
            )
          };
        } catch (error) {
          console.error(
            "FCM delivery error:",
            error.message
          );

          return {
            device,
            result: {
              success: false,
              invalidToken: false,
              errorCode: "DELIVERY_ERROR"
            }
          };
        }
      })
    );

    for (const item of results) {
      if (item.result.success) {
        successCount++;
      } else {
        failureCount++;

        if (item.result.invalidToken) {
          invalidTokens.push(item.device.device_token);
        }
      }
    }
  }

  // Remove invalid or unregistered FCM tokens.
  for (const token of invalidTokens) {
    try {
      await env.DB.prepare(`
        DELETE FROM push_devices
        WHERE device_token = ?
      `).bind(token).run();
    } catch (error) {
      console.error(
        "Invalid token cleanup failed:",
        error.message
      );
    }
  }

  return {
    successCount,
    failureCount,
    invalidTokenCount: invalidTokens.length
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
      message: "Android device registered successfully."
    }, 200, headers);

  } catch (error) {
    console.error(
      "Device registration failed:",
      error
    );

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
    console.error(
      "Device removal failed:",
      error
    );

    return json({
      success: false,
      message: "Could not remove device."
    }, 500, headers);
  }
}

// =====================================================
// WEB PUSH SUBSCRIPTION STORAGE
// =====================================================

async function registerSubscription(
  request,
  env,
  headers,
  user
) {
  const body = await readBody(request);
  const subscription = body?.subscription || body;

  const endpoint = clean(
    subscription?.endpoint,
    4000
  );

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

  try {
    await env.DB.prepare(`
      INSERT INTO push_subscriptions (
        user_id,
        endpoint,
        p256dh,
        auth,
        expiration_time,
        is_active
      )
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(endpoint)
      DO UPDATE SET
        user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        expiration_time = excluded.expiration_time,
        is_active = 1,
        updated_at = datetime('now')
    `).bind(
      user.id,
      endpoint,
      p256dh,
      auth,
      expirationTime
    ).run();

    return json({
      success: true,
      message: "Web Push subscription saved."
    }, 200, headers);

  } catch (error) {
    console.error(
      "Subscription registration failed:",
      error
    );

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
    console.error(
      "Subscription removal failed:",
      error
    );

    return json({
      success: false,
      message: "Could not remove subscription."
    }, 500, headers);
  }
}

// =====================================================
// AUDIENCE RECIPIENTS
// =====================================================

async function getAudienceUsers(env, audience) {
  let roleCondition = "";

  if (audience === "partners") {
    roleCondition = "AND u.role = 'partner'";
  } else if (audience === "customers") {
    roleCondition = "AND u.role = 'customer'";
  }

  const result = await env.DB.prepare(`
    SELECT DISTINCT
      u.id AS user_id,
      pd.device_token
    FROM users u
    INNER JOIN push_devices pd
      ON pd.user_id = u.id
    WHERE u.status = 'active'
      AND pd.is_active = 1
      ${roleCondition}
    ORDER BY u.id
  `).all();

  return result.results || [];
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
    console.error(
      "Notification list failed:",
      error
    );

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
    console.error(
      "Draft creation failed:",
      error
    );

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
    console.error(
      "Draft update failed:",
      error
    );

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
    console.error(
      "Draft deletion failed:",
      error
    );

    return json({
      success: false,
      message: "Could not delete notification draft."
    }, 500, headers);
  }
}

// =====================================================
// ADMIN: DELIVER SAVED MESSAGE
// =====================================================

async function sendMessage(env, headers, id) {
  let saved;

  try {
    saved = await env.DB.prepare(`
      SELECT *
      FROM admin_push_messages
      WHERE id = ?
      LIMIT 1
    `).bind(id).first();

  } catch (error) {
    console.error(
      "Push message lookup failed:",
      error
    );

    return json({
      success: false,
      message: "Could not load notification."
    }, 500, headers);
  }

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

  try {
    // Verify Firebase credentials before changing status.
    getFirebaseServiceAccount(env);

    const account = getFirebaseServiceAccount(env);

    if (!account.project_id) {
      throw new Error("Firebase project ID is missing.");
    }

  } catch (error) {
    return json({
      success: false,
      code: "FCM_CONFIGURATION_ERROR",
      message: error.message
    }, 503, headers);
  }

  const claim = await env.DB.prepare(`
    UPDATE admin_push_messages
    SET
      status = 'sending',
      updated_at = datetime('now')
    WHERE id = ?
      AND status = 'draft'
  `).bind(id).run();

  if (!claim.meta?.changes) {
    return json({
      success: false,
      message: "Notification is already being processed."
    }, 409, headers);
  }

  try {
    const devices = await getAudienceUsers(
      env,
      saved.audience
    );

    const uniqueDevices = Array.from(
      new Map(
        devices.map(item => [
          item.device_token,
          item
        ])
      ).values()
    );

    const recipientCount = new Set(
      uniqueDevices.map(item => item.user_id)
    ).size;

    const delivery = await sendToDevices(
      env,
      uniqueDevices,
      {
        id: saved.id,
        title: saved.title,
        message: saved.message,
        link: saved.link,
        category: saved.category,
        priority: saved.priority
      }
    );

    const finalStatus =
      delivery.successCount > 0
        ? "sent"
        : "failed";

    await env.DB.prepare(`
      UPDATE admin_push_messages
      SET
        status = ?,
        recipient_count = ?,
        device_count = ?,
        success_count = ?,
        failure_count = ?,
        sent_at = datetime('now'),
        updated_at = datetime('now')
      WHERE id = ?
    `).bind(
      finalStatus,
      recipientCount,
      uniqueDevices.length,
      delivery.successCount,
      delivery.failureCount,
      id
    ).run();

    return json({
      success: delivery.successCount > 0,
      message:
        delivery.successCount > 0
          ? "Push notification delivery completed."
          : "No Android devices received the notification.",
      result: {
        notification_id: id,
        recipient_count: recipientCount,
        device_count: uniqueDevices.length,
        success_count: delivery.successCount,
        failure_count: delivery.failureCount,
        invalid_token_count: delivery.invalidTokenCount
      }
    }, delivery.successCount > 0 ? 200 : 502, headers);

  } catch (error) {
    console.error(
      "Push delivery failed:",
      error
    );

    try {
      await env.DB.prepare(`
        UPDATE admin_push_messages
        SET
          status = 'failed',
          updated_at = datetime('now')
        WHERE id = ?
      `).bind(id).run();
    } catch (updateError) {
      console.error(
        "Push failure status update failed:",
        updateError
      );
    }

    return json({
      success: false,
      message: "Push delivery failed.",
      error: error.message
    }, 502, headers);
  }
}

// =====================================================
// ADMIN: DIRECT BROADCAST
// =====================================================

async function broadcast(request, env, headers, admin) {
  const body = await readBody(request);
  const validation = validateNotification(body);

  if (validation.error) {
    return json({
      success: false,
      message: validation.error
    }, 400, headers);
  }

  const item = validation.value;

  // Check credentials before saving a send request.
  try {
    getFirebaseServiceAccount(env);
  } catch (error) {
    return json({
      success: false,
      code: "FCM_CONFIGURATION_ERROR",
      message: error.message
    }, 503, headers);
  }

  let id;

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

    id = result.meta?.last_row_id;

    if (!id) {
      throw new Error("Could not create broadcast record.");
    }

  } catch (error) {
    console.error(
      "Broadcast record creation failed:",
      error
    );

    return json({
      success: false,
      message: "Could not save broadcast record."
    }, 500, headers);
  }

  return sendMessage(env, headers, id);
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

  // Android device registration.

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

  // Web subscription storage.
  // Actual Web Push delivery is not implemented here.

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

  // Admin-only routes.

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
    method === "POST''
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
    return broadcast(
      request,
      env,
      headers,
      user
    );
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

    if (
      action === "send" &&
      method === "POST"
    ) {
      return sendMessage(env, headers, id);
    }

    if (
      !action &&
      method === "PATCH"
    ) {
      return updateDraft(
        request,
        env,
        headers,
        id
      );
    }

    if (
      !action &&
      method === "DELETE"
    ) {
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
