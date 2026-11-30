
"use strict";

const express = require("express");
const crypto = require("crypto");

const pool = require("../config/database");
const { authenticateToken } = require("../middleware/auth");
const { sendAdminPush } = require("../services/admin-push");

const router = express.Router();

const MAX_MESSAGE_LENGTH = 5000;

// =====================================================
// RUBALIA NETWORK - LIVE CUSTOMER SUPPORT
// =====================================================

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validId(value) {
  return /^[1-9]\d*$/.test(String(value || "").trim());
}

function sendError(res, status, message) {
  return res.status(status).json({
    success: false,
    message
  });
}

function isMainAdmin(req) {
  return String(req.auth?.role || "").toLowerCase() === "admin";
}

function makeChatReference() {
  return (
    "RBL-CHAT-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    crypto.randomBytes(3).toString("hex").toUpperCase()
  );
}

function validateMessage(value) {
  const message = cleanText(value);

  if (!message || message.length > MAX_MESSAGE_LENGTH) {
    return null;
  }

  return message;
}

router.use(authenticateToken);

// =====================================================
// MODERATOR PERMISSION CHECK
// =====================================================

async function getModerator(req) {
  const result = await pool.query(
    `SELECT
       m.user_id,
       m.permissions,
       m.status AS moderator_status,
       u.status AS user_status,
       u.role AS user_role
     FROM moderators m
     INNER JOIN users u ON u.id = m.user_id
     WHERE m.user_id = $1
     LIMIT 1`,
    [req.auth.id]
  );

  if (!result.rowCount) return null;

  return result.rows[0];
}

function requireSupportPermission(action) {
  return async (req, res, next) => {
    try {
      if (isMainAdmin(req)) return next();

      if (String(req.auth?.role || "").toLowerCase() !== "moderator") {
        return sendError(res, 403, "Support staff access required.");
      }

      const moderator = await getModerator(req);

      if (
        !moderator ||
        moderator.moderator_status !== "active" ||
        moderator.user_status !== "active" ||
        moderator.user_role !== "moderator"
      ) {
        return sendError(res, 403, "Moderator account is inactive.");
      }

      const permissions = moderator.permissions || {};
      const support = permissions.Support || {};

      if (support[action] !== true) {
        return sendError(
          res,
          403,
          "You do not have permission to perform this Support action."
        );
      }

      req.supportPermissions = support;
      next();

    } catch (error) {
      next(error);
    }
  };
}

function requireMainAdmin(req, res, next) {
  if (!isMainAdmin(req)) {
    return sendError(res, 403, "Only Main Admin can perform this action.");
  }

  next();
}

// =====================================================
// SHARED HELPERS
// =====================================================

async function getChatMessages(chatId) {
  const result = await pool.query(
    `SELECT
       m.id,
       m.sender_id,
       m.sender_role,
       m.message,
       m.created_at,
       u.full_name AS sender_name
     FROM live_support_messages m
     LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.chat_id = $1
     ORDER BY m.created_at ASC, m.id ASC`,
    [chatId]
  );

  return result.rows;
}

async function getStaffChat(chatId, staffId, admin = false) {
  const values = [chatId];
  let condition = "";

  if (!admin) {
    values.push(staffId);
    condition = "AND c.assigned_staff_id = $2";
  }

  const result = await pool.query(
    `SELECT
       c.*,
       u.full_name AS member_name,
       u.email AS member_email,
       s.full_name AS staff_name
     FROM live_support_chats c
     INNER JOIN users u ON u.id = c.user_id
     LEFT JOIN users s ON s.id = c.assigned_staff_id
     WHERE c.id = $1
     ${condition}
     LIMIT 1`,
    values
  );

  return result.rows[0] || null;
}

async function getQueuePosition(chatId) {
  const result = await pool.query(
    `SELECT
       q.queue_number,
       (
         SELECT COUNT(*)::INT
         FROM live_support_queue q2
         WHERE q2.queue_number <= q.queue_number
       ) AS queue_position
     FROM live_support_queue q
     WHERE q.chat_id = $1`,
    [chatId]
  );

  if (!result.rowCount) return null;

  return {
    serial_number: result.rows[0].queue_number,
    queue_position: result.rows[0].queue_position
  };
}

// =====================================================
// MEMBER: GET CURRENT WAITING / ACTIVE CHAT
// GET /api/support/chat
// =====================================================

router.get("/chat", async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT
         c.id,
         c.chat_reference,
         c.status,
         c.queue_number,
         c.assigned_staff_id,
         c.assigned_at,
         c.started_at,
         c.last_message_at,
         c.created_at,
         CASE
           WHEN c.status = 'waiting' THEN (
             SELECT COUNT(*)::INT
             FROM live_support_queue q
             WHERE q.queue_number <= c.queue_number
           )
           ELSE NULL
         END AS queue_position
       FROM live_support_chats c
       WHERE c.user_id = $1
         AND c.status IN ('waiting', 'active')
       ORDER BY c.created_at DESC
       LIMIT 1`,
      [req.auth.id]
    );

    return res.json({
      success: true,
      chat: result.rows[0] || null
    });

  } catch (error) {
    next(error);
  }
});

// =====================================================
// MEMBER: START NEW CHAT
// POST /api/support/chat
// =====================================================

router.post("/chat", async (req, res, next) => {
  const message = validateMessage(req.body?.message);

  if (!message) {
    return sendError(
      res,
      400,
      "Message must be between 1 and 5000 characters."
    );
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const userResult = await client.query(
      `SELECT id, role, status
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [req.auth.id]
    );

    if (!userResult.rowCount) {
      await client.query("ROLLBACK");
      return sendError(res, 404, "Member account not found.");
    }

    if (userResult.rows[0].status !== "active") {
      await client.query("ROLLBACK");
      return sendError(res, 403, "Your account is inactive.");
    }

    const existing = await client.query(
      `SELECT id, chat_reference, status, queue_number
       FROM live_support_chats
       WHERE user_id = $1
         AND status IN ('waiting', 'active')
       LIMIT 1
       FOR UPDATE`,
      [req.auth.id]
    );

    if (existing.rowCount) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "You already have an active support chat.",
        chat: existing.rows[0]
      });
    }

    const reference = makeChatReference();

    const chatResult = await client.query(
      `INSERT INTO live_support_chats (
         chat_reference,
         user_id,
         status,
         last_message_at,
         created_at,
         updated_at
       )
       VALUES ($1, $2, 'waiting', NOW(), NOW(), NOW())
       RETURNING
         id,
         chat_reference,
         status,
         queue_number,
         created_at`,
      [reference, req.auth.id]
    );

    const chat = chatResult.rows[0];

    await client.query(
      `INSERT INTO live_support_queue (
         chat_id,
         queue_number,
         enqueued_at
       )
       VALUES ($1, $2, NOW())`,
      [chat.id, chat.queue_number]
    );

    const firstMessage = await client.query(
      `INSERT INTO live_support_messages (
         chat_id,
         sender_id,
         sender_role,
         message
       )
       VALUES ($1, $2, 'member', $3)
       RETURNING id, sender_role, message, created_at`,
      [chat.id, req.auth.id, message]
    );

    const queue = await getQueuePosition(chat.id);

    await client.query("COMMIT");

    sendAdminPush("new_message", {
      reference: chat.chat_reference,
      message: "A member is waiting for Live Customer Support."
    }).catch(error => {
      console.error("Live Support Admin push failed:", error.message);
    });

    return res.status(201).json({
      success: true,
      message: "Your support request has been added to the queue.",
      chat: {
        ...chat,
        serial_number: queue?.serial_number || chat.queue_number,
        queue_position: queue?.queue_position || 1
      },
      first_message: firstMessage.rows[0]
    });

  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}

    if (error.code === "23505") {
      return sendError(res, 409, "An active support chat already exists.");
    }

    next(error);

  } finally {
    client.release();
  }
});

// =====================================================
// MEMBER: GET OWN CHAT MESSAGES
// GET /api/support/chat/:id/messages
// =====================================================

router.get("/chat/:id/messages", async (req, res, next) => {
  if (!validId(req.params.id)) {
    return sendError(res, 400, "Invalid chat ID.");
  }

  try {
    const chatResult = await pool.query(
      `SELECT
         id,
         chat_reference,
         status,
         queue_number,
         assigned_staff_id,
         created_at,
         updated_at,
         closed_at
       FROM live_support_chats
       WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.auth.id]
    );

    if (!chatResult.rowCount) {
      return sendError(res, 404, "Support chat not found.");
    }

    const messages = await getChatMessages(req.params.id);

    return res.json({
      success: true,
      chat: chatResult.rows[0],
      messages
    });

  } catch (error) {
    next(error);
  }
});

// =====================================================
// MEMBER: SEND MESSAGE
// POST /api/support/chat/:id/messages
// =====================================================

router.post("/chat/:id/messages", async (req, res, next) => {
  if (!validId(req.params.id)) {
    return sendError(res, 400, "Invalid chat ID.");
  }

  const message = validateMessage(req.body?.message);

  if (!message) {
    return sendError(
      res,
      400,
      "Message must be between 1 and 5000 characters."
    );
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const chatResult = await client.query(
      `SELECT id, status
       FROM live_support_chats
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [req.params.id, req.auth.id]
    );

    if (!chatResult.rowCount) {
      await client.query("ROLLBACK");
      return sendError(res, 404, "Support chat not found.");
    }

    const chat = chatResult.rows[0];

    if (chat.status === "closed") {
      await client.query("ROLLBACK");

      return sendError(
        res,
        409,
        "This support chat is closed. Start a new chat for further help."
      );
    }

    const inserted = await client.query(
      `INSERT INTO live_support_messages (
         chat_id,
         sender_id,
         sender_role,
         message
       )
       VALUES ($1, $2, 'member', $3)
       RETURNING id, sender_role, message, created_at`,
      [chat.id, req.auth.id, message]
    );

    await client.query(
      `UPDATE live_support_chats
       SET last_message_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [chat.id]
    );

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Message sent.",
      reply: inserted.rows[0]
    });

  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}

    next(error);

  } finally {
    client.release();
  }
});

// =====================================================
// STAFF: GET WAITING QUEUE
// GET /api/support/staff/queue
// =====================================================

router.get(
  "/staff/queue",
  requireSupportPermission("view"),
  async (req, res, next) => {
    try {
      const result = await pool.query(
        `SELECT
           c.id,
           c.chat_reference,
           c.user_id,
           c.queue_number,
           c.status,
           c.created_at,
           c.last_message_at,
           u.full_name AS member_name,
           u.email AS member_email,
           (
             SELECT m.message
             FROM live_support_messages m
             WHERE m.chat_id = c.id
             ORDER BY m.created_at DESC, m.id DESC
             LIMIT 1
           ) AS last_message,
           (
             SELECT COUNT(*)::INT
             FROM live_support_queue q2
             WHERE q2.queue_number <= c.queue_number
           ) AS queue_position
         FROM live_support_queue q
         INNER JOIN live_support_chats c ON c.id = q.chat_id
         INNER JOIN users u ON u.id = c.user_id
         WHERE c.status = 'waiting'
         ORDER BY q.queue_number ASC
         LIMIT 200`
      );

      return res.json({
        success: true,
        count: result.rows.length,
        queue: result.rows
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// STAFF: GET ACTIVE CHATS
// GET /api/support/staff/chats
// Admin sees all active chats.
// Moderator sees assigned chats only.
// =====================================================

router.get(
  "/staff/chats",
  requireSupportPermission("view"),
  async (req, res, next) => {
    try {
      const values = [];
      let condition = "c.status = 'active'";

      if (!isMainAdmin(req)) {
        values.push(req.auth.id);
        condition += " AND c.assigned_staff_id = $1";
      }

      const result = await pool.query(
        `SELECT
           c.id,
           c.chat_reference,
           c.user_id,
           c.status,
           c.assigned_staff_id,
           c.assigned_at,
           c.started_at,
           c.last_message_at,
           c.created_at,
           u.full_name AS member_name,
           u.email AS member_email,
           s.full_name AS staff_name,
           (
             SELECT m.message
             FROM live_support_messages m
             WHERE m.chat_id = c.id
             ORDER BY m.created_at DESC, m.id DESC
             LIMIT 1
           ) AS last_message
         FROM live_support_chats c
         INNER JOIN users u ON u.id = c.user_id
         LEFT JOIN users s ON s.id = c.assigned_staff_id
         WHERE ${condition}
         ORDER BY c.last_message_at DESC
         LIMIT 200`,
        values
      );

      return res.json({
        success: true,
        count: result.rows.length,
        chats: result.rows
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// STAFF: GET A SPECIFIC ASSIGNED CHAT AND MESSAGES
// GET /api/support/staff/chats/:id
// =====================================================

router.get(
  "/staff/chats/:id",
  requireSupportPermission("view"),
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    try {
      const chat = await getStaffChat(
        req.params.id,
        req.auth.id,
        isMainAdmin(req)
      );

      if (!chat) {
        return sendError(
          res,
          404,
          "Chat not found or not assigned to you."
        );
      }

      const messages = await getChatMessages(req.params.id);

      return res.json({
        success: true,
        chat,
        messages
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// STAFF: CLAIM NEXT WAITING CHAT
// POST /api/support/staff/claim-next
// =====================================================

router.post(
  "/staff/claim-next",
  requireSupportPermission("edit"),
  async (req, res, next) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const staffResult = await client.query(
        `SELECT id, role, status
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [req.auth.id]
      );

      if (!staffResult.rowCount || staffResult.rows[0].status !== "active") {
        await client.query("ROLLBACK");
        return sendError(res, 403, "Staff account is inactive.");
      }

      const busy = await client.query(
        `SELECT id, chat_reference
         FROM live_support_chats
         WHERE assigned_staff_id = $1
           AND status = 'active'
         LIMIT 1`,
        [req.auth.id]
      );

      if (busy.rowCount) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: "You already have an active chat.",
          active_chat: busy.rows[0]
        });
      }

      const nextChat = await client.query(
        `SELECT c.id
         FROM live_support_queue q
         INNER JOIN live_support_chats c ON c.id = q.chat_id
         WHERE c.status = 'waiting'
         ORDER BY q.queue_number ASC
         LIMIT 1
         FOR UPDATE OF c SKIP LOCKED`
      );

      if (!nextChat.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "No waiting conversation is available.");
      }

      const chatId = nextChat.rows[0].id;

      const updated = await client.query(
        `UPDATE live_support_chats
         SET status = 'active',
             assigned_staff_id = $1,
             assigned_at = NOW(),
             started_at = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND status = 'waiting'
         RETURNING *`,
        [req.auth.id, chatId]
      );

      if (!updated.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 409, "This chat has already been claimed.");
      }

      await client.query(
        `DELETE FROM live_support_queue WHERE chat_id = $1`,
        [chatId]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Support chat assigned successfully.",
        chat: updated.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      if (error.code === "23505") {
        return sendError(res, 409, "You already have an active chat.");
      }

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// STAFF: CLAIM A SPECIFIC WAITING CHAT
// POST /api/support/staff/chats/:id/claim
// =====================================================

router.post(
  "/staff/chats/:id/claim",
  requireSupportPermission("edit"),
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(
        `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
        [req.auth.id]
      );

      const busy = await client.query(
        `SELECT id
         FROM live_support_chats
         WHERE assigned_staff_id = $1 AND status = 'active'
         LIMIT 1`,
        [req.auth.id]
      );

      if (busy.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 409, "You already have an active chat.");
      }

      const chatResult = await client.query(
        `SELECT id, status
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Support chat not found.");
      }

      if (chatResult.rows[0].status !== "waiting") {
        await client.query("ROLLBACK");
        return sendError(res, 409, "This chat is no longer waiting.");
      }

      const updated = await client.query(
        `UPDATE live_support_chats
         SET status = 'active',
             assigned_staff_id = $1,
             assigned_at = NOW(),
             started_at = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND status = 'waiting'
         RETURNING *`,
        [req.auth.id, req.params.id]
      );

      await client.query(
        `DELETE FROM live_support_queue WHERE chat_id = $1`,
        [req.params.id]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Chat claimed successfully.",
        chat: updated.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      if (error.code === "23505") {
        return sendError(res, 409, "You already have an active chat.");
      }

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// STAFF: SEND REPLY
// POST /api/support/staff/chats/:id/messages
// =====================================================

router.post(
  "/staff/chats/:id/messages",
  requireSupportPermission("create"),
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    const message = validateMessage(req.body?.message);

    if (!message) {
      return sendError(
        res,
        400,
        "Message must be between 1 and 5000 characters."
      );
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const chatResult = await client.query(
        `SELECT id, status, assigned_staff_id
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Support chat not found.");
      }

      const chat = chatResult.rows[0];

      if (chat.status !== "active") {
        await client.query("ROLLBACK");
        return sendError(res, 409, "This chat is not active.");
      }

      if (
        !isMainAdmin(req) &&
        String(chat.assigned_staff_id) !== String(req.auth.id)
      ) {
        await client.query("ROLLBACK");
        return sendError(res, 403, "You are not assigned to this chat.");
      }

      const senderRole = isMainAdmin(req) ? "admin" : "moderator";

      const inserted = await client.query(
        `INSERT INTO live_support_messages (
           chat_id, sender_id, sender_role, message
         )
         VALUES ($1, $2, $3, $4)
         RETURNING id, sender_role, message, created_at`,
        [chat.id, req.auth.id, senderRole, message]
      );

      await client.query(
        `UPDATE live_support_chats
         SET last_message_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [chat.id]
      );

      await client.query("COMMIT");

      return res.status(201).json({
        success: true,
        message: "Support reply sent.",
        reply: inserted.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// STAFF: CLOSE ASSIGNED CHAT
// PATCH /api/support/staff/chats/:id/close
// =====================================================

router.patch(
  "/staff/chats/:id/close",
  requireSupportPermission("edit"),
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const chatResult = await client.query(
        `SELECT id, status, assigned_staff_id
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Support chat not found.");
      }

      const chat = chatResult.rows[0];

      if (chat.status === "closed") {
        await client.query("ROLLBACK");
        return sendError(res, 409, "This chat is already closed.");
      }

      if (
        !isMainAdmin(req) &&
        String(chat.assigned_staff_id) !== String(req.auth.id)
      ) {
        await client.query("ROLLBACK");
        return sendError(res, 403, "You are not assigned to this chat.");
      }

      await client.query(
        `UPDATE live_support_chats
         SET status = 'closed',
             closed_at = NOW(),
             closed_by = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [req.auth.id, chat.id]
      );

      await client.query(
        `DELETE FROM live_support_queue WHERE chat_id = $1`,
        [chat.id]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Support chat closed successfully. Messages have been preserved."
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// ADMIN: GET ALL CHATS
// GET /api/support/admin/chats
// =====================================================

router.get(
  "/admin/chats",
  requireMainAdmin,
  async (req, res, next) => {
    try {
      const status = cleanText(req.query.status).toLowerCase();
      const search = cleanText(req.query.search).slice(0, 100);

      const allowed = ["waiting", "active", "closed"];

      if (status && !allowed.includes(status)) {
        return sendError(res, 400, "Invalid chat status filter.");
      }

      const values = [];
      const conditions = [];

      if (status) {
        values.push(status);
        conditions.push(`c.status = $${values.length}`);
      }

      if (search) {
        values.push(`%${search}%`);
        const p = values.length;

        conditions.push(`(
          c.chat_reference ILIKE $${p}
          OR u.full_name ILIKE $${p}
          OR u.email ILIKE $${p}
        )`);
      }

      const where = conditions.length
        ? "WHERE " + conditions.join(" AND ")
        : "";

      const result = await pool.query(
        `SELECT
           c.id,
           c.chat_reference,
           c.user_id,
           c.status,
           c.queue_number,
           c.assigned_staff_id,
           c.assigned_at,
           c.started_at,
           c.closed_at,
           c.last_message_at,
           c.created_at,
           u.full_name AS member_name,
           u.email AS member_email,
           s.full_name AS staff_name,
           (
             SELECT COUNT(*)::INT
             FROM live_support_messages m
             WHERE m.chat_id = c.id
           ) AS message_count,
           (
             SELECT m.message
             FROM live_support_messages m
             WHERE m.chat_id = c.id
             ORDER BY m.created_at DESC, m.id DESC
             LIMIT 1
           ) AS last_message
         FROM live_support_chats c
         INNER JOIN users u ON u.id = c.user_id
         LEFT JOIN users s ON s.id = c.assigned_staff_id
         ${where}
         ORDER BY
           CASE c.status
             WHEN 'waiting' THEN 0
             WHEN 'active' THEN 1
             ELSE 2
           END,
           c.last_message_at DESC
         LIMIT 300`,
        values
      );

      return res.json({
        success: true,
        count: result.rows.length,
        chats: result.rows
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// ADMIN: GET CHAT DETAILS AND MESSAGES
// GET /api/support/admin/chats/:id
// =====================================================

router.get(
  "/admin/chats/:id",
  requireMainAdmin,
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    try {
      const chat = await getStaffChat(
        req.params.id,
        req.auth.id,
        true
      );

      if (!chat) {
        return sendError(res, 404, "Support chat not found.");
      }

      const messages = await getChatMessages(req.params.id);

      return res.json({
        success: true,
        chat,
        messages
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// ADMIN: GET SUPPORT STAFF LIST
// GET /api/support/admin/staff
// =====================================================

router.get(
  "/admin/staff",
  requireMainAdmin,
  async (req, res, next) => {
    try {
      const result = await pool.query(
        `SELECT
           u.id AS user_id,
           u.full_name AS name,
           u.email,
           u.role,
           u.status,
           m.status AS moderator_status,
           m.permissions
         FROM moderators m
         INNER JOIN users u ON u.id = m.user_id
         WHERE u.role = 'moderator'
           AND u.status = 'active'
           AND m.status = 'active'
           AND COALESCE((m.permissions->'Support'->>'view')::boolean, false) = true
         ORDER BY u.full_name ASC`
      );

      return res.json({
        success: true,
        staff: result.rows
      });

    } catch (error) {
      next(error);
    }
  }
);

// =====================================================
// ADMIN: ASSIGN CHAT TO MODERATOR
// POST /api/support/admin/chats/:id/assign
// Body: { "staff_id": 123 }
// =====================================================

router.post(
  "/admin/chats/:id/assign",
  requireMainAdmin,
  async (req, res, next) => {
    if (!validId(req.params.id) || !validId(req.body?.staff_id)) {
      return sendError(res, 400, "Invalid chat ID or staff ID.");
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const staffResult = await client.query(
        `SELECT
           u.id,
           u.role,
           u.status,
           m.status AS moderator_status,
           m.permissions
         FROM users u
         LEFT JOIN moderators m ON m.user_id = u.id
         WHERE u.id = $1
         FOR UPDATE OF u`,
        [req.body.staff_id]
      );

      if (!staffResult.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Staff account not found.");
      }

      const staff = staffResult.rows[0];

      if (staff.status !== "active") {
        await client.query("ROLLBACK");
        return sendError(res, 400, "Inactive users cannot receive support chats.");
      }

      if (staff.role !== "moderator") {
        await client.query("ROLLBACK");
        return sendError(res, 400, "Selected user is not a moderator.");
      }

      if (
        staff.moderator_status !== "active" ||
        staff.permissions?.Support?.view !== true
      ) {
        await client.query("ROLLBACK");
        return sendError(res, 403, "Moderator does not have Support access.");
      }

      const busy = await client.query(
        `SELECT id, chat_reference
         FROM live_support_chats
         WHERE assigned_staff_id = $1 AND status = 'active'
         LIMIT 1`,
        [req.body.staff_id]
      );

      if (busy.rowCount) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: "This moderator is already handling another chat.",
          active_chat: busy.rows[0]
        });
      }

      const chatResult = await client.query(
        `SELECT id, status
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Support chat not found.");
      }

      if (chatResult.rows[0].status === "closed") {
        await client.query("ROLLBACK");
        return sendError(res, 409, "Closed chats cannot be assigned.");
      }

      const updated = await client.query(
        `UPDATE live_support_chats
         SET status = 'active',
             assigned_staff_id = $1,
             assigned_at = NOW(),
             started_at = COALESCE(started_at, NOW()),
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [req.body.staff_id, req.params.id]
      );

      await client.query(
        `DELETE FROM live_support_queue WHERE chat_id = $1`,
        [req.params.id]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Chat assigned successfully.",
        chat: updated.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      if (error.code === "23505") {
        return sendError(
          res,
          409,
          "This moderator or member already has an active chat."
        );
      }

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// ADMIN: SEND REPLY TO ANY ACTIVE CHAT
// POST /api/support/admin/chats/:id/messages
// =====================================================

router.post(
  "/admin/chats/:id/messages",
  requireMainAdmin,
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    const message = validateMessage(req.body?.message);

    if (!message) {
      return sendError(
        res,
        400,
        "Message must be between 1 and 5000 characters."
      );
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const chatResult = await client.query(
        `SELECT id, status
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Support chat not found.");
      }

      if (chatResult.rows[0].status !== "active") {
        await client.query("ROLLBACK");
        return sendError(res, 409, "This chat is not active.");
      }

      const inserted = await client.query(
        `INSERT INTO live_support_messages (
           chat_id, sender_id, sender_role, message
         )
         VALUES ($1, $2, 'admin', $3)
         RETURNING id, sender_role, message, created_at`,
        [req.params.id, req.auth.id, message]
      );

      await client.query(
        `UPDATE live_support_chats
         SET last_message_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [req.params.id]
      );

      await client.query("COMMIT");

      return res.status(201).json({
        success: true,
        message: "Admin reply sent.",
        reply: inserted.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// ADMIN: CLOSE ANY CHAT
// PATCH /api/support/admin/chats/:id/close
// =====================================================

router.patch(
  "/admin/chats/:id/close",
  requireMainAdmin,
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const result = await client.query(
        `UPDATE live_support_chats
         SET status = 'closed',
             closed_at = NOW(),
             closed_by = $1,
             updated_at = NOW()
         WHERE id = $2
           AND status <> 'closed'
         RETURNING id, chat_reference, status, closed_at`,
        [req.auth.id, req.params.id]
      );

      if (!result.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          404,
          "Support chat not found or already closed."
        );
      }

      await client.query(
        `DELETE FROM live_support_queue WHERE chat_id = $1`,
        [req.params.id]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Chat closed successfully. Conversation history has been preserved.",
        chat: result.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}

      next(error);

    } finally {
      client.release();
    }
  }
);

// =====================================================
// EXPORT
// =====================================================

module.exports = router;
