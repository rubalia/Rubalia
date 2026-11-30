
"use strict";

const express = require("express");
const bcrypt = require("bcryptjs");

const pool = require("../config/database");
const { authenticateToken } = require("../middleware/auth");
const { requireAdmin } = require("../middleware/admin");

const router = express.Router();

router.use(authenticateToken, requireAdmin);

const DEFAULTS = {
  company: {
    name: "Rubalia Network",
    email: "",
    phone: "",
    country: "Bangladesh",
    currency: "BDT",
    address: "",
    description: ""
  },

  website: {
    title: "Rubalia Network",
    tagline: "",
    language: "English",
    timezone: "Asia/Dhaka",
    mode: "Online",
    footerText: "Rubalia Network",
    bannerEnabled: true,
    contactEnabled: true
  },

  notifications: {
    newUsers: true,
    applications: true,
    orders: true,
    payments: true,
    withdrawals: true,
    support: true,
    security: true
  },

  system: {
    dateFormat: "DD/MM/YYYY",
    numberFormat: "International",
    itemsPerPage: 20,
    theme: "Light",
    compactLayout: false,
    deleteConfirm: true
  }
};

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function validateObject(input, defaults, rules = {}) {
  if (!isPlainObject(input)) return null;

  const result = { ...defaults };

  for (const key of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) {
      return null;
    }

    const value = input[key];

    if (typeof defaults[key] === "boolean") {
      if (typeof value !== "boolean") return null;
      result[key] = value;
      continue;
    }

    if (typeof defaults[key] === "number") {
      if (!Number.isInteger(value)) return null;
      result[key] = value;
      continue;
    }

    if (typeof defaults[key] === "string") {
      if (typeof value !== "string") return null;
      result[key] = value.trim();
      continue;
    }
  }

  for (const [key, allowed] of Object.entries(rules)) {
    if (!allowed.includes(result[key])) return null;
  }

  return result;
}

function validateCompany(input) {
  const result = validateObject(input, DEFAULTS.company, {
    country: ["Bangladesh", "Other"],
    currency: ["BDT", "USD", "INR"]
  });

  if (!result) return null;

  if (
    result.name.length < 2 ||
    result.name.length > 150 ||
    result.email.length > 255 ||
    result.phone.length > 50 ||
    result.address.length > 1000 ||
    result.description.length > 3000
  ) return null;

  if (
    result.email &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.email)
  ) return null;

  return result;
}

function validateWebsite(input) {
  const result = validateObject(input, DEFAULTS.website, {
    language: ["English", "Bangla"],
    timezone: ["Asia/Dhaka", "UTC", "Asia/Kolkata"],
    mode: ["Online", "Maintenance"]
  });

  if (!result) return null;

  if (
    result.title.length < 2 ||
    result.title.length > 150 ||
    result.tagline.length > 250 ||
    result.footerText.length > 250
  ) return null;

  return result;
}

function validateNotifications(input) {
  return validateObject(input, DEFAULTS.notifications);
}

function validateSystem(input) {
  const result = validateObject(input, DEFAULTS.system, {
    dateFormat: ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"],
    numberFormat: ["International", "Indian"],
    theme: ["Light", "Dark"]
  });

  if (!result) return null;

  if (![10, 20, 50, 100].includes(result.itemsPerPage)) {
    return null;
  }

  return result;
}

async function ensureSettingsRow() {
  await pool.query(`
    INSERT INTO admin_settings (id)
    VALUES (1)
    ON CONFLICT (id) DO NOTHING
  `);
}

async function getSettings() {
  await ensureSettingsRow();

  const result = await pool.query(`
    SELECT company, website, notifications, system, updated_at
    FROM admin_settings
    WHERE id = 1
  `);

  const row = result.rows[0];

  return {
    company: {
      ...DEFAULTS.company,
      ...(row.company || {})
    },
    website: {
      ...DEFAULTS.website,
      ...(row.website || {})
    },
    notifications: {
      ...DEFAULTS.notifications,
      ...(row.notifications || {})
    },
    system: {
      ...DEFAULTS.system,
      ...(row.system || {})
    },
    updated_at: row.updated_at
  };
}

async function saveSection(section, value, adminId) {
  const allowed = [
    "company",
    "website",
    "notifications",
    "system"
  ];

  if (!allowed.includes(section)) {
    throw new Error("Invalid settings section.");
  }

  await ensureSettingsRow();

  const query = `
    UPDATE admin_settings
    SET ${section} = $1::jsonb,
        updated_by = $2,
        updated_at = NOW()
    WHERE id = 1
    RETURNING updated_at
  `;

  const result = await pool.query(query, [
    JSON.stringify(value),
    adminId
  ]);

  return result.rows[0];
}

/* GET /api/admin/settings */

router.get("/", async (req, res, next) => {
  try {
    const profileResult = await pool.query(
      `SELECT id, full_name, email, role, status, created_at
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [req.auth.id]
    );

    if (!profileResult.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Admin account not found."
      });
    }

    const user = profileResult.rows[0];

    if (user.role !== "admin" || user.status !== "active") {
      return res.status(403).json({
        success: false,
        message: "Admin access denied."
      });
    }

    const settings = await getSettings();

    return res.json({
      success: true,
      profile: user,
      settings
    });

  } catch (error) {
    return next(error);
  }
});

/* PUT /api/admin/settings/profile */

router.put("/profile", async (req, res, next) => {
  try {
    const fullName = typeof req.body?.fullName === "string"
      ? req.body.fullName.trim()
      : "";

    if (fullName.length < 2 || fullName.length > 120) {
      return res.status(400).json({
        success: false,
        message: "Name must be between 2 and 120 characters."
      });
    }

    const result = await pool.query(
      `UPDATE users
       SET full_name = $1,
           updated_at = NOW()
       WHERE id = $2
         AND role = 'admin'
         AND status = 'active'
       RETURNING id, full_name, email, role, status, created_at`,
      [fullName, req.auth.id]
    );

    if (!result.rowCount) {
      return res.status(403).json({
        success: false,
        message: "Admin account not found or inactive."
      });
    }

    return res.json({
      success: true,
      message: "Admin profile updated successfully.",
      profile: result.rows[0]
    });

  } catch (error) {
    return next(error);
  }
});

/* PUT /api/admin/settings/company */

router.put("/company", async (req, res, next) => {
  try {
    const company = validateCompany(req.body);

    if (!company) {
      return res.status(400).json({
        success: false,
        message: "Invalid company information."
      });
    }

    const saved = await saveSection(
      "company",
      company,
      req.auth.id
    );

    return res.json({
      success: true,
      message: "Company information saved successfully.",
      company,
      updated_at: saved.updated_at
    });

  } catch (error) {
    return next(error);
  }
});

/* PUT /api/admin/settings/website */

router.put("/website", async (req, res, next) => {
  try {
    const website = validateWebsite(req.body);

    if (!website) {
      return res.status(400).json({
        success: false,
        message: "Invalid website settings."
      });
    }

    const saved = await saveSection(
      "website",
      website,
      req.auth.id
    );

    return res.json({
      success: true,
      message: "Website settings saved successfully.",
      website,
      updated_at: saved.updated_at
    });

  } catch (error) {
    return next(error);
  }
});

/* PUT /api/admin/settings/notifications */

router.put("/notifications", async (req, res, next) => {
  try {
    const notifications = validateNotifications(req.body);

    if (!notifications) {
      return res.status(400).json({
        success: false,
        message: "Invalid notification preferences."
      });
    }

    const saved = await saveSection(
      "notifications",
      notifications,
      req.auth.id
    );

    return res.json({
      success: true,
      message: "Notification preferences saved successfully.",
      notifications,
      updated_at: saved.updated_at
    });

  } catch (error) {
    return next(error);
  }
});

/* PUT /api/admin/settings/system */

router.put("/system", async (req, res, next) => {
  try {
    const system = validateSystem(req.body);

    if (!system) {
      return res.status(400).json({
        success: false,
        message: "Invalid system preferences."
      });
    }

    const saved = await saveSection(
      "system",
      system,
      req.auth.id
    );

    return res.json({
      success: true,
      message: "System preferences saved successfully.",
      system,
      updated_at: saved.updated_at
    });

  } catch (error) {
    return next(error);
  }
});

/* POST /api/admin/settings/change-password */

router.post("/change-password", async (req, res, next) => {
  const {
    currentPassword,
    newPassword,
    confirmPassword
  } = req.body || {};

  if (
    typeof currentPassword !== "string" ||
    typeof newPassword !== "string" ||
    typeof confirmPassword !== "string"
  ) {
    return res.status(400).json({
      success: false,
      message: "All password fields are required."
    });
  }

  if (newPassword.length < 8 || newPassword.length > 72) {
    return res.status(400).json({
      success: false,
      message: "New password must be 8 to 72 characters."
    });
  }

  if (newPassword !== confirmPassword) {
    return res.status(400).json({
      success: false,
      message: "New password confirmation does not match."
    });
  }

  if (currentPassword === newPassword) {
    return res.status(400).json({
      success: false,
      message: "New password must be different from current password."
    });
  }

  let client;

  try {
    client = await pool.connect();

    await client.query("BEGIN");

    const userResult = await client.query(
      `SELECT password_hash
       FROM users
       WHERE id = $1
         AND role = 'admin'
         AND status = 'active'
       FOR UPDATE`,
      [req.auth.id]
    );

    if (!userResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message: "Active admin account not found."
      });
    }

    const valid = await bcrypt.compare(
      currentPassword,
      userResult.rows[0].password_hash
    );

    if (!valid) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "Current password is incorrect."
      });
    }

    const hash = await bcrypt.hash(newPassword, 12);

    await client.query(
      `UPDATE users
       SET password_hash = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [hash, req.auth.id]
    );

    // Revoke every other session but keep the current session.
    await client.query(
      `UPDATE user_sessions
       SET revoked_at = NOW()
       WHERE user_id = $1
         AND session_id <> $2
         AND revoked_at IS NULL`,
      [req.auth.id, req.auth.sid]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: "Password changed. Other sessions have been logged out."
    });

  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Password change rollback failed:",
          rollbackError.message
        );
      }
    }

    return next(error);

  } finally {
    if (client) client.release();
  }
});

module.exports = router;
