
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Image Upload
 * Cloudflare Workers + Cloudinary
 *
 * Endpoint:
 * POST /api/upload/image
 *
 * Multipart field:
 * image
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

function validCloudinaryConfig(env) {
  return (
    typeof env.CLOUDINARY_CLOUD_NAME === "string" &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(env.CLOUDINARY_CLOUD_NAME) &&
    typeof env.CLOUDINARY_API_KEY === "string" &&
    env.CLOUDINARY_API_KEY.length > 0 &&
    typeof env.CLOUDINARY_API_SECRET === "string" &&
    env.CLOUDINARY_API_SECRET.length > 0
  );
}

async function createSignature(params, secret) {
  const keys = Object.keys(params).sort();

  const content = keys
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

export async function handleAdminUpload(request, env, headers) {
  if (request.method !== "POST") {
    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  if (!validCloudinaryConfig(env)) {
    console.error("Cloudinary configuration is incomplete.");

    return json({
      success: false,
      message: "Image upload service is not configured."
    }, 503, headers);
  }

  let form;

  try {
    const contentType = request.headers.get("Content-Type") || "";

    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return json({
        success: false,
        message: "Multipart image upload is required."
      }, 400, headers);
    }

    const contentLength = Number(
      request.headers.get("Content-Length") || 0
    );

    if (contentLength > MAX_FILE_SIZE + 100000) {
      return json({
        success: false,
        message: "Image must not exceed 5 MB."
      }, 413, headers);
    }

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
      message: "Please select an image."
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
    const timestamp = Math.floor(Date.now() / 1000);

    const signatureParams = {
      folder: "rubalia/packages",
      timestamp: String(timestamp)
    };

    const signature = await createSignature(
      signatureParams,
      env.CLOUDINARY_API_SECRET
    );

    const uploadForm = new FormData();

    uploadForm.append("file", file, file.name || "package-image");
    uploadForm.append("api_key", env.CLOUDINARY_API_KEY);
    uploadForm.append("timestamp", String(timestamp));
    uploadForm.append("folder", "rubalia/packages");
    uploadForm.append("signature", signature);

    const uploadUrl =
      `https://api.cloudinary.com/v1_1/` +
      `${env.CLOUDINARY_CLOUD_NAME}/image/upload`;

    const response = await fetch(uploadUrl, {
      method: "POST",
      body: uploadForm
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error(
        "Cloudinary upload rejected:",
        result.error?.message || response.status
      );

      return json({
        success: false,
        message: "Cloudinary image upload failed."
      }, 502, headers);
    }

    const imageUrl = result.secure_url;

    if (
      typeof imageUrl !== "string" ||
      !imageUrl.startsWith("https://") ||
      !result.public_id
    ) {
      console.error("Invalid Cloudinary upload response.");

      return json({
        success: false,
        message: "Invalid image response from storage service."
      }, 502, headers);
    }

    return json({
      success: true,
      message: "Image uploaded successfully.",
      image: {
        url: imageUrl,
        publicId: result.public_id,
        format: result.format || null,
        bytes: Number(result.bytes || file.size)
      }
    }, 201, headers);

  } catch (error) {
    console.error("Admin image upload failed:", error);

    return json({
      success: false,
      message: "Unable to upload image. Please try again."
    }, 500, headers);
  }
}
