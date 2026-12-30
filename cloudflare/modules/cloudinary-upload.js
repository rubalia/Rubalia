
"use strict";

/**
 * RUBALIA NETWORK
 * Cloudinary Image Upload Module
 * Cloudflare Workers
 *
 * Endpoint:
 * POST /api/upload/image
 *
 * Required Worker Secrets:
 * CLOUDINARY_CLOUD_NAME
 * CLOUDINARY_API_KEY
 * CLOUDINARY_API_SECRET
 */

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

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

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha1(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return toHex(digest);
}

function validCloudinaryConfig(env) {
  return (
    typeof env.CLOUDINARY_CLOUD_NAME === "string" &&
    /^[a-zA-Z0-9_-]+$/.test(env.CLOUDINARY_CLOUD_NAME) &&
    typeof env.CLOUDINARY_API_KEY === "string" &&
    env.CLOUDINARY_API_KEY.length > 0 &&
    typeof env.CLOUDINARY_API_SECRET === "string" &&
    env.CLOUDINARY_API_SECRET.length > 0
  );
}

export async function handleCloudinaryUpload(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path !== "/api/upload/image") {
    return null;
  }

  if (method !== "POST") {
    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  // Admin authentication
  let auth;

  try {
    auth = await authenticate(request, env);
  } catch (error) {
    console.error("Image upload authentication failed:", error);

    return json({
      success: false,
      message: "Authentication check failed."
    }, 500, headers);
  }

  if (!auth || auth.error || !auth.user) {
    return json({
      success: false,
      message: auth?.error || "Authentication required."
    }, auth?.status || 401, headers);
  }

  if (
    String(auth.user.role || "").toLowerCase() !== "admin"
  ) {
    return json({
      success: false,
      message: "Administrator permission required."
    }, 403, headers);
  }

  // Cloudinary configuration
  if (!validCloudinaryConfig(env)) {
    console.error("Cloudinary Worker secrets are missing or invalid.");

    return json({
      success: false,
      message: "Cloudinary upload is not configured on the server."
    }, 503, headers);
  }

  // Check request size before parsing multipart data
  const contentLength = Number(
    request.headers.get("Content-Length") || 0
  );

  if (contentLength > MAX_IMAGE_SIZE + 256 * 1024) {
    return json({
      success: false,
      message: "Image must not exceed 5 MB."
    }, 413, headers);
  }

  let form;

  try {
    form = await request.formData();
  } catch {
    return json({
      success: false,
      message: "Invalid image upload request."
    }, 400, headers);
  }

  const file = form.get("image");

  if (
    !file ||
    typeof file !== "object" ||
    typeof file.size !== "number" ||
    typeof file.type !== "string"
  ) {
    return json({
      success: false,
      message: "Please select an image to upload."
    }, 400, headers);
  }

  if (file.size <= 0) {
    return json({
      success: false,
      message: "The selected image is empty."
    }, 400, headers);
  }

  if (file.size > MAX_IMAGE_SIZE) {
    return json({
      success: false,
      message: "Image must not exceed 5 MB."
    }, 413, headers);
  }

  if (!ALLOWED_TYPES.has(file.type.toLowerCase())) {
    return json({
      success: false,
      message: "Only JPG, PNG and WEBP images are allowed."
    }, 415, headers);
  }

  try {
    const cloudName = env.CLOUDINARY_CLOUD_NAME.trim();
    const apiKey = env.CLOUDINARY_API_KEY.trim();
    const apiSecret = env.CLOUDINARY_API_SECRET;

    const timestamp = Math.floor(Date.now() / 1000);
    const folder = "rubalia/packages";

    // Cloudinary signature:
    // folder=...&timestamp=... + API secret
    const signatureSource =
      `folder=${folder}&timestamp=${timestamp}${apiSecret}`;

    const signature = await sha1(signatureSource);

    const uploadForm = new FormData();

    uploadForm.append("file", file, file.name || "package-image");
    uploadForm.append("api_key", apiKey);
    uploadForm.append("timestamp", String(timestamp));
    uploadForm.append("folder", folder);
    uploadForm.append("signature", signature);

    const cloudinaryResponse = await fetch(
      `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      {
        method: "POST",
        body: uploadForm
      }
    );

    const result = await cloudinaryResponse.json().catch(() => null);

    if (!cloudinaryResponse.ok) {
      console.error(
        "Cloudinary upload rejected:",
        result?.error?.message || cloudinaryResponse.status
      );

      return json({
        success: false,
        message: "Cloudinary could not upload the image. Please check the Cloudinary configuration."
      }, 502, headers);
    }

    const imageUrl = result?.secure_url;
    const publicId = result?.public_id;

    if (
      typeof imageUrl !== "string" ||
      !imageUrl.startsWith("https://") ||
      typeof publicId !== "string"
    ) {
      console.error("Cloudinary returned an invalid upload response.");

      return json({
        success: false,
        message: "Cloudinary returned an invalid image URL."
      }, 502, headers);
    }

    return json({
      success: true,
      message: "Image uploaded successfully.",
      image: {
        url: imageUrl,
        public_id: publicId,
        format: result.format || null,
        width: result.width || null,
        height: result.height || null,
        bytes: result.bytes || file.size
      }
    }, 200, headers);

  } catch (error) {
    console.error("Cloudinary image upload failed:", error);

    return json({
      success: false,
      message: "Image upload failed. Please try again."
    }, 500, headers);
  }
}
