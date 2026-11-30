"use strict";

const express = require("express");
const rateLimit = require("express-rate-limit");
const pool = require("../config/database");
const { authenticateToken } = require("../middleware/auth");

const router = express.Router();

const CATEGORIES = ["Account", "Orders", "Partners", "System"];

const testEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many test emails. Please try again later."
  }
});

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validId(value) {
  return /^[1-9]\d*$/.test(String(value || ""));
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
}

function requireMainAdmin(req, res, next) {
  if (
    !req.auth ||
    !req.auth.id ||
    String(req.auth.role || "").toLowerCase() !== "admin"
  ) {
    return res.status(403).json({
      success: false,
      message: "Main Admin access required."
    });
  }

  next();
}

router.use(authenticateToken, requireMainAdmin);

function getProviderStatus() {
  return Boolean(
    process.env.RESEND_API_KEY &&
    process.env.EMAIL_FROM
  );
}

function getFromAddress(senderName) {
  const email = clean(process.env.EMAIL_FROM);

  if (!email) return "";

  const safeName = clean(senderName || "Rubalia Network")
    .replace(/[\r\n"]/g, "");

  return `${safeName} <${email}>`;
}

async function writeLog({
  recipient,
  subject,
  templateId = null,
  templateName = null,
  status,
  providerMessageId = null,
  errorMessage = null,
  adminId
}) {
  await pool.query(
    `INSERT INTO email_delivery_logs (
      recipient,
      subject,
      template_id,
      template_name,
      provider,
      provider_message_id,
      status,
      error_message,
      sent_by
    )
    VALUES ($1,$2,$3,$4,'Resend',$5,$6,$7,$8)`,
    [
      recipient,
      subject,
      templateId,
      templateName,
      providerMessageId,
      status,
      errorMessage,
      adminId
    ]
  );
}

async function sendWithResend({
  to,
  subject,
  text,
  senderName,
  replyTo
}) {
  if (!getProviderStatus()) {
    throw new Error(
      "Resend is not configured. Set RESEND_API_KEY and EMAIL_FROM on the backend."
    );
  }

  const payload = {
    from: getFromAddress(senderName),
    to: [to],
    subject,
    text
  };

  if (replyTo) {
    payload.reply_to = replyTo;
  }

  const response = await fetch(
    "https://api.resend.com/emails",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      clean(data.message || data.error) ||
      `Resend request failed with status ${response.status}.`
    );
  }

  if (!data.id) {
    throw new Error("Resend did not return an email message ID.");
  }

  return data;
}

/* =========================================
   GET COMPLETE EMAIL MANAGEMENT DATA
   GET /api/email-management
========================================= */

router.get("/", async (req, res, next) => {
  try {
    const [
      templates,
      settings,
      preferences,
      logs,
      stats
    ] = await Promise.all([
      pool.query(`
        SELECT
          id,
          name,
          category,
          subject,
          body,
          is_active,
          created_at,
          updated_at
        FROM email_templates
        ORDER BY created_at DESC
      `),

      pool.query(`
        SELECT
          sender_name,
          reply_to,
          environment,
          daily_limit,
          updated_at
        FROM email_management_settings
        WHERE id = 1
      `),

      pool.query(`
        SELECT
          welcome_email,
          email_verification,
          password_reset,
          order_confirmation,
          order_status_update,
          partner_application_status,
          new_announcement,
          updated_at
        FROM email_notification_preferences
        WHERE id = 1
      `),

      pool.query(`
        SELECT
          id,
          recipient,
          subject,
          template_id,
          template_name,
          provider,
          provider_message_id,
          status,
          error_message,
          created_at
        FROM email_delivery_logs
        ORDER BY created_at DESC
        LIMIT 100
      `),

      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (
            WHERE status = 'accepted'
          )::int AS accepted,
          COUNT(*) FILTER (
            WHERE status = 'failed'
          )::int AS failed
        FROM email_delivery_logs
      `)
    ]);

    const senderEmail = clean(process.env.EMAIL_FROM);
    const providerConfigured = getProviderStatus();

    return res.json({
      success: true,

      provider: {
        name: "Resend",
        configured: providerConfigured,
        connected: providerConfigured,
        sender_email: senderEmail || null
      },

      sender_email: senderEmail || "",

      templates: templates.rows,

      configuration: {
        ...(settings.rows[0] || {}),
        sender_email: senderEmail || "",
        provider: "Resend"
      },

      preferences: preferences.rows[0] || {},

      logs: logs.rows,

      stats: {
        template_count: templates.rowCount,
        templates: templates.rowCount,
        total: stats.rows[0].total,
        accepted: stats.rows[0].accepted,
        sent: stats.rows[0].accepted,
        failed: stats.rows[0].failed
      }
    });

  } catch (error) {
    next(error);
  }
});

/* =========================================
   CREATE EMAIL TEMPLATE
   POST /api/email-management/templates
========================================= */

router.post("/templates", async (req, res, next) => {
  try {
    const name = clean(req.body?.name);
    const category = clean(req.body?.category);
    const subject = clean(req.body?.subject);
    const body = clean(req.body?.body);

    if (name.length < 2 || name.length > 120) {
      return res.status(400).json({
        success: false,
        message: "Template name must contain 2 to 120 characters."
      });
    }

    if (!CATEGORIES.includes(category)) {
      return res.status(400).json({
        success: false,
        message: "Invalid template category."
      });
    }

    if (subject.length < 2 || subject.length > 255) {
      return res.status(400).json({
        success: false,
        message: "Subject must contain 2 to 255 characters."
      });
    }

    if (body.length < 2 || body.length > 20000) {
      return res.status(400).json({
        success: false,
        message: "Email body must contain 2 to 20000 characters."
      });
    }

    const result = await pool.query(
      `INSERT INTO email_templates (
        name,
        category,
        subject,
        body,
        created_by
      )
      VALUES ($1,$2,$3,$4,$5)
      RETURNING *`,
      [
        name,
        category,
        subject,
        body,
        req.auth.id
      ]
    );

    return res.status(201).json({
      success: true,
      message: "Email template created.",
      template: result.rows[0]
    });

  } catch (error) {
    next(error);
  }
});

/* =========================================
   UPDATE EMAIL TEMPLATE
   PATCH /api/email-management/templates/:id
========================================= */

router.patch("/templates/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid template ID."
      });
    }

    const name = clean(req.body?.name);
    const category = clean(req.body?.category);
    const subject = clean(req.body?.subject);
    const body = clean(req.body?.body);

    if (
      name.length < 2 ||
      name.length > 120 ||
      !CATEGORIES.includes(category) ||
      subject.length < 2 ||
      subject.length > 255 ||
      body.length < 2 ||
      body.length > 20000
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid template details."
      });
    }

    const result = await pool.query(
      `UPDATE email_templates
       SET
         name = $1,
         category = $2,
         subject = $3,
         body = $4,
         updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [
        name,
        category,
        subject,
        body,
        req.params.id
      ]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Email template not found."
      });
    }

    return res.json({
      success: true,
      message: "Email template updated.",
      template: result.rows[0]
    });

  } catch (error) {
    next(error);
  }
});

/* =========================================
   DELETE EMAIL TEMPLATE
   DELETE /api/email-management/templates/:id
========================================= */

router.delete("/templates/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid template ID."
      });
    }

    const result = await pool.query(
      `DELETE FROM email_templates
       WHERE id = $1
       RETURNING id`,
      [req.params.id]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Email template not found."
      });
    }

    return res.json({
      success: true,
      message: "Email template deleted."
    });

  } catch (error) {
    next(error);
  }
});

/* =========================================
   SAVE EMAIL CONFIGURATION
   PATCH /api/email-management/configuration
========================================= */

router.patch("/configuration", async (req, res, next) => {
  try {
    const senderName = clean(req.body?.sender_name);
    const replyTo = clean(req.body?.reply_to);
    const environment = clean(req.body?.environment);
    const dailyLimit = Number(req.body?.daily_limit);

    if (senderName.length < 2 || senderName.length > 120) {
      return res.status(400).json({
        success: false,
        message: "Sender name must contain 2 to 120 characters."
      });
    }

    if (replyTo && !validEmail(replyTo)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Reply-To email address."
      });
    }

    if (!["Development", "Staging", "Production"].includes(environment)) {
      return res.status(400).json({
        success: false,
        message: "Invalid environment."
      });
    }

    if (
      !Number.isInteger(dailyLimit) ||
      dailyLimit < 0 ||
      dailyLimit > 100000
    ) {
      return res.status(400).json({
        success: false,
        message: "Daily limit must be between 0 and 100000."
      });
    }

    const result = await pool.query(
      `UPDATE email_management_settings
       SET
         sender_name = $1,
         reply_to = $2,
         environment = $3,
         daily_limit = $4,
         updated_by = $5,
         updated_at = NOW()
       WHERE id = 1
       RETURNING
         sender_name,
         reply_to,
         environment,
         daily_limit,
         updated_at`,
      [
        senderName,
        replyTo || null,
        environment,
        dailyLimit,
        req.auth.id
      ]
    );

    if (!result.rowCount) {
      return res.status(500).json({
        success: false,
        message: "Email settings row is missing. Run the email management migration."
      });
    }

    return res.json({
      success: true,
      message: "Email configuration saved.",
      configuration: {
        ...result.rows[0],
        sender_email: clean(process.env.EMAIL_FROM),
        provider: "Resend"
      }
    });

  } catch (error) {
    next(error);
  }
});

/* =========================================
   SAVE NOTIFICATION PREFERENCES
   PATCH /api/email-management/preferences
========================================= */

router.patch("/preferences", async (req, res, next) => {
  try {
    const keys = [
      "welcome_email",
      "email_verification",
      "password_reset",
      "order_confirmation",
      "order_status_update",
      "partner_application_status",
      "new_announcement"
    ];

    for (const key of keys) {
      if (typeof req.body?.[key] !== "boolean") {
        return res.status(400).json({
          success: false,
          message: `Invalid preference: ${key}`
        });
      }
    }

    const values = keys.map(key => req.body[key]);

    const result = await pool.query(
      `UPDATE email_notification_preferences
       SET
         welcome_email = $1,
         email_verification = $2,
         password_reset = $3,
         order_confirmation = $4,
         order_status_update = $5,
         partner_application_status = $6,
         new_announcement = $7,
         updated_by = $8,
         updated_at = NOW()
       WHERE id = 1
       RETURNING *`,
      [...values, req.auth.id]
    );

    if (!result.rowCount) {
      return res.status(500).json({
        success: false,
        message: "Email preference row is missing. Run the email management migration."
      });
    }

    return res.json({
      success: true,
      message: "Email notification preferences saved.",
      preferences: result.rows[0]
    });

  } catch (error) {
    next(error);
  }
});

/* =========================================
   SEND TEST EMAIL
   POST /api/email-management/test
========================================= */

router.post("/test", testEmailLimiter, async (req, res) => {
  const recipient = clean(req.body?.recipient);
  const templateId = req.body?.template_id;
  let subject = clean(req.body?.subject);
  let template = null;

  if (!validEmail(recipient)) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid recipient email address."
    });
  }

  if (!validId(templateId)) {
    return res.status(400).json({
      success: false,
      message: "Select a valid email template."
    });
  }

  try {
    const templateResult = await pool.query(
      `SELECT id, name, subject, body
       FROM email_templates
       WHERE id = $1
         AND is_active = TRUE`,
      [templateId]
    );

    if (!templateResult.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Email template not found or inactive."
      });
    }

    template = templateResult.rows[0];

    if (!subject) {
      subject = template.subject;
    }

    if (subject.length > 255) {
      return res.status(400).json({
        success: false,
        message: "Subject is too long."
      });
    }

    const settingsResult = await pool.query(
      `SELECT sender_name, reply_to, daily_limit
       FROM email_management_settings
       WHERE id = 1`
    );

    const settings = settingsResult.rows[0];

    if (!settings) {
      throw new Error("Email settings are missing. Run the email management migration.");
    }

    if (!getProviderStatus()) {
      throw new Error(
        "Resend is not configured. Add RESEND_API_KEY and EMAIL_FROM to Render Environment Variables."
      );
    }

    if (Number(settings.daily_limit) === 0) {
      throw new Error("Email sending is disabled by the daily limit setting.");
    }

    const todayCount = await pool.query(`
      SELECT COUNT(*)::int AS total
      FROM email_delivery_logs
      WHERE status = 'accepted'
        AND created_at >= date_trunc('day', NOW())
    `);

    if (todayCount.rows[0].total >= Number(settings.daily_limit)) {
      throw new Error("The configured daily email limit has been reached.");
    }

    const messageText = template.body
      .replace(/\{\{name\}\}/g, "Rubalia Test User")
      .replace(/\{\{email\}\}/g, recipient)
      .replace(/\{\{order_id\}\}/g, "TEST-ORDER");

    const sent = await sendWithResend({
      to: recipient,
      subject,
      text: messageText,
      senderName: settings.sender_name,
      replyTo: settings.reply_to
    });

    await writeLog({
      recipient,
      subject,
      templateId: template.id,
      templateName: template.name,
      status: "accepted",
      providerMessageId: sent.id,
      adminId: req.auth.id
    });

    return res.status(201).json({
      success: true,
      message: "Resend accepted the test email request.",
      provider_message_id: sent.id
    });

  } catch (error) {
    console.error("Test email failed:", error.message);

    await writeLog({
      recipient,
      subject: subject || "Test Email",
      templateId: template?.id || null,
      templateName: template?.name || null,
      status: "failed",
      errorMessage: clean(error.message).slice(0, 2000),
      adminId: req.auth.id
    }).catch(logError => {
      console.error("Email failure log could not be saved:", logError.message);
    });

    return res.status(502).json({
      success: false,
      message: error.message || "Email could not be sent."
    });
  }
});

/* =========================================
   GET EMAIL DELIVERY LOGS
   GET /api/email-management/logs
========================================= */

router.get("/logs", async (req, res, next) => {
  try {
    const status = clean(req.query.status).toLowerCase();
    const search = clean(req.query.search).slice(0, 150);

    if (status && !["accepted", "failed"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid log status."
      });
    }

    const values = [];
    const conditions = [];

    if (status) {
      values.push(status);
      conditions.push(`status = $${values.length}`);
    }

    if (search) {
      values.push(`%${search}%`);
      conditions.push(
        `(recipient ILIKE $${values.length}
          OR subject ILIKE $${values.length}
          OR COALESCE(template_name,'') ILIKE $${values.length})`
      );
    }

    const where = conditions.length
      ? `WHERE ${conditions.join(" AND ")}`
      : "";

    const result = await pool.query(
      `SELECT
         id,
         recipient,
         subject,
         template_id,
         template_name,
         provider,
         provider_message_id,
         status,
         error_message,
         created_at
       FROM email_delivery_logs
       ${where}
       ORDER BY created_at DESC
       LIMIT 200`,
      values
    );

    return res.json({
      success: true,
      logs: result.rows
    });

  } catch (error) {
    next(error);
  }
});

module.exports = router;
