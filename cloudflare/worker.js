
"use strict";

/**
 * RUBALIA NETWORK
 * Cloudflare Workers + D1 Authentication
 * Email/Password + Firebase Google Authentication
 */

const FRONTEND_ORIGIN = "https://rubalia.github.io";
const FIREBASE_PROJECT_ID = "rubalianetwork";
const FIREBASE_ISSUER =
  `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const FIREBASE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const JWT_ISSUER = "rubalia-network";
const TOKEN_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const SESSION_INACTIVITY_SECONDS = 24 * 60 * 60;
const PASSWORD_ITERATIONS = 100000;

let firebaseKeysCache = null;
let firebaseKeysExpiry = 0;

// =====================================================
// RESPONSE / CORS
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

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const configured = String(env.FRONTEND_URL || FRONTEND_ORIGIN);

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

  if (!origin || !allowed.has(origin)) return {};

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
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

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    Math.ceil(normalized.length / 4) * 4,
    "="
  );

  const binary = atob(padded);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function decodeBase64UrlJson(value) {
  return JSON.parse(
    new TextDecoder().decode(base64UrlToBytes(value))
  );
}

function stringToBytes(value) {
  return new TextEncoder().encode(value);
}

function isValidEmail(email) {
  return (
    typeof email === "string" &&
    email.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );
}

function getBearerToken(request) {
  const value = request.headers.get("Authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function randomSecret() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

// =====================================================
// PASSWORD HASHING
// =====================================================

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    stringToBytes(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: PASSWORD_ITERATIONS,
    hash: "SHA-256"
  }, keyMaterial, 256);

  return [
    "pbkdf2_sha256",
    PASSWORD_ITERATIONS,
    bytesToBase64Url(salt),
    bytesToBase64Url(new Uint8Array(bits))
  ].join("$");
}

async function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash).split("$");

    if (
      parts.length !== 4 ||
      parts[0] !== "pbkdf2_sha256" ||
      Number(parts[1]) !== PASSWORD_ITERATIONS
    ) return false;

    const salt = base64UrlToBytes(parts[2]);
    const expected = base64UrlToBytes(parts[3]);

    if (salt.length !== 16 || expected.length !== 32) return false;

    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      stringToBytes(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );

    const bits = await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt,
      iterations: PASSWORD_ITERATIONS,
      hash: "SHA-256"
    }, keyMaterial, 256);

    const actual = new Uint8Array(bits);
    let difference = 0;

    for (let i = 0; i < expected.length; i++) {
      difference |= actual[i] ^ expected[i];
    }

    return difference === 0;
  } catch {
    return false;
  }
}

// =====================================================
// RUBALIA SESSION JWT
// =====================================================

async function importJwtKey(secret) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("JWT_SECRET is missing or too short.");
  }

  return crypto.subtle.importKey(
    "raw",
    stringToBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function createToken(user, env, sessionId) {
  const now = Math.floor(Date.now() / 1000);

  const header = { alg: "HS256", typ: "JWT" };

  const payload = {
    iss: JWT_ISSUER,
    id: user.id,
    email: user.email,
    role: user.role,
    sid: sessionId,
    iat: now,
    exp: now + TOKEN_LIFETIME_SECONDS
  };

  const encodedHeader = bytesToBase64Url(
    stringToBytes(JSON.stringify(header))
  );

  const encodedPayload = bytesToBase64Url(
    stringToBytes(JSON.stringify(payload))
  );

  const unsigned = `${encodedHeader}.${encodedPayload}`;
  const key = await importJwtKey(env.JWT_SECRET);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    stringToBytes(unsigned)
  );

  return `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

async function verifyToken(token, env) {
  try {
    if (typeof token !== "string" || token.length > 8192) return null;

    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const header = decodeBase64UrlJson(parts[0]);

    if (header.alg !== "HS256" || header.typ !== "JWT") {
      return null;
    }

    const key = await importJwtKey(env.JWT_SECRET);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(parts[2]),
      stringToBytes(`${parts[0]}.${parts[1]}`)
    );

    if (!valid) return null;

    const payload = decodeBase64UrlJson(parts[1]);
    const now = Math.floor(Date.now() / 1000);

    if (
      payload.iss !== JWT_ISSUER ||
      !payload.id ||
      !payload.email ||
      !payload.sid ||
      !payload.exp ||
      payload.exp <= now
    ) return null;

    return payload;
  } catch {
    return null;
  }
}

// =====================================================
// FIREBASE GOOGLE ID TOKEN VERIFICATION
// =====================================================

async function getFirebaseKeys() {
  if (firebaseKeysCache && Date.now() < firebaseKeysExpiry) {
    return firebaseKeysCache;
  }

  const response = await fetch(FIREBASE_JWKS_URL, {
    headers: { "Accept": "application/json" }
  });

  if (!response.ok) {
    throw new Error("Could not retrieve Firebase signing keys.");
  }

  const data = await response.json();

  if (!Array.isArray(data.keys)) {
    throw new Error("Invalid Firebase signing keys.");
  }

  firebaseKeysCache = data.keys;
  firebaseKeysExpiry = Date.now() + 60 * 60 * 1000;

  return firebaseKeysCache;
}

async function verifyFirebaseIdToken(idToken) {
  if (
    typeof idToken !== "string" ||
    idToken.length < 100 ||
    idToken.length > 10000
  ) {
    throw new Error("Invalid Google authentication token.");
  }

  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid Google authentication token.");
  }

  const header = decodeBase64UrlJson(parts[0]);
  const payload = decodeBase64UrlJson(parts[1]);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported Google token signature.");
  }

  const keys = await getFirebaseKeys();
  const jwk = keys.find(key => key.kid === header.kid);

  if (!jwk) {
    firebaseKeysCache = null;
    firebaseKeysExpiry = 0;
    throw new Error("Google signing key not recognized.");
  }

  const publicKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["verify"]
  );

  const validSignature = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    base64UrlToBytes(parts[2]),
    stringToBytes(`${parts[0]}.${parts[1]}`)
  );

  if (!validSignature) {
    throw new Error("Google token signature is invalid.");
  }

  const now = Math.floor(Date.now() / 1000);

  if (
    payload.aud !== FIREBASE_PROJECT_ID ||
    payload.iss !== FIREBASE_ISSUER ||
    !payload.sub ||
    payload.sub.length > 128 ||
    !payload.exp ||
    payload.exp <= now ||
    !payload.iat ||
    payload.iat > now + 300 ||
    payload.email_verified !== true ||
    !isValidEmail(payload.email)
  ) {
    throw new Error("Google account verification failed.");
  }

  return {
    email: String(payload.email).trim().toLowerCase(),
    fullName: String(
      payload.name ||
      payload.email.split("@")[0]
    ).trim().slice(0, 120),
    avatarUrl:
      typeof payload.picture === "string" &&
      payload.picture.startsWith("https://")
        ? payload.picture.slice(0, 1000)
        : null,
    googleUid: payload.sub
  };
}

// =====================================================
// CREATE SESSION
// =====================================================

async function createUserSession(user, request, env) {
  const sessionId = crypto.randomUUID();
  const token = await createToken(user, env, sessionId);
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

function publicUser(user) {
  return {
    id: user.id,
    memberId: makeMemberId(user.id),
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    status: user.status,
    created_at: user.created_at
  };
}

// =====================================================
// AUTHENTICATE REQUEST
// =====================================================

async function authenticateRequest(request, env) {
  const token = getBearerToken(request);

  if (!token) {
    return { error: "Authentication required.", status: 401 };
  }

  const payload = await verifyToken(token, env);

  if (!payload) {
    return { error: "Invalid or expired token.", status: 401 };
  }

  const session = await env.DB.prepare(`
    SELECT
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
  `).bind(payload.sid, payload.id).first();

  if (
    !session ||
    session.revoked_at ||
    session.status !== "active" ||
    session.email.toLowerCase() !== String(payload.email).toLowerCase() ||
    session.role !== payload.role
  ) {
    return { error: "Session is no longer valid.", status: 401 };
  }

  const now = Date.now();
  const lastActivity = Date.parse(session.last_activity_at);
  const expiry = Date.parse(session.expires_at);

  if (
    !Number.isFinite(lastActivity) ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    now - lastActivity > SESSION_INACTIVITY_SECONDS * 1000
  ) {
    await env.DB.prepare(`
      UPDATE user_sessions
      SET revoked_at = ?
      WHERE session_id = ? AND revoked_at IS NULL
    `).bind(new Date(now).toISOString(), payload.sid).run();

    return {
      error: "Session expired. Please login again.",
      status: 401
    };
  }

  await env.DB.prepare(`
    UPDATE user_sessions
    SET last_activity_at = ?
    WHERE session_id = ? AND revoked_at IS NULL
  `).bind(new Date(now).toISOString(), payload.sid).run();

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
// EMAIL + PASSWORD LOGIN
// =====================================================

async function login(request, env, headers) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ success: false, message: "Invalid JSON request." }, 400, headers);
  }

  const email = String(body.email || "").trim().toLowerCase();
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
    const record = await env.DB.prepare(`
      SELECT id, full_name, email, password_hash, role, status, created_at
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(email).first();

    if (!record) {
      return json({
        success: false,
        message: "Invalid email or password."
      }, 401, headers);
    }

    if (!await verifyPassword(password, record.password_hash)) {
      return json({
        success: false,
        message: "Invalid email or password."
      }, 401, headers);
    }

    if (record.status !== "active") {
      return json({
        success: false,
        message: "This account is not active."
      }, 403, headers);
    }

    const token = await createUserSession(record, request, env);

    return json({
      success: true,
      message: "Login successful.",
      token,
      user: publicUser(record)
    }, 200, headers);

  } catch (error) {
    console.error("Login failed:", error);
    return json({ success: false, message: "Login failed." }, 500, headers);
  }
}

// =====================================================
// GOOGLE SIGN IN / SIGN UP
//
// POST /api/auth/google/signin
// POST /api/auth/google/signup
//
// Body:
// { "idToken": "Firebase ID token" }
// Signup may also include:
// { "idToken": "...", "referralCode": "RUB000001" }
// =====================================================

async function googleAuth(request, env, headers, intent) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({
      success: false,
      message: "Invalid JSON request."
    }, 400, headers);
  }

  if (!env.ADMIN_GOOGLE_EMAIL) {
    return json({
      success: false,
      message: "Google Admin authentication is not configured."
    }, 503, headers);
  }

  let identity;

  try {
    identity = await verifyFirebaseIdToken(body.idToken);
  } catch (error) {
    console.error("Google token verification failed:", error.message);

    return json({
      success: false,
      message: "Google authentication could not be verified."
    }, 401, headers);
  }

  const adminEmail = String(env.ADMIN_GOOGLE_EMAIL).trim().toLowerCase();

  if (!isValidEmail(adminEmail)) {
    return json({
      success: false,
      message: "Admin Google email configuration is invalid."
    }, 503, headers);
  }

  try {
    let user = await env.DB.prepare(`
      SELECT id, full_name, email, role, status, created_at
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(identity.email).first();

    if (intent === "signin" && !user) {
      return json({
        success: false,
        message: "Account not found. Please sign up first."
      }, 404, headers);
    }

    if (intent === "signup" && user) {
      return json({
        success: false,
        message: "Account already exists. Please sign in."
      }, 409, headers);
    }

    if (user && user.status !== "active") {
      return json({
        success: false,
        message: "This account is not active."
      }, 403, headers);
    }

    if (!user && intent === "signup") {
      let sponsorId = null;
      const referralCode = String(body.referralCode || "").trim().toUpperCase();

      if (referralCode) {
        const match = referralCode.match(/^RUB([0-9]{6})$/);

        if (!match) {
          return json({
            success: false,
            message: "Invalid referral code."
          }, 400, headers);
        }

        const sponsor = await env.DB.prepare(`
          SELECT id, status
          FROM users
          WHERE id = ?
          LIMIT 1
        `).bind(Number(match[1])).first();

        if (!sponsor || sponsor.status !== "active") {
          return json({
            success: false,
            message: "Referral account was not found or is inactive."
          }, 400, headers);
        }

        sponsorId = sponsor.id;
      } else {
        const admin = await env.DB.prepare(`
          SELECT id FROM users WHERE role = 'admin' LIMIT 1
        `).first();

        sponsorId = admin ? admin.id : null;
      }

      // Google-only accounts receive a random unknown password hash.
      // The random password is never returned to the client.
      const passwordHash = await hashPassword(randomSecret());

      const isConfiguredAdmin = identity.email === adminEmail;

      try {
        const insert = await env.DB.prepare(`
          INSERT INTO users (
            full_name,
            email,
            password_hash,
            role,
            status,
            sponsor_id,
            avatar_url
          )
          VALUES (
            ?, ?, ?,
            CASE
              WHEN ? = 1
                AND NOT EXISTS (
                  SELECT 1 FROM users WHERE role = 'admin'
                )
              THEN 'admin'
              ELSE 'customer'
            END,
            'active',
            ?,
            ?
          )
        `).bind(
          identity.fullName,
          identity.email,
          passwordHash,
          isConfiguredAdmin ? 1 : 0,
          sponsorId,
          identity.avatarUrl
        ).run();

        if (!insert.success || !insert.meta?.changes) {
          throw new Error("Google account insert failed.");
        }

      } catch (error) {
        console.error("Google account creation failed:", error);

        return json({
          success: false,
          message: "Account creation failed. Please try again."
        }, 409, headers);
      }

      user = await env.DB.prepare(`
        SELECT id, full_name, email, role, status, created_at
        FROM users
        WHERE email = ?
        LIMIT 1
      `).bind(identity.email).first();

      if (!user) {
        return json({
          success: false,
          message: "Account could not be loaded."
        }, 500, headers);
      }
    }

    // If the configured Admin email already exists as a customer,
    // promote it only when no Admin currently exists.
    if (user && identity.email === adminEmail && user.role !== "admin") {
      try {
        await env.DB.prepare(`
          UPDATE users
          SET role = 'admin',
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?
            AND role = 'customer'
            AND NOT EXISTS (
              SELECT 1 FROM users WHERE role = 'admin'
            )
        `).bind(user.id).run();

        user = await env.DB.prepare(`
          SELECT id, full_name, email, role, status, created_at
          FROM users
          WHERE id = ?
          LIMIT 1
        `).bind(user.id).first();

      } catch (error) {
        console.error("Admin promotion failed:", error);

        return json({
          success: false,
          message: "Super Admin account could not be activated."
        }, 409, headers);
      }
    }

    if (!user || user.status !== "active") {
      return json({
        success: false,
        message: "Account is not available."
      }, 403, headers);
    }

    const token = await createUserSession(user, request, env);

    return json({
      success: true,
      message: intent === "signup"
        ? "Google account created successfully."
        : "Google sign in successful.",
      token,
      user: publicUser(user)
    }, intent === "signup" ? 201 : 200, headers);

  } catch (error) {
    console.error("Google authentication failed:", error);

    return json({
      success: false,
      message: "Google authentication failed."
    }, 500, headers);
  }
}

// =====================================================
// CURRENT USER
// =====================================================

async function getCurrentUser(request, env, headers) {
  try {
    const auth = await authenticateRequest(request, env);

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
    console.error("Authentication check failed:", error);

    return json({
      success: false,
      message: "Authentication check failed."
    }, 500, headers);
  }
}

// =====================================================
// LOGOUT
// =====================================================

async function logout(request, env, headers) {
  try {
    const auth = await authenticateRequest(request, env);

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
    console.error("Logout failed:", error);

    return json({
      success: false,
      message: "Logout failed."
    }, 500, headers);
  }
}

// =====================================================
// HEALTH CHECK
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

    await env.DB.prepare("SELECT 1 AS ok").first();

    return json({
      success: true,
      service: "rubalia-network-api",
      database: "connected",
      runtime: "cloudflare-workers"
    }, 200, headers);

  } catch (error) {
    console.error("Health check failed:", error);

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
    const headers = getCorsHeaders(request, env);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (method === "GET" && path === "/api/health") {
      return healthCheck(env, headers);
    }

    if (method === "POST" && path === "/api/auth/login") {
      return login(request, env, headers);
    }

    if (method === "POST" && path === "/api/auth/google/signin") {
      return googleAuth(request, env, headers, "signin");
    }

    if (method === "POST" && path === "/api/auth/google/signup") {
      return googleAuth(request, env, headers, "signup");
    }

    if (method === "GET" && path === "/api/auth/me") {
      return getCurrentUser(request, env, headers);
    }

    if (method === "POST" && path === "/api/auth/logout") {
      return logout(request, env, headers);
    }

    // Old manual Super Admin setup is intentionally disabled.
    if (path === "/api/admin/setup") {
      return json({
        success: false,
        message: "Manual Admin setup is disabled. Use verified Google authentication."
      }, 410, headers);
    }

    return json({
      success: false,
      message: "API endpoint not found."
    }, 404, headers);
  }
};
