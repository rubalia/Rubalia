
"use strict";

/**
 * RUBALIA NETWORK
 * CLOUDFLARE WORKERS BACKEND
 *
 * Initial Authentication + Super Admin Bootstrap
 */

const FRONTEND_ORIGIN = "https://rubalia.github.io";
const JWT_ISSUER = "rubalia-network";

const TOKEN_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const SESSION_INACTIVITY_SECONDS = 24 * 60 * 60;
const PASSWORD_ITERATIONS = 600000;

// =====================================================
// JSON RESPONSE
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
// CORS
// =====================================================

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
      "Authorization, Content-Type, X-Admin-Setup-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

// =====================================================
// GENERAL HELPERS
// =====================================================

function makeMemberId(id) {
  return `RUB${String(id).padStart(6, "0")}`;
}

function base64UrlEncode(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded = normalized.padEnd(
    Math.ceil(normalized.length / 4) * 4,
    "="
  );

  const binary = atob(padded);

  return Uint8Array.from(
    binary,
    char => char.charCodeAt(0)
  );
}

function stringToBytes(value) {
  return new TextEncoder().encode(value);
}

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(value) {
  if (!/^[a-f0-9]+$/i.test(value) || value.length % 2) {
    throw new Error("Invalid hexadecimal value.");
  }

  const result = new Uint8Array(value.length / 2);

  for (let i = 0; i < value.length; i += 2) {
    result[i / 2] = parseInt(value.slice(i, i + 2), 16);
  }

  return result;
}

function isValidEmail(email) {
  return (
    typeof email === "string" &&
    email.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );
}

function getBearerToken(request) {
  const authorization = request.headers.get("Authorization") || "";

  const match = authorization.match(/^Bearer\s+(.+)$/i);

  return match ? match[1].trim() : null;
}

// =====================================================
// PASSWORD HASHING
// PBKDF2 SHA-256
// =====================================================

async function hashPassword(password) {
  const salt = crypto.getRandomValues(
    new Uint8Array(16)
  );

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    stringToBytes(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PASSWORD_ITERATIONS,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );

  const hash = new Uint8Array(derivedBits);

  return [
    "pbkdf2_sha256",
    PASSWORD_ITERATIONS,
    base64UrlEncode(salt),
    base64UrlEncode(hash)
  ].join("$");
}

async function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash).split("$");

    if (
      parts.length !== 4 ||
      parts[0] !== "pbkdf2_sha256"
    ) {
      return false;
    }

    const iterations = Number(parts[1]);

    if (
      !Number.isInteger(iterations) ||
      iterations < 100000 ||
      iterations > 1000000
    ) {
      return false;
    }

    const salt = base64UrlDecode(parts[2]);
    const expectedHash = base64UrlDecode(parts[3]);

    if (salt.length !== 16 || expectedHash.length !== 32) {
      return false;
    }

    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      stringToBytes(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );

    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt,
        iterations,
        hash: "SHA-256"
      },
      keyMaterial,
      256
    );

    const actualHash = new Uint8Array(derivedBits);

    let difference = 0;

    for (let i = 0; i < expectedHash.length; i++) {
      difference |= actualHash[i] ^ expectedHash[i];
    }

    return difference === 0;

  } catch {
    return false;
  }
}

// =====================================================
// JWT
// =====================================================

async function importJwtKey(secret) {
  if (
    typeof secret !== "string" ||
    secret.length < 32
  ) {
    throw new Error("JWT_SECRET is missing or too short.");
  }

  return crypto.subtle.importKey(
    "raw",
    stringToBytes(secret),
    {
      name: "HMAC",
      hash: "SHA-256"
    },
    false,
    ["sign", "verify"]
  );
}

async function createToken(user, env, sessionId) {
  const now = Math.floor(Date.now() / 1000);

  const header = {
    alg: "HS256",
    typ: "JWT"
  };

  const payload = {
    iss: JWT_ISSUER,
    id: user.id,
    email: user.email,
    role: user.role,
    sid: sessionId,
    jti: sessionId,
    iat: now,
    exp: now + TOKEN_LIFETIME_SECONDS
  };

  const encodedHeader = base64UrlEncode(
    stringToBytes(JSON.stringify(header))
  );

  const encodedPayload = base64UrlEncode(
    stringToBytes(JSON.stringify(payload))
  );

  const unsignedToken =
    `${encodedHeader}.${encodedPayload}`;

  const key = await importJwtKey(env.JWT_SECRET);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    stringToBytes(unsignedToken)
  );

  return `${unsignedToken}.${base64UrlEncode(
    new Uint8Array(signature)
  )}`;
}

async function verifyToken(token, env) {
  try {
    if (
      typeof token !== "string" ||
      token.length > 8192
    ) {
      return null;
    }

    const parts = token.split(".");

    if (parts.length !== 3) {
      return null;
    }

    const header = JSON.parse(
      new TextDecoder().decode(
        base64UrlDecode(parts[0])
      )
    );

    if (
      header.alg !== "HS256" ||
      header.typ !== "JWT"
    ) {
      return null;
    }

    const unsignedToken = `${parts[0]}.${parts[1]}`;

    const key = await importJwtKey(env.JWT_SECRET);

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(parts[2]),
      stringToBytes(unsignedToken)
    );

    if (!valid) {
      return null;
    }

    const payload = JSON.parse(
      new TextDecoder().decode(
        base64UrlDecode(parts[1])
      )
    );

    const now = Math.floor(Date.now() / 1000);

    if (
      payload.iss !== JWT_ISSUER ||
      !payload.id ||
      !payload.email ||
      !payload.sid ||
      !payload.exp ||
      payload.exp <= now
    ) {
      return null;
    }

    return payload;

  } catch {
    return null;
  }
}

// =====================================================
// USER SESSION
// =====================================================

async function createUserSession(
  user,
  request,
  env
) {
  const sessionId = crypto.randomUUID();

  const token = await createToken(
    user,
    env,
    sessionId
  );

  const now = Date.now();

  const lastActivity = new Date(now).toISOString();

  const expiresAt = new Date(
    now + TOKEN_LIFETIME_SECONDS * 1000
  ).toISOString();

  const deviceInfo = String(
    request.headers.get("User-Agent") || ""
  ).slice(0, 500);

  await env.DB.prepare(`
    INSERT INTO user_sessions (
      user_id,
      session_id,
      last_activity_at,
      expires_at,
      device_info
    )
    VALUES (?, ?, ?, ?, ?)
  `).bind(
    user.id,
    sessionId,
    lastActivity,
    expiresAt,
    deviceInfo
  ).run();

  return token;
}

// =====================================================
// AUTHENTICATE REQUEST
// =====================================================

async function authenticateRequest(request, env) {
  const token = getBearerToken(request);

  if (!token) {
    return {
      error: "Authentication required.",
      status: 401
    };
  }

  const payload = await verifyToken(token, env);

  if (!payload) {
    return {
      error: "Invalid or expired token.",
      status: 401
    };
  }

  const session = await env.DB.prepare(`
    SELECT
      s.id AS session_row_id,
      s.session_id,
      s.user_id,
      s.last_activity_at,
      s.expires_at,
      s.revoked_at,
      u.full_name,
      u.email,
      u.role,
      u.status
    FROM user_sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.session_id = ?
      AND s.user_id = ?
    LIMIT 1
  `).bind(
    payload.sid,
    payload.id
  ).first();

  if (
    !session ||
    session.revoked_at ||
    session.status !== "active" ||
    session.email.toLowerCase() !==
      String(payload.email).toLowerCase() ||
    session.role !== payload.role
  ) {
    return {
      error: "Session is no longer valid.",
      status: 401
    };
  }

  const now = Date.now();

  const lastActivity = Date.parse(
    session.last_activity_at
  );

  const expiry = Date.parse(
    session.expires_at
  );

  if (
    !Number.isFinite(lastActivity) ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    now - lastActivity >
      SESSION_INACTIVITY_SECONDS * 1000
  ) {
    await env.DB.prepare(`
      UPDATE user_sessions
      SET revoked_at = ?
      WHERE session_id = ?
        AND revoked_at IS NULL
    `).bind(
      new Date(now).toISOString(),
      payload.sid
    ).run();

    return {
      error: "Session expired. Please login again.",
      status: 401
    };
  }

  await env.DB.prepare(`
    UPDATE user_sessions
    SET last_activity_at = ?
    WHERE session_id = ?
      AND revoked_at IS NULL
  `).bind(
    new Date(now).toISOString(),
    payload.sid
  ).run();

  return {
    user: {
      id: session.user_id,
      memberId: makeMemberId(session.user_id),
      full_name: session.full_name,
      email: session.email,
      role: session.role,
      status: session.status
    },
    sessionId: payload.sid
  };
}

// =====================================================
// SUPER ADMIN SETUP
// POST /api/admin/setup
// =====================================================

async function setupSuperAdmin(request, env, headers) {
  if (!env.ADMIN_SETUP_KEY) {
    return json({
      success: false,
      message: "Admin setup is not configured."
    }, 503, headers);
  }

  const suppliedKey =
    request.headers.get("X-Admin-Setup-Key") || "";

  if (
    suppliedKey.length !== env.ADMIN_SETUP_KEY.length ||
    suppliedKey !== env.ADMIN_SETUP_KEY
  ) {
    return json({
      success: false,
      message: "Unauthorized setup request."
    }, 401, headers);
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return json({
      success: false,
      message: "Invalid JSON request."
    }, 400, headers);
  }

  const fullName = String(
    body.fullName || ""
  ).trim();

  const email = String(
    body.email || ""
  ).trim().toLowerCase();

  const password = body.password;

  if (
    fullName.length < 2 ||
    fullName.length > 120
  ) {
    return json({
      success: false,
      message: "Name must be between 2 and 120 characters."
    }, 400, headers);
  }

  if (!isValidEmail(email)) {
    return json({
      success: false,
      message: "Please provide a valid email address."
    }, 400, headers);
  }

  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 128
  ) {
    return json({
      success: false,
      message: "Password must be between 12 and 128 characters."
    }, 400, headers);
  }

  try {
    const existingAdmin = await env.DB.prepare(`
      SELECT id
      FROM users
      WHERE role = 'admin'
      LIMIT 1
    `).first();

    if (existingAdmin) {
      return json({
        success: false,
        message: "Super Admin has already been created."
      }, 409, headers);
    }

    const passwordHash = await hashPassword(password);

    const result = await env.DB.prepare(`
      INSERT INTO users (
        full_name,
        email,
        password_hash,
        role,
        status
      )
      VALUES (?, ?, ?, 'admin', 'active')
    `).bind(
      fullName,
      email,
      passwordHash
    ).run();

    if (!result.success) {
      throw new Error("Super Admin creation failed.");
    }

    const user = await env.DB.prepare(`
      SELECT
        id,
        full_name,
        email,
        role,
        status,
        created_at
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(email).first();

    if (!user) {
      throw new Error("Created admin account could not be loaded.");
    }

    const token = await createUserSession(
      user,
      request,
      env
    );

    return json({
      success: true,
      message: "Super Admin created successfully.",
      token,
      user: {
        id: user.id,
        memberId: makeMemberId(user.id),
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        status: user.status,
        created_at: user.created_at
      }
    }, 201, headers);

  } catch (error) {
    console.error(
      "Super Admin setup failed:",
      error.message
    );

    if (
      String(error.message).includes("UNIQUE constraint failed")
    ) {
      return json({
        success: false,
        message: "An admin account or this email already exists."
      }, 409, headers);
    }

    return json({
      success: false,
      message: "Super Admin setup failed."
    }, 500, headers);
  }
}

// =====================================================
// LOGIN
// POST /api/auth/login
// =====================================================

async function login(request, env, headers) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({
      success: false,
      message: "Invalid JSON request."
    }, 400, headers);
  }

  const email = String(
    body.email || ""
  ).trim().toLowerCase();

  const password = body.password;

  if (
    !isValidEmail(email) ||
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > 128
  ) {
    return json({
      success: false,
      message: "Email and password are required."
    }, 400, headers);
  }

  try {
    const userRecord = await env.DB.prepare(`
      SELECT
        id,
        full_name,
        email,
        password_hash,
        role,
        status,
        created_at
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(email).first();

    if (!userRecord) {
      return json({
        success: false,
        message: "Invalid email or password."
      }, 401, headers);
    }

    const passwordMatches = await verifyPassword(
      password,
      userRecord.password_hash
    );

    if (!passwordMatches) {
      return json({
        success: false,
        message: "Invalid email or password."
      }, 401, headers);
    }

    if (userRecord.status !== "active") {
      return json({
        success: false,
        message: "This account is not active."
      }, 403, headers);
    }

    const user = {
      id: userRecord.id,
      full_name: userRecord.full_name,
      email: userRecord.email,
      role: userRecord.role,
      status: userRecord.status,
      created_at: userRecord.created_at
    };

    const token = await createUserSession(
      user,
      request,
      env
    );

    return json({
      success: true,
      message: "Login successful.",
      token,
      user: {
        ...user,
        memberId: makeMemberId(user.id)
      }
    }, 200, headers);

  } catch (error) {
    console.error(
      "Login failed:",
      error.message
    );

    return json({
      success: false,
      message: "Login failed."
    }, 500, headers);
  }
}

// =====================================================
// CURRENT USER
// GET /api/auth/me
// =====================================================

async function getCurrentUser(request, env, headers) {
  try {
    const auth = await authenticateRequest(
      request,
      env
    );

    if (auth.error) {
      return json({
        success: false,
        message: auth.error
      }, auth.status, headers);
    }

    return json({
      success: true,
      user: auth.user
    }, 200, headers);

  } catch (error) {
    console.error(
      "Authentication check failed:",
      error.message
    );

    return json({
      success: false,
      message: "Authentication check failed."
    }, 500, headers);
  }
}

// =====================================================
// LOGOUT
// POST /api/auth/logout
// =====================================================

async function logout(request, env, headers) {
  try {
    const auth = await authenticateRequest(
      request,
      env
    );

    if (auth.error) {
      return json({
        success: false,
        message: auth.error
      }, auth.status, headers);
    }

    await env.DB.prepare(`
      UPDATE user_sessions
      SET revoked_at = ?
      WHERE session_id = ?
        AND revoked_at IS NULL
    `).bind(
      new Date().toISOString(),
      auth.sessionId
    ).run();

    return json({
      success: true,
      message: "Logged out successfully."
    }, 200, headers);

  } catch (error) {
    console.error(
      "Logout failed:",
      error.message
    );

    return json({
      success: false,
      message: "Logout failed."
    }, 500, headers);
  }
}

// =====================================================
// HEALTH CHECK
// GET /api/health
// =====================================================

async function healthCheck(env, headers) {
  try {
    if (!env.DB) {
      return json({
        success: false,
        service: "rubalia-network-api",
        database: "not_configured"
      }, 503, headers);
    }

    await env.DB.prepare(
      "SELECT 1 AS ok"
    ).first();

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

// =====================================================
// MAIN WORKER
// =====================================================

export default {
  async fetch(request, env) {
    const headers = getCorsHeaders(
      request,
      env
    );

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers
      });
    }

    if (
      path === "/api/health" &&
      method === "GET"
    ) {
      return healthCheck(env, headers);
    }

    if (
      path === "/api/admin/setup" &&
      method === "POST"
    ) {
      return setupSuperAdmin(
        request,
        env,
        headers
      );
    }

    if (
      path === "/api/auth/login" &&
      method === "POST"
    ) {
      return login(
        request,
        env,
        headers
      );
    }

    if (
      path === "/api/auth/me" &&
      method === "GET"
    ) {
      return getCurrentUser(
        request,
        env,
        headers
      );
    }

    if (
      path === "/api/auth/logout" &&
      method === "POST"
    ) {
      return logout(
        request,
        env,
        headers
      );
    }

    return json({
      success: false,
      message: "API endpoint not found."
    }, 404, headers);
  }
};
