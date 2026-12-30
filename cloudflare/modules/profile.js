"use strict";

/**
 * RUBALIA NETWORK
 * Member Profile API
 * Cloudflare Workers + D1 + Cloudinary
 *
 * Routes:
 * GET  /api/profile
 * GET  /api/referral/me
 * GET  /api/referral/stats
 * POST /api/upload/profile-image
 */

const MAX_FILE_SIZE = 5 * 1024 * 1024;

const ALLOWED_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp"
]);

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

function memberId(id) {
  return `RUB${String(id).padStart(6, "0")}`;
}

function frontendUrl(env) {
  return String(
    env.FRONTEND_URL ||
    "https://rubalia.github.io/Rubalia"
  )
    .split(",")[0]
    .trim()
    .replace(/\/+$/, "");
}

function referralLink(id, env) {
  return (
    `${frontendUrl(env)}/register.html?ref=` +
    encodeURIComponent(memberId(id))
  );
}

function validCloudinaryConfig(env) {
  return (
    typeof env.CLOUDINARY_CLOUD_NAME === "string" &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(
      env.CLOUDINARY_CLOUD_NAME
    ) &&
    typeof env.CLOUDINARY_API_KEY === "string" &&
    env.CLOUDINARY_API_KEY.length > 0 &&
    typeof env.CLOUDINARY_API_SECRET === "string" &&
    env.CLOUDINARY_API_SECRET.length > 0
  );
}

async function createCloudinarySignature(params, secret) {
  const content = Object.keys(params)
    .sort()
    .map(key => `${key}=${params[key]}`)
    .join("&");

  const message = new TextEncoder().encode(
    content + secret
  );

  const digest = await crypto.subtle.digest(
    "SHA-1",
    message
  );

  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function getAuthenticatedUser(
  request,
  env,
  authenticate,
  headers
) {
  const auth = await authenticate(request, env);

  if (!auth || auth.error || !auth.user) {
    return {
      error: json({
        success: false,
        message: auth?.error || "Authentication required."
      }, auth?.status || 401, headers)
    };
  }

  return {
    user: auth.user
  };
}

/* =====================================================
   GET MEMBER PROFILE
   GET /api/profile
===================================================== */

async function getProfile(
  request,
  env,
  headers,
  authenticate
) {
  const auth = await getAuthenticatedUser(
    request,
    env,
    authenticate,
    headers
  );

  if (auth.error) return auth.error;

  try {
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
    `).bind(auth.user.id).first();

    if (!user) {
      return json({
        success: false,
        message: "Profile not found."
      }, 404, headers);
    }

    return json({
      success: true,
      profile: {
        id: user.id,
        user_id: user.id,
        memberId: memberId(user.id),
        member_id: memberId(user.id),

        full_name: user.full_name,
        fullName: user.full_name,

        email: user.email,
        role: user.role,
        status: user.status,

        sponsor_id: user.sponsor_id ?? null,
        sponsorMemberId: user.sponsor_id
          ? memberId(user.sponsor_id)
          : null,

        partner_activated_at:
          user.partner_activated_at ?? null,

        avatar_url: user.avatar_url ?? null,
        created_at: user.created_at,
        updated_at: user.updated_at
      }
    }, 200, headers);

  } catch (error) {
    console.error("Member profile loading failed:", error);

    return json({
      success: false,
      message: "Unable to load profile."
    }, 500, headers);
  }
}

/* =====================================================
   GET REFERRAL INFORMATION
   GET /api/referral/me
===================================================== */

async function getReferralMe(
  request,
  env,
  headers,
  authenticate
) {
  const auth = await getAuthenticatedUser(
    request,
    env,
    authenticate,
    headers
  );

  if (auth.error) return auth.error;

  try {
    const member = await env.DB.prepare(`
      SELECT
        u.id,
        u.full_name,
        u.email,
        u.role,
        u.status,
        u.sponsor_id,
        u.partner_activated_at,
        s.full_name AS sponsor_name,
        s.email AS sponsor_email
      FROM users u
      LEFT JOIN users s
        ON s.id = u.sponsor_id
      WHERE u.id = ?
      LIMIT 1
    `).bind(auth.user.id).first();

    if (!member) {
      return json({
        success: false,
        message: "Member not found."
      }, 404, headers);
    }

    const id = memberId(member.id);

    const sponsor = member.sponsor_id
      ? {
          memberId: memberId(member.sponsor_id),
          fullName: member.sponsor_name,
          email: member.sponsor_email
        }
      : null;

    const isPartner =
      member.role === "partner" &&
      Boolean(member.partner_activated_at);

    return json({
      success: true,

      member: {
        id: member.id,
        memberId: id,
        fullName: member.full_name,
        email: member.email,
        role: member.role,
        status: member.status,

        sponsorId: member.sponsor_id
          ? memberId(member.sponsor_id)
          : null,

        sponsor,
        isPartner,
        partnerActivatedAt:
          member.partner_activated_at ?? null
      },

      referralCode: id,
      referralLink: referralLink(member.id, env)
    }, 200, headers);

  } catch (error) {
    console.error("Referral information failed:", error);

    return json({
      success: false,
      message: "Unable to load referral information."
    }, 500, headers);
  }
}

/* =====================================================
   GET REFERRAL STATISTICS
   GET /api/referral/stats

   Direct referrals = Level 1
   Team = Level 1 through Level 10
===================================================== */

async function getReferralStats(
  request,
  env,
  headers,
  authenticate
) {
  const auth = await getAuthenticatedUser(
    request,
    env,
    authenticate,
    headers
  );

  if (auth.error) return auth.error;

  try {
    const result = await env.DB.prepare(`
      WITH RECURSIVE referral_tree (
        id,
        sponsor_id,
        level,
        visited
      ) AS (
        SELECT
          id,
          sponsor_id,
          1,
          ',' || CAST(id AS TEXT) || ','
        FROM users
        WHERE sponsor_id = ?

        UNION ALL

        SELECT
          u.id,
          u.sponsor_id,
          tree.level + 1,
          tree.visited || CAST(u.id AS TEXT) || ','
        FROM users u
        INNER JOIN referral_tree tree
          ON u.sponsor_id = tree.id
        WHERE tree.level < 10
          AND instr(
            tree.visited,
            ',' || CAST(u.id AS TEXT) || ','
          ) = 0
      )

      SELECT
        level,
        COUNT(*) AS members
      FROM referral_tree
      GROUP BY level
      ORDER BY level
    `).bind(auth.user.id).all();

    const rows = result.results || [];

    const levels = Array.from(
      { length: 10 },
      (_, index) => {
        const level = index + 1;

        const found = rows.find(
          row => Number(row.level) === level
        );

        return {
          level,
          members: Number(found?.members || 0)
        };
      }
    );

    const directMembers = levels[0].members;

    const totalMembers = levels.reduce(
      (sum, item) => sum + item.members,
      0
    );

    return json({
      success: true,
      directMembers,
      totalMembers,
      levels
    }, 200, headers);

  } catch (error) {
    console.error("Referral statistics failed:", error);

    return json({
      success: false,
      message: "Unable to load referral statistics."
    }, 500, headers);
  }
}

/* =====================================================
   UPLOAD PROFILE PHOTO
   POST /api/upload/profile-image

   Multipart field: image
===================================================== */

async function uploadProfileImage(
  request,
  env,
  headers,
  authenticate
) {
  const auth = await getAuthenticatedUser(
    request,
    env,
    authenticate,
    headers
  );

  if (auth.error) return auth.error;

  if (!validCloudinaryConfig(env)) {
    return json({
      success: false,
      message: "Profile photo upload service is not configured."
    }, 503, headers);
  }

  const contentType =
    request.headers.get("Content-Type") || "";

  if (
    !contentType.toLowerCase().includes("multipart/form-data")
  ) {
    return json({
      success: false,
      message: "Multipart image upload is required."
    }, 400, headers);
  }

  const contentLength = Number(
    request.headers.get("Content-Length") || 0
  );

  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_FILE_SIZE + 100000
  ) {
    return json({
      success: false,
      message: "Image must not exceed 5 MB."
    }, 413, headers);
  }

  let form;

  try {
    form = await request.formData();
  } catch (error) {
    return json({
      success: false,
      message: "Invalid image upload request."
    }, 400, headers);
  }

  const file = form.get("image");

  if (
    !file ||
    typeof file === "string" ||
    typeof file.size !== "number"
  ) {
    return json({
      success: false,
      message: "Please select a profile photo."
    }, 400, headers);
  }

  if (file.size <= 0) {
    return json({
      success: false,
      message: "The selected image is empty."
    }, 400, headers);
  }

  if (file.size > MAX_FILE_SIZE) {
    return json({
      success: false,
      message: "Image must not exceed 5 MB."
    }, 413, headers);
  }

  if (!ALLOWED_TYPES.has(file.type)) {
    return json({
      success: false,
      message: "Only JPG, PNG and WEBP images are allowed."
    }, 415, headers);
  }

  try {
    const user = await env.DB.prepare(`
      SELECT id, status
      FROM users
      WHERE id = ?
      LIMIT 1
    `).bind(auth.user.id).first();

    if (!user) {
      return json({
        success: false,
        message: "Member account not found."
      }, 404, headers);
    }

    if (user.status !== "active") {
      return json({
        success: false,
        message: "Your account is not active."
      }, 403, headers);
    }

    const timestamp = Math.floor(Date.now() / 1000);

    const publicId =
      `member-${user.id}-${crypto.randomUUID()}`;

    const folder = "rubalia/member-profiles";

    const signatureParams = {
      folder,
      public_id: publicId,
      timestamp: String(timestamp)
    };

    const signature = await createCloudinarySignature(
      signatureParams,
      env.CLOUDINARY_API_SECRET
    );

    const uploadForm = new FormData();

    uploadForm.append(
      "file",
      file,
      file.name || "profile-photo"
    );

    uploadForm.append(
      "api_key",
      env.CLOUDINARY_API_KEY
    );

    uploadForm.append(
      "timestamp",
      String(timestamp)
    );

    uploadForm.append("folder", folder);
    uploadForm.append("public_id", publicId);
    uploadForm.append("signature", signature);

    const uploadUrl =
      `https://api.cloudinary.com/v1_1/` +
      `${env.CLOUDINARY_CLOUD_NAME}/image/upload`;

    const response = await fetch(uploadUrl, {
      method: "POST",
      body: uploadForm
    });

    const result = await response.json().catch(
      () => ({})
    );

    if (!response.ok) {
      console.error(
        "Cloudinary profile upload rejected:",
        result.error?.message || response.status
      );

      return json({
        success: false,
        message: "Profile photo upload failed."
      }, 502, headers);
    }

    const imageUrl = result.secure_url;

    if (
      typeof imageUrl !== "string" ||
      !imageUrl.startsWith("https://") ||
      !result.public_id
    ) {
      return json({
        success: false,
        message: "Invalid image response from storage service."
      }, 502, headers);
    }

    const update = await env.DB.prepare(`
      UPDATE users
      SET
        avatar_url = ?,
        updated_at = strftime(
          '%Y-%m-%dT%H:%M:%fZ',
          'now'
        )
      WHERE id = ?
        AND status = 'active'
    `).bind(
      imageUrl,
      user.id
    ).run();

    if (!update.success || Number(update.meta?.changes || 0) !== 1) {
      console.error(
        "Profile image URL could not be saved:",
        update
      );

      return json({
        success: false,
        message: "Image uploaded but profile could not be updated. Please try again."
      }, 500, headers);
    }

    return json({
      success: true,
      message: "Profile photo updated successfully.",
      image: {
        url: imageUrl,
        public_id: result.public_id,
        width: Number(result.width || 0),
        height: Number(result.height || 0)
      },
      avatar_url: imageUrl
    }, 201, headers);

  } catch (error) {
    console.error("Profile photo upload failed:", error);

    return json({
      success: false,
      message: "Unable to upload profile photo. Please try again."
    }, 500, headers);
  }
}

/* =====================================================
   MAIN MEMBER PROFILE ROUTER
===================================================== */

export async function handleMemberProfileRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection unavailable."
    }, 503, headers);
  }

  if (path === "/api/profile") {
    if (method === "GET") {
      return getProfile(
        request,
        env,
        headers,
        authenticate
      );
    }

    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  if (path === "/api/referral/me") {
    if (method === "GET") {
      return getReferralMe(
        request,
        env,
        headers,
        authenticate
      );
    }

    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  if (path === "/api/referral/stats") {
    if (method === "GET") {
      return getReferralStats(
        request,
        env,
        headers,
        authenticate
      );
    }

    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  if (path === "/api/upload/profile-image") {
    if (method === "POST") {
      return uploadProfileImage(
        request,
        env,
        headers,
        authenticate
      );
    }

    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  return null;
}
