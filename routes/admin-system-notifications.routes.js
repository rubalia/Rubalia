
"use strict";

const express = require("express");
const pool = require("../config/database");

const { authenticateToken } = require("../middleware/auth");
const { requireAdmin } = require("../middleware/admin");
const { sendPush } = require("../services/firebase-admin");

const router = express.Router();

const AUDIENCES = {
  all: "u.status = 'active'",
  partners: "u.status = 'active' AND u.role = 'partner'",
  customers: "u.status = 'active' AND u.role = 'customer'",
  admins: "u.status = 'active' AND u.role = 'admin'"
};

const CATEGORIES = [
  "System",
  "Security",
  "Payment",
  "Order",
  "Maintenance",
  "General"
];

const PRIORITIES = [
  "Critical",
  "High",
  "Medium",
  "Low"
];

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validId(value) {
  return /^[1-9]\d*$/.test(String(value || ""));
}

function validate(body) {
  const title = clean(body?.title);
  const message = clean(body?.message);
  const category = clean(body?.category || "General");
  const priority = clean(body?.priority || "Medium");
  const audience = clean(body?.audience || "all").toLowerCase();
  const link = clean(body?.link);

  if (title.length < 2 || title.length > 100) {
    return { error: "Title must contain 2 to 100 characters." };
  }

  if (message.length < 2 || message.length > 500) {
    return { error: "Message must contain 2 to 500 characters." };
  }

  if (!CATEGORIES.includes(category)) {
    return { error: "Invalid notification category." };
  }

  if (!PRIORITIES.includes(priority)) {
    return { error: "Invalid notification priority." };
  }

  if (!AUDIENCES[audience]) {
    return { error: "Invalid notification audience." };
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
      category,
      priority,
      audience,
      link: link || null
    }
  };
}

/* =========================================
   GET ADMIN NOTIFICATION HISTORY
   GET /api/system-notifications
========================================= */

router.get(
  "/",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    try {
      const result = await pool.query(`
        SELECT
          id,
          title,
          message,
          notification_link AS link,
          audience,
          category,
          priority,
          status,
          recipient_count,
          device_count,
          success_count,
          failure_count,
          created_at,
          updated_at,
          sent_at
        FROM admin_push_messages
        ORDER BY created_at DESC
        LIMIT 200
      `);

      const stats = await pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (
            WHERE status = 'draft'
          )::int AS drafts,
          COUNT(*) FILTER (
            WHERE status = 'sent'
          )::int AS sent,
          COUNT(*) FILTER (
            WHERE priority = 'Critical'
          )::int AS critical,
          COALESCE(SUM(recipient_count), 0)::int AS recipients
        FROM admin_push_messages
      `);

      return res.json({
        success: true,
        notifications: result.rows,
        stats: stats.rows[0]
      });
    } catch (error) {
      next(error);
    }
  }
);

/* =========================================
   CREATE DRAFT
   POST /api/system-notifications
========================================= */

router.post(
  "/",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    try {
      const checked = validate(req.body);

      if (checked.error) {
        return res.status(400).json({
          success: false,
          message: checked.error
        });
      }

      const n = checked.value;

      const result = await pool.query(
        `INSERT INTO admin_push_messages (
          title,
          message,
          notification_link,
          audience,
          category,
          priority,
          status,
          created_by
        )
        VALUES ($1,$2,$3,$4,$5,$6,'draft',$7)
        RETURNING *`,
        [
          n.title,
          n.message,
          n.link,
          n.audience,
          n.category,
          n.priority,
          req.auth.id
        ]
      );

      return res.status(201).json({
        success: true,
        message: "Notification draft saved.",
        notification: result.rows[0]
      });
    } catch (error) {
      next(error);
    }
  }
);

/* =========================================
   UPDATE DRAFT
   PATCH /api/system-notifications/:id
========================================= */

router.patch(
  "/:id",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    try {
      if (!validId(req.params.id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid notification ID."
        });
      }

      const checked = validate(req.body);

      if (checked.error) {
        return res.status(400).json({
          success: false,
          message: checked.error
        });
      }

      const n = checked.value;

      const result = await pool.query(
        `UPDATE admin_push_messages
         SET
           title = $1,
           message = $2,
           notification_link = $3,
           audience = $4,
           category = $5,
           priority = $6,
           updated_at = NOW()
         WHERE id = $7
           AND status = 'draft'
         RETURNING *`,
        [
          n.title,
          n.message,
          n.link,
          n.audience,
          n.category,
          n.priority,
          req.params.id
        ]
      );

      if (!result.rowCount) {
        return res.status(404).json({
          success: false,
          message: "Draft not found or already sent."
        });
      }

      return res.json({
        success: true,
        notification: result.rows[0]
      });
    } catch (error) {
      next(error);
    }
  }
);

/* =========================================
   DELETE NOTIFICATION HISTORY ITEM
   DELETE /api/system-notifications/:id
========================================= */

router.delete(
  "/:id",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    try {
      if (!validId(req.params.id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid notification ID."
        });
      }

      const result = await pool.query(
        `DELETE FROM admin_push_messages
         WHERE id = $1
         RETURNING id`,
        [req.params.id]
      );

      if (!result.rowCount) {
        return res.status(404).json({
          success: false,
          message: "Notification not found."
        });
      }

      return res.json({
        success: true,
        message: "Notification history item deleted."
      });
    } catch (error) {
      next(error);
    }
  }
);

/* =========================================
   SEND SAVED NOTIFICATION
   POST /api/system-notifications/:id/send
========================================= */

router.post(
  "/:id/send",
  authenticateToken,
  requireAdmin,
  async (req, res, next) => {
    const client = await pool.connect();

    let notification;

    try {
      if (!validId(req.params.id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid notification ID."
        });
      }

      const saved = await client.query(
        `SELECT *
         FROM admin_push_messages
         WHERE id = $1`,
        [req.params.id]
      );

      if (!saved.rowCount) {
        return res.status(404).json({
          success: false,
          message: "Notification not found."
        });
      }

      notification = saved.rows[0];

      if (notification.status !== "draft") {
        return res.status(409).json({
          success: false,
          message: "Only draft notifications can be sent."
        });
      }

      const audienceCondition = AUDIENCES[notification.audience];

      if (!audienceCondition) {
        return res.status(400).json({
          success: false,
          message: "Invalid saved audience."
        });
      }

      await client.query("BEGIN");

      const inserted = await client.query(
        `INSERT INTO notifications (
          user_id,
          title,
          message,
          notification_type,
          priority
        )
        SELECT
          u.id,
          $1,
          $2,
          $3,
          $4
        FROM users u
        WHERE ${audienceCondition}
        RETURNING user_id`,
        [
          notification.title,
          notification.message,
          notification.category.toLowerCase(),
          notification.priority
        ]
      );

      const devices = await client.query(
        `SELECT d.token
         FROM push_devices d
         INNER JOIN users u ON u.id = d.user_id
         WHERE ${audienceCondition}`
      );

      const tokens = devices.rows.map(row => row.token);

      await client.query("COMMIT");

      let pushResult = {
        successCount: 0,
        failureCount: 0,
        invalidTokens: []
      };

      let pushError = null;

      if (tokens.length) {
        try {
          pushResult = await sendPush(tokens, {
            title: notification.title,
            message: notification.message,
            link: notification.notification_link
          });

          if (pushResult.invalidTokens?.length) {
            await pool.query(
              `DELETE FROM push_devices
               WHERE token = ANY($1::text[])`,
              [pushResult.invalidTokens]
            );
          }
        } catch (error) {
          pushError = error.message;
          pushResult.failureCount = tokens.length;
        }
      }

      const finalStatus = pushError ? "failed" : "sent";

      await pool.query(
        `UPDATE admin_push_messages
         SET
           status = $1,
           recipient_count = $2,
           device_count = $3,
           success_count = $4,
           failure_count = $5,
           sent_at = NOW(),
           updated_at = NOW()
         WHERE id = $6`,
        [
          finalStatus,
          inserted.rowCount,
          tokens.length,
          pushResult.successCount || 0,
          pushResult.failureCount || 0,
          req.params.id
        ]
      );

      return res.status(201).json({
        success: true,
        message: pushError
          ? "In-app notifications saved. Push delivery failed."
          : "Notification broadcast completed.",
        result: {
          recipient_count: inserted.rowCount,
          total_devices: tokens.length,
          sent: pushResult.successCount || 0,
          failed: pushResult.failureCount || 0
        },
        pushError
      });

    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      next(error);
    } finally {
      client.release();
    }
  }
);

module.exports = router;
