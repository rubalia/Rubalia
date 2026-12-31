
"use strict";

import { handleAdminRoutes } from "./modules/admin/index.js";
import { handleMemberWalletRoutes } from "./modules/withdrawals.js";
import { handleMemberProfileRoutes } from "./modules/profile.js";
import { handleTeamRoutes } from "./modules/team.js";
import { handleCommissionRoutes } from "./modules/commission.js";
import { handlePublicPackages } from "./modules/public-packages.js";
import { handlePushRoutes } from "./modules/push-notifications.js";
import { logActivity } from "./modules/activity-logger.js";
import { handleCloudinaryUpload } from "./modules/cloudinary-upload.js";
import { handlePublicAdminMessage } from "./modules/admin/announcements.js";

/**
 * RUBALIA NETWORK
 * Cloudflare Workers + D1
 * Google Identity Services + Email/Password
 * Member Wallet + Withdrawal
 * Member Profile + Referral
 * Team Management
 * Member Commission Summary
 * Public Packages API
 * Push Notification API
 * Activity Monitor
 * Cloudinary Image Upload
 * Public Admin Announcement
 */

const CONFIG = {
  JWT_ISSUER: "rubalia-network",
  FRONTEND_ORIGIN: "https://rubalia.github.io",
  PASSWORD_ITERATIONS: 100000,
  TOKEN_LIFETIME: 30 * 24 * 60 * 60,
  SESSION_IDLE: 24 * 60 * 60,
  RESET_LIFETIME: 30 * 60
};

const GOOGLE_JWKS =
  "https://www.googleapis.com/oauth2/v3/certs";

let googleKeys = null;
let googleKeysExpiry = 0;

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
// CORS
// =====================================================

function cors(request, env) {
  const origin = request.headers.get("Origin");

  const allowed = new Set([
    CONFIG.FRONTEND_ORIGIN,
    "https://rubalia.github.io",
    "http://localhost",
    "http://localhost:3000",
    "capacitor://localhost",
    "http://localhost:8100",
    "https://localhost"
  ]);

  String(env.FRONTEND_URL || "")
    .split(",")
    .map(v => v.trim())
    .filter(Boolean)
    .forEach(v => {
      try {
        allowed.add(new URL(v).origin);
      } catch {}
    });

  if (!origin || !allowed.has(origin)) return {};

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods":
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Idempotency-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

// =====================================================
// HELPERS
// =====================================================

function bytesToBase64Url(input) {
  let binary = "";

  for (const byte of input) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(value) {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded = normalized.padEnd(
    Math.ceil(normalized.length / 4) * 4,
    "="
  );

  return Uint8Array.from(
    atob(padded),
    c => c.charCodeAt(0)
  );
}

function decodeJson(value) {
  return JSON.parse(
    new TextDecoder().decode(base64UrlToBytes(value))
  );
}

function bytes(value) {
  return new TextEncoder().encode(value);
}

function randomSecret() {
  return bytesToBase64Url(
    crypto.getRandomValues(new Uint8Array(32))
  );
}

function memberId(id) {
  return `RUB${String(id).padStart(6, "0")}`;
}

function validEmail(email) {
  return (
    typeof email === "string" &&
    email.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );
}

function bearer(request) {
  const value = request.headers.get("Authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);

  return match ? match[1].trim() : null;
}

function publicUser(user) {
  return {
    id: user.id,
    memberId: memberId(user.id),
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    status: user.status,
    avatar_url: user.avatar_url || null,
    created_at: user.created_at
  };
}

async function readBody(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > 20000) return null;

    const body = await request.json();

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return null;
    }

    return body;
  } catch {
    return null;
  }
}

// =====================================================
// PASSWORD HASH
// =====================================================

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const material = await crypto.subtle.importKey(
    "raw",
    bytes(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const result = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: CONFIG.PASSWORD_ITERATIONS,
    hash: "SHA-256"
  }, material, 256);

  return [
    "pbkdf2_sha256",
    CONFIG.PASSWORD_ITERATIONS,
    bytesToBase64Url(salt),
    bytesToBase64Url(new Uint8Array(result))
  ].join("$");
}

async function verifyPassword(password, stored) {
  try {
    if (typeof stored !== "string") return false;

    const parts = stored.split("$");

    if (
      parts.length !== 4 ||
      parts[0] !== "pbkdf2_sha256" ||
      Number(parts[1]) !== CONFIG.PASSWORD_ITERATIONS
    ) return false;

    const salt = base64UrlToBytes(parts[2]);
    const expected = base64UrlToBytes(parts[3]);

    if (salt.length !== 16 || expected.length !== 32) {
      return false;
    }

    const material = await crypto.subtle.importKey(
      "raw",
      bytes(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );

    const result = await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt,
      iterations: CONFIG.PASSWORD_ITERATIONS,
      hash: "SHA-256"
    }, material, 256);

    const actual = new Uint8Array(result);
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
// INTERNAL SESSION JWT
// =====================================================

async function jwtKey(env) {
  if (
    typeof env.JWT_SECRET !== "string" ||
    env.JWT_SECRET.length < 32
  ) {
    throw new Error("JWT_SECRET configuration error.");
  }

  return crypto.subtle.importKey(
    "raw",
    bytes(env.JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function createToken(user, sessionId, env) {
  const now = Math.floor(Date.now() / 1000);

  const header = bytesToBase64Url(
    bytes(JSON.stringify({
      alg: "HS256",
      typ: "JWT"
    }))
  );

  const payload = bytesToBase64Url(
    bytes(JSON.stringify({
      iss: CONFIG.JWT_ISSUER,
      id: user.id,
      email: user.email,
      role: user.role,
      sid: sessionId,
      iat: now,
      exp: now + CONFIG.TOKEN_LIFETIME
    }))
  );

  const unsigned = `${header}.${payload}`;
  const key = await jwtKey(env);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    bytes(unsigned)
  );

  return `${unsigned}.${bytesToBase64Url(
    new Uint8Array(signature)
  )}`;
}

async function verifyToken(token, env) {
  try {
    if (typeof token !== "string" || token.length > 8192) {
      return null;
    }

    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const header = decodeJson(parts[0]);

    if (header.alg !== "HS256" || header.typ !== "JWT") {
      return null;
    }

    const key = await jwtKey(env);

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(parts[2]),
      bytes(`${parts[0]}.${parts[1]}`)
    );

    if (!valid) return null;

    const payload = decodeJson(parts[1]);
    const now = Math.floor(Date.now() / 1000);

    if (
      payload.iss !== CONFIG.JWT_ISSUER ||
      !Number.isInteger(payload.id) ||
      !payload.email ||
      !payload.sid ||
      !Number.isInteger(payload.exp) ||
      payload.exp <= now
    ) return null;

    return payload;
  } catch {
    return null;
  }
}

// =====================================================
// GOOGLE ID TOKEN VERIFICATION
// =====================================================

async function getGoogleKeys() {
  if (googleKeys && Date.now() < googleKeysExpiry) {
    return googleKeys;
  }

  const response = await fetch(GOOGLE_JWKS, {
    headers: { Accept: "application/json" }
  });

  if (!response.ok) {
    throw new Error("Google key service unavailable.");
  }

  const result = await response.json();

  if (!Array.isArray(result.keys)) {
    throw new Error("Invalid Google signing keys.");
  }

  googleKeys = result.keys;
  googleKeysExpiry = Date.now() + 60 * 60 * 1000;

  return googleKeys;
}

async function verifyGoogleToken(idToken, env) {
  if (
    typeof idToken !== "string" ||
    idToken.length < 100 ||
    idToken.length > 10000
  ) {
    throw new Error("Invalid Google token.");
  }

  if (
    typeof env.GOOGLE_CLIENT_ID !== "string" ||
    !env.GOOGLE_CLIENT_ID.endsWith(".apps.googleusercontent.com")
  ) {
    throw new Error("GOOGLE_CLIENT_ID configuration error.");
  }

  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid token format.");
  }

  const header = decodeJson(parts[0]);
  const payload = decodeJson(parts[1]);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Invalid Google token algorithm.");
  }

  let keys = await getGoogleKeys();
  let jwk = keys.find(key => key.kid === header.kid);

  if (!jwk) {
    googleKeys = null;
    googleKeysExpiry = 0;

    keys = await getGoogleKeys();
    jwk = keys.find(key => key.kid === header.kid);
  }

  if (!jwk) {
    throw new Error("Unknown Google signing key.");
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

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    base64UrlToBytes(parts[2]),
    bytes(`${parts[0]}.${parts[1]}`)
  );

  const now = Math.floor(Date.now() / 1000);
  const audience = payload.aud;

  const audienceValid =
    audience === env.GOOGLE_CLIENT_ID ||
    (
      Array.isArray(audience) &&
      audience.includes(env.GOOGLE_CLIENT_ID)
    );

  const issuerValid =
    payload.iss === "https://accounts.google.com" ||
    payload.iss === "accounts.google.com";

  const emailVerified =
    payload.email_verified === true ||
    payload.email_verified === "true";

  if (
    !valid ||
    !audienceValid ||
    !issuerValid ||
    (payload.azp && payload.azp !== env.GOOGLE_CLIENT_ID) ||
    typeof payload.sub !== "string" ||
    !payload.sub ||
    payload.sub.length > 255 ||
    !Number.isInteger(payload.exp) ||
    payload.exp <= now ||
    !Number.isInteger(payload.iat) ||
    payload.iat > now + 300 ||
    !emailVerified ||
    !validEmail(payload.email)
  ) {
    throw new Error("Google identity verification failed.");
  }

  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    fullName: String(
      payload.name || payload.email.split("@")[0]
    ).trim().slice(0, 120),
    avatar: typeof payload.picture === "string" &&
      payload.picture.startsWith("https://")
        ? payload.picture.slice(0, 1000)
        : null
  };
}

// =====================================================
// REFERRAL
// =====================================================

async function findSponsor(env, referralCode) {
  const code = String(referralCode || "").trim().toUpperCase();

  if (!code) {
    const admin = await env.DB.prepare(`
      SELECT id
      FROM users
      WHERE role = 'admin'
      LIMIT 1
    `).first();

    return admin ? admin.id : null;
  }

  const match = code.match(/^RUB([0-9]{6})$/);

  if (!match) {
    throw new Error("INVALID_REFERRAL");
  }

  const sponsor = await env.DB.prepare(`
    SELECT id, status
    FROM users
    WHERE id = ?
    LIMIT 1
  `).bind(Number(match[1])).first();

  if (!sponsor || sponsor.status !== "active") {
    throw new Error("INVALID_REFERRAL");
  }

  return sponsor.id;
}

// =====================================================
// USER SESSION
// =====================================================

async function createSession(user, request, env) {
  const sessionId = crypto.randomUUID();
  const token = await createToken(user, sessionId, env);

  const now = Date.now();
  const activity = new Date(now).toISOString();

  const expires = new Date(
    now + CONFIG.TOKEN_LIFETIME * 1000
  ).toISOString();

  const device = String(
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
    activity,
    expires,
    device
  ).run();

  return token;
}

async function authenticate(request, env) {
  const token = bearer(request);

  if (!token) {
    return { error: "Authentication required.", status: 401 };
  }

  const payload = await verifyToken(token, env);

  if (!payload) {
    return { error: "Invalid or expired session.", status: 401 };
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
      u.status,
      u.avatar_url,
      u.created_at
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
    session.email.toLowerCase() !== payload.email.toLowerCase() ||
    session.role !== payload.role
  ) {
    return {
      error: "Session is no longer valid.",
      status: 401
    };
  }

  const now = Date.now();
  const lastActivity = Date.parse(session.last_activity_at);
  const expiry = Date.parse(session.expires_at);

  if (
    !Number.isFinite(lastActivity) ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    now - lastActivity > CONFIG.SESSION_IDLE * 1000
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
      error: "Session expired. Please sign in again.",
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
      memberId: memberId(session.user_id),
      full_name: session.full_name,
      email: session.email,
      role: session.role,
      status: session.status,
      avatar_url: session.avatar_url,
      created_at: session.created_at
    },
    sessionId: payload.sid
  };
}

// =====================================================
// REGISTER WITH EMAIL AND PASSWORD
// =====================================================

async function registerEmail(request, env, headers) {
  const body = await readBody(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request."
    }, 400, headers);
  }

  const fullName = String(body.fullName || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const password = body.password;
  const referralCode = body.referralCode || "";

  if (fullName.length < 2 || fullName.length > 120) {
    return json({
      success: false,
      message: "Name must be 2 to 120 characters."
    }, 400, headers);
  }

  if (!validEmail(email)) {
    return json({
      success: false,
      message: "Valid email is required."
    }, 400, headers);
  }

  if (
    typeof password !== "string" ||
    password.length < 10 ||
    password.length > 128
  ) {
    return json({
      success: false,
      message: "Password must be 10 to 128 characters."
    }, 400, headers);
  }

  try {
    const existing = await env.DB.prepare(`
      SELECT id
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(email).first();

    if (existing) {
      return json({
        success: false,
        message: "Email already registered. Please sign in."
      }, 409, headers);
    }

    const sponsorId = await findSponsor(env, referralCode);
    const passwordHash = await hashPassword(password);

    const result = await env.DB.prepare(`
      INSERT INTO users (
        full_name,
        email,
        password_hash,
        role,
        status,
        sponsor_id
      )
      VALUES (?, ?, ?, 'customer', 'active', ?)
    `).bind(
      fullName,
      email,
      passwordHash,
      sponsorId
    ).run();

    if (!result.success || !result.meta?.last_row_id) {
      throw new Error("USER_CREATION_FAILED");
    }

    const user = await env.DB.prepare(`
      SELECT id, full_name, email, role, status, avatar_url, created_at
      FROM users
      WHERE id = ?
      LIMIT 1
    `).bind(result.meta.last_row_id).first();

    const token = await createSession(user, request, env);

    await logActivity(request, env, {
      user,
      eventType: "registration",
      action: "Email registration successful",
      targetType: "user",
      targetId: user.id,
      status: "success",
      metadata: {
        method: "email"
      }
    });

    return json({
      success: true,
      message: "Registration successful.",
      token,
      user: publicUser(user)
    }, 201, headers);

  } catch (error) {
    if (error.message === "INVALID_REFERRAL") {
      return json({
        success: false,
        message: "Invalid referral code."
      }, 400, headers);
    }

    console.error("Email registration failed:", error);

    return json({
      success: false,
      message: "Registration failed. Please try again."
    }, 500, headers);
  }
}

// =====================================================
// EMAIL LOGIN
// =====================================================

async function loginEmail(request, env, headers) {
  const body = await readBody(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request."
    }, 400, headers);
  }

  const email = String(body.email || "").trim().toLowerCase();
  const password = body.password;

  if (
    !validEmail(email) ||
    typeof password !== "string" ||
    !password.length ||
    password.length > 128
  ) {
    return json({
      success: false,
      message: "Email and password are required."
    }, 400, headers);
  }

  try {
    const user = await env.DB.prepare(`
      SELECT
        id,
        full_name,
        email,
        password_hash,
        role,
        status,
        avatar_url,
        created_at
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(email).first();

    if (
      !user ||
      !await verifyPassword(password, user.password_hash)
    ) {
      await logActivity(request, env, {
        eventType: "login_failed",
        action: "Email login failed",
        targetType: "authentication",
        status: "failed",
        metadata: {
          method: "email",
          reason: "invalid_credentials"
        }
      });

      return json({
        success: false,
        message: "Invalid email or password."
      }, 401, headers);
    }

    if (user.status !== "active") {
      await logActivity(request, env, {
        user,
        eventType: "login_failed",
        action: "Email login blocked",
        targetType: "user",
        targetId: user.id,
        status: "warning",
        metadata: {
          method: "email",
          reason: "inactive_account"
        }
      });

      return json({
        success: false,
        message: "Account is not active."
      }, 403, headers);
    }

    const token = await createSession(user, request, env);

    await logActivity(request, env, {
      user,
      eventType: "login",
      action: "Email login successful",
      targetType: "user",
      targetId: user.id,
      status: "success",
      metadata: {
        method: "email"
      }
    });

    return json({
      success: true,
      message: "Login successful.",
      token,
      user: publicUser(user)
    }, 200, headers);

  } catch (error) {
    console.error("Email login failed:", error);

    return json({
      success: false,
      message: "Login failed."
    }, 500, headers);
  }
}

// =====================================================
// GOOGLE SIGNUP / SIGNIN
// =====================================================

async function googleAuth(request, env, headers, intent) {
  const body = await readBody(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request."
    }, 400, headers);
  }

  if (!env.ADMIN_GOOGLE_EMAIL) {
    return json({
      success: false,
      message: "Admin Google email is not configured."
    }, 503, headers);
  }

  let identity;

  try {
    identity = await verifyGoogleToken(body.idToken, env);
  } catch (error) {
    console.error("Google verification failed:", error.message);

    await logActivity(request, env, {
      eventType: "login_failed",
      action: "Google identity verification failed",
      targetType: "authentication",
      status: "failed",
      metadata: {
        method: "google",
        intent
      }
    });

    return json({
      success: false,
      message: "Google account could not be verified."
    }, 401, headers);
  }

  const adminEmail = String(
    env.ADMIN_GOOGLE_EMAIL
  ).trim().toLowerCase();

  if (!validEmail(adminEmail)) {
    return json({
      success: false,
      message: "Admin email configuration error."
    }, 503, headers);
  }

  try {
    let user = await env.DB.prepare(`
      SELECT
        id,
        full_name,
        email,
        role,
        status,
        avatar_url,
        created_at,
        google_sub
      FROM users
      WHERE google_sub = ?
      LIMIT 1
    `).bind(identity.sub).first();

    if (!user) {
      const emailUser = await env.DB.prepare(`
        SELECT
          id,
          full_name,
          email,
          role,
          status,
          avatar_url,
          created_at,
          google_sub
        FROM users
        WHERE email = ?
        LIMIT 1
      `).bind(identity.email).first();

      if (intent === "signup" && emailUser) {
        return json({
          success: false,
          message: "Account already exists. Please sign in."
        }, 409, headers);
      }

      if (intent === "signin" && !emailUser) {
        return json({
          success: false,
          message: "Account not found. Please sign up first."
        }, 404, headers);
      }

      if (emailUser) {
        if (
          emailUser.google_sub &&
          emailUser.google_sub !== identity.sub
        ) {
          return json({
            success: false,
            message: "This email is already linked to another Google account."
          }, 409, headers);
        }

        if (emailUser.status !== "active") {
          return json({
            success: false,
            message: "Account is not active."
          }, 403, headers);
        }

        const linked = await env.DB.prepare(`
          UPDATE users
          SET google_sub = ?,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?
            AND google_sub IS NULL
        `).bind(identity.sub, emailUser.id).run();

        if (!linked.success || linked.meta?.changes !== 1) {
          const check = await env.DB.prepare(`
            SELECT id, google_sub
            FROM users
            WHERE id = ?
            LIMIT 1
          `).bind(emailUser.id).first();

          if (!check || check.google_sub !== identity.sub) {
            return json({
              success: false,
              message: "Google account linking conflict. Please try again."
            }, 409, headers);
          }
        }

        user = await env.DB.prepare(`
          SELECT
            id,
            full_name,
            email,
            role,
            status,
            avatar_url,
            created_at
          FROM users
          WHERE id = ?
          LIMIT 1
        `).bind(emailUser.id).first();
      }
    }

    if (!user && intent === "signup") {
      const sponsorId = await findSponsor(
        env,
        body.referralCode || ""
      );

      const passwordHash = await hashPassword(randomSecret());
      const isAdminEmail = identity.email === adminEmail;

      const result = await env.DB.prepare(`
        INSERT INTO users (
          full_name,
          email,
          password_hash,
          google_sub,
          role,
          status,
          sponsor_id,
          avatar_url
        )
        VALUES (
          ?,
          ?,
          ?,
          ?,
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
        identity.sub,
        isAdminEmail ? 1 : 0,
        sponsorId,
        identity.avatar
      ).run();

      if (!result.success || !result.meta?.last_row_id) {
        throw new Error("GOOGLE_USER_CREATION_FAILED");
      }

      user = await env.DB.prepare(`
        SELECT
          id,
          full_name,
          email,
          role,
          status,
          avatar_url,
          created_at
        FROM users
        WHERE id = ?
        LIMIT 1
      `).bind(result.meta.last_row_id).first();
    }

    if (!user) {
      return json({
        success: false,
        message: "Account not found."
      }, 404, headers);
    }

    if (user.status !== "active") {
      return json({
        success: false,
        message: "Account is not active."
      }, 403, headers);
    }

    if (
      identity.email === adminEmail &&
      user.role !== "admin"
    ) {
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
        SELECT
          id,
          full_name,
          email,
          role,
          status,
          avatar_url,
          created_at
        FROM users
        WHERE id = ?
        LIMIT 1
      `).bind(user.id).first();
    }

    const token = await createSession(user, request, env);

    await logActivity(request, env, {
      user,
      eventType: intent === "signup"
        ? "registration"
        : "login",
      action: intent === "signup"
        ? "Google registration successful"
        : "Google login successful",
      targetType: "user",
      targetId: user.id,
      status: "success",
      metadata: {
        method: "google",
        intent
      }
    });

    return json({
      success: true,
      message: intent === "signup"
        ? "Google registration successful."
        : "Google login successful.",
      token,
      user: publicUser(user)
    }, intent === "signup" ? 201 : 200, headers);

  } catch (error) {
    if (error.message === "INVALID_REFERRAL") {
      return json({
        success: false,
        message: "Invalid referral code."
      }, 400, headers);
    }

    if (
      String(error.message || "").includes("UNIQUE constraint failed")
    ) {
      return json({
        success: false,
        message: "This Google account is already linked. Please sign in."
      }, 409, headers);
    }

    console.error("Google authentication failed:", error);

    return json({
      success: false,
      message: "Google authentication failed."
    }, 500, headers);
  }
}

// =====================================================
// PASSWORD RESET HELPERS
// =====================================================

async function sha256(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes(value)
  );

  return bytesToBase64Url(new Uint8Array(digest));
}

async function sendResetEmail(env, email, resetUrl) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    throw new Error("Email service is not configured.");
  }

  const response = await fetch(
    "https://api.resend.com/emails",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [email],
        subject: "Reset your RUBALIA NETWORK password",
        html: `
          <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto">
            <h2>RUBALIA NETWORK</h2>
            <p>We received a request to reset your password.</p>
            <p>
              <a href="${resetUrl}"
                 style="display:inline-block;padding:12px 20px;background:#087acb;color:white;text-decoration:none;border-radius:6px">
                Reset Password
              </a>
            </p>
            <p>This link expires in 30 minutes.</p>
            <p>If you did not request this, you can ignore this email.</p>
          </div>
        `
      })
    }
  );

  if (!response.ok) {
    throw new Error("Email delivery failed.");
  }
}

// =====================================================
// FORGOT PASSWORD
// =====================================================

async function forgotPassword(request, env, headers) {
  const body = await readBody(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request."
    }, 400, headers);
  }

  const email = String(body.email || "").trim().toLowerCase();

  if (!validEmail(email)) {
    return json({
      success: false,
      message: "Enter a valid email address."
    }, 400, headers);
  }

  const generic = {
    success: true,
    message: "If an eligible account exists, a reset link will be sent."
  };

  try {
    const user = await env.DB.prepare(`
      SELECT id, email, status
      FROM users
      WHERE email = ?
      LIMIT 1
    `).bind(email).first();

    if (!user || user.status !== "active") {
      return json(generic, 200, headers);
    }

    const rawToken = randomSecret();
    const tokenHash = await sha256(rawToken);

    const expiry = new Date(
      Date.now() + CONFIG.RESET_LIFETIME * 1000
    ).toISOString();

    await env.DB.prepare(`
      UPDATE password_reset_tokens
      SET used_at = ?
      WHERE user_id = ?
        AND used_at IS NULL
    `).bind(
      new Date().toISOString(),
      user.id
    ).run();

    await env.DB.prepare(`
      INSERT INTO password_reset_tokens (
        user_id,
        token_hash,
        expires_at
      )
      VALUES (?, ?, ?)
    `).bind(
      user.id,
      tokenHash,
      expiry
    ).run();

    const frontend = String(
      env.FRONTEND_URL || CONFIG.FRONTEND_ORIGIN
    ).split(",")[0].trim().replace(/\/+$/, "");

    const resetUrl =
      `${frontend}/reset-password.html?token=${encodeURIComponent(rawToken)}`;

    await sendResetEmail(env, email, resetUrl);

    return json(generic, 200, headers);

  } catch (error) {
    console.error("Password reset request failed:", error);
    return json(generic, 200, headers);
  }
}

// =====================================================
// RESET PASSWORD
// =====================================================

async function resetPassword(request, env, headers) {
  const body = await readBody(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request."
    }, 400, headers);
  }

  const token = body.token;
  const password = body.password;

  if (
    typeof token !== "string" ||
    token.length < 30 ||
    token.length > 200
  ) {
    return json({
      success: false,
      message: "Invalid or expired reset link."
    }, 400, headers);
  }

  if (
    typeof password !== "string" ||
    password.length < 10 ||
    password.length > 128
  ) {
    return json({
      success: false,
      message: "Password must be 10 to 128 characters."
    }, 400, headers);
  }

  try {
    const tokenHash = await sha256(token);

    const record = await env.DB.prepare(`
      SELECT
        t.id,
        t.user_id,
        t.expires_at,
        t.used_at,
        u.status
      FROM password_reset_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ?
      LIMIT 1
    `).bind(tokenHash).first();

    if (
      !record ||
      record.used_at ||
      record.status !== "active" ||
      Date.parse(record.expires_at) <= Date.now()
    ) {
      return json({
        success: false,
        message: "Invalid or expired reset link."
      }, 400, headers);
    }

    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();

    const result = await env.DB.batch([
      env.DB.prepare(`
        UPDATE users
        SET password_hash = ?,
            updated_at = ?
        WHERE id = ?
      `).bind(
        passwordHash,
        now,
        record.user_id
      ),

      env.DB.prepare(`
        UPDATE password_reset_tokens
        SET used_at = ?
        WHERE id = ?
          AND used_at IS NULL
      `).bind(
        now,
        record.id
      ),

      env.DB.prepare(`
        UPDATE user_sessions
        SET revoked_at = ?
        WHERE user_id = ?
          AND revoked_at IS NULL
      `).bind(
        now,
        record.user_id
      )
    ]);

    if (!result || result.length !== 3) {
      throw new Error("PASSWORD_RESET_FAILED");
    }

    await logActivity(request, env, {
      eventType: "security_event",
      action: "Password reset successful",
      targetType: "user",
      targetId: record.user_id,
      status: "success",
      metadata: {
        method: "password_reset"
      }
    });

    return json({
      success: true,
      message: "Password changed successfully. Please sign in again."
    }, 200, headers);

  } catch (error) {
    console.error("Password reset failed:", error);

    return json({
      success: false,
      message: "Password reset failed."
    }, 500, headers);
  }
}

// =====================================================
// CURRENT USER
// =====================================================

async function currentUser(request, env, headers) {
  try {
    const auth = await authenticate(request, env);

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
    console.error("Current user failed:", error);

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
    const auth = await authenticate(request, env);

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

    await logActivity(request, env, {
      user: auth.user,
      eventType: "logout",
      action: "User logged out",
      targetType: "user",
      targetId: auth.user.id,
      status: "success"
    });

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
// HEALTH
// =====================================================

async function health(env, headers) {
  try {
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
// MAIN ROUTER
// =====================================================

export default {
  async fetch(request, env) {
    const headers = cors(request, env);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers
      });
    }

    // =====================================================
    // CLOUDINARY IMAGE UPLOAD ROUTE
    // POST /api/upload/image
    // =====================================================

    const imageUploadResponse = await handleCloudinaryUpload(
      request,
      env,
      headers,
      authenticate
    );

    if (imageUploadResponse) {
      return imageUploadResponse;
    }

    if (method === "GET" && path === "/api/health") {
      return health(env, headers);
    }

    // =====================================================
    // PUBLIC PACKAGES ROUTE
    // GET /api/packages
    // =====================================================

    const publicPackagesResponse =
      await handlePublicPackages(
        request,
        env,
        headers
      );

    if (publicPackagesResponse) {
      return publicPackagesResponse;
    }

    // =====================================================
    // PUBLIC ADMIN ANNOUNCEMENT ROUTE
    // GET /api/public/admin-message
    //
    // Must run before authentication-protected routes.
    // =====================================================

    const publicAnnouncementResponse =
      await handlePublicAdminMessage(
        request,
        env,
        headers
      );

    if (publicAnnouncementResponse) {
      return publicAnnouncementResponse;
    }

    // =====================================================
    // EMAIL AUTHENTICATION
    // =====================================================

    if (method === "POST" && path === "/api/auth/register") {
      return registerEmail(request, env, headers);
    }

    if (method === "POST" && path === "/api/auth/login") {
      return loginEmail(request, env, headers);
    }

    // =====================================================
    // GOOGLE AUTHENTICATION
    // =====================================================

    if (method === "POST" && path === "/api/auth/google/signup") {
      return googleAuth(request, env, headers, "signup");
    }

    if (method === "POST" && path === "/api/auth/google/signin") {
      return googleAuth(request, env, headers, "signin");
    }

    // =====================================================
    // PASSWORD RESET
    // =====================================================

    if (method === "POST" && path === "/api/auth/forgot-password") {
      return forgotPassword(request, env, headers);
    }

    if (method === "POST" && path === "/api/auth/reset-password") {
      return resetPassword(request, env, headers);
    }

    // =====================================================
    // CURRENT USER
    // =====================================================

    if (method === "GET" && path === "/api/auth/me") {
      return currentUser(request, env, headers);
    }

    // =====================================================
    // LOGOUT
    // =====================================================

    if (method === "POST" && path === "/api/auth/logout") {
      return logout(request, env, headers);
    }

    // =====================================================
    // MEMBER WALLET & WITHDRAWAL ROUTES
    // =====================================================

    const memberWalletResponse =
      await handleMemberWalletRoutes(
        request,
        env,
        headers,
        authenticate
      );

    if (memberWalletResponse) {
      return memberWalletResponse;
    }

    // =====================================================
    // MEMBER PROFILE & REFERRAL ROUTES
    // =====================================================

    const memberProfileResponse =
      await handleMemberProfileRoutes(
        request,
        env,
        headers,
        authenticate
      );

    if (memberProfileResponse) {
      return memberProfileResponse;
    }

    // =====================================================
    // MEMBER TEAM ROUTES
    // =====================================================

    const teamResponse =
      await handleTeamRoutes(
        request,
        env,
        headers,
        authenticate
      );

    if (teamResponse) {
      return teamResponse;
    }

    // =====================================================
    // MEMBER COMMISSION ROUTES
    // =====================================================

    const commissionResponse =
      await handleCommissionRoutes(
        request,
        env,
        headers,
        authenticate
      );

    if (commissionResponse) {
      return commissionResponse;
    }

    // =====================================================
    // PUSH NOTIFICATION ROUTES
    // =====================================================

    const pushResponse =
      await handlePushRoutes(
        request,
        env,
        headers,
        authenticate
      );

    if (pushResponse) {
      return pushResponse;
    }

    // =====================================================
    // ADMIN MODULE ROUTES
    //
    // Admin announcements are handled inside
    // modules/admin/index.js after Admin authorization.
    // =====================================================

    const adminResponse = await handleAdminRoutes(
      request,
      env,
      headers,
      authenticate
    );

    if (adminResponse) {
      return adminResponse;
    }

    if (path === "/api/admin/setup") {
      return json({
        success: false,
        message: "Manual Admin setup is disabled."
      }, 410, headers);
    }

    return json({
      success: false,
      message: "API endpoint not found."
    }, 404, headers);
  }
};
