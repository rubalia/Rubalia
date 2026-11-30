"use strict";

const express = require("express");
const crypto = require("crypto");

const pool = require("../config/database");
const { authenticateToken } = require("../middleware/auth");
const { sendAdminPush } = require("../services/admin-push");

const router = express.Router();

const MAX_MESSAGE_LENGTH = 5000;

// =====================================================
// RUBALIA NETWORK
// LIVE CUSTOMER SUPPORT CHAT API
//
// Member:
//   GET    /api/support/chat
//   POST   /api/support/chat
//   GET    /api/support/chat/:id/messages
//   POST   /api/support/chat/:id/messages
//
// Support Staff:
//   GET    /api/support/staff/queue
//   GET    /api/support/staff/chats
//   POST   /api/support/staff/claim-next
//   POST   /api/support/staff/chats/:id/claim
//   POST   /api/support/staff/chats/:id/messages
//   PATCH  /api/support/staff/chats/:id/close
//
// Main Admin:
//   GET    /api/support/admin/chats
//   GET    /api/support/admin/chats/:id
//   POST   /api/support/admin/chats/:id/assign
//   PATCH  /api/support/admin/chats/:id/close
//
// Existing ticket data is not deleted.
// =====================================================


// =====================================================
// COMMON HELPERS
// =====================================================

function cleanText(value) {
  return typeof value === "string"
    ? value.trim()
    : "";
}

function makeChatReference() {
  return (
    "RBL-CHAT-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    crypto.randomBytes(3).toString("hex").toUpperCase()
  );
}

function validId(value) {
  const id = String(value || "").trim();

  return /^[1-9]\d*$/.test(id);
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


// =====================================================
// AUTHENTICATION
// =====================================================

router.use(authenticateToken);


// =====================================================
// SUPPORT STAFF PERMISSION
//
// Main Admin:
//   Full access.
//
// Moderator:
//   Requires active moderator account and
//   Support permission in PostgreSQL.
//
// Support.view:
//   View queue and chats.
//
// Support.edit:
//   Claim, assign and close chats.
//
// Support.create:
//   Send staff messages.
// =====================================================

function requireSupportPermission(action) {
  return async (req, res, next) => {
    try {
      const role = String(req.auth?.role || "")
        .trim()
        .toLowerCase();

      if (role === "admin") {
        return next();
      }

      if (role !== "moderator") {
        return sendError(
          res,
          403,
          "Support staff access required."
        );
      }

      const result = await pool.query(
        `SELECT
           m.permissions,
           m.status AS moderator_status,
           u.status AS user_status,
           u.role AS user_role
         FROM moderators m
         INNER JOIN users u
           ON u.id = m.user_id
         WHERE m.user_id = $1
         LIMIT 1`,
        [req.auth.id]
      );

      if (!result.rowCount) {
        return sendError(
          res,
          403,
          "Moderator account not found."
        );
      }

      const moderator = result.rows[0];

      if (
        moderator.moderator_status !== "active" ||
        moderator.user_status !== "active" ||
        moderator.user_role !== "moderator"
      ) {
        return sendError(
          res,
          403,
          "Moderator account is inactive."
        );
      }

      const permissions = moderator.permissions || {};
      const supportPermissions = permissions.Support || {};

      if (supportPermissions[action] !== true) {
        return sendError(
          res,
          403,
          "You do not have permission to perform this Support action."
        );
      }

      return next();

    } catch (error) {
      return next(error);
    }
  };
}


// =====================================================
// MAIN ADMIN ONLY
// =====================================================

function requireMainAdmin(req, res, next) {
  if (!isMainAdmin(req)) {
    return sendError(
      res,
      403,
      "Only Main Admin can perform this action."
    );
  }

  return next();
}


// =====================================================
// MESSAGE VALIDATION
// =====================================================

function validateMessage(value) {
  const message = cleanText(value);

  if (
    message.length < 1 ||
    message.length > MAX_MESSAGE_LENGTH
  ) {
    return null;
  }

  return message;
}


// =====================================================
// QUEUE POSITION
// =====================================================

async function getQueuePosition(client, chatId) {
  const result = await client.query(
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

  if (!result.rowCount) {
    return null;
  }

  return {
    serial_number: result.rows[0].queue_number,
    queue_position: result.rows[0].queue_position
  };
}


// =====================================================
// MEMBER: GET CURRENT CHAT
//
// GET /api/support/chat
//
// Returns the member's current waiting/active chat.
// Closed chat is not returned.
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
       LIMIT 1`,
      [req.auth.id]
    );

    if (!result.rowCount) {
      return res.json({
        success: true,
        chat: null,
        message: "You do not have an active support chat."
      });
    }

    return res.json({
      success: true,
      chat: result.rows[0]
    });

  } catch (error) {
    return next(error);
  }
});


// =====================================================
// MEMBER: START LIVE CHAT
//
// POST /api/support/chat
//
// Body:
// {
//   "message": "I need help with my order."
// }
//
// One member can have only one waiting/active chat.
// Queue number is generated by PostgreSQL.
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

    // Lock the member row to prevent concurrent chat creation.
    const userResult = await client.query(
      `SELECT id, role, status
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [req.auth.id]
    );

    if (!userResult.rowCount) {
      await client.query("ROLLBACK");

      return sendError(
        res,
        404,
        "Member account not found."
      );
    }

    if (userResult.rows[0].status !== "active") {
      await client.query("ROLLBACK");

      return sendError(
        res,
        403,
        "Your account is inactive."
      );
    }

    // Check for an existing active chat.
    const existing = await client.query(
      `SELECT
         id,
         chat_reference,
         status,
         queue_number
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

    const chatReference = makeChatReference();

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
      [
        chatReference,
        req.auth.id
      ]
    );

    const chat = chatResult.rows[0];

    // Add member to persistent PostgreSQL queue.
    await client.query(
      `INSERT INTO live_support_queue (
         chat_id,
         queue_number,
         enqueued_at
       )
       VALUES ($1, $2, NOW())`,
      [
        chat.id,
        chat.queue_number
      ]
    );

    // Save first message.
    const messageResult = await client.query(
      `INSERT INTO live_support_messages (
         chat_id,
         sender_id,
         sender_role,
         message
       )
       VALUES ($1, $2, 'member', $3)
       RETURNING id, sender_role, message, created_at`,
      [
        chat.id,
        req.auth.id,
        message
      ]
    );

    const queue = await getQueuePosition(
      client,
      chat.id
    );

    await client.query("COMMIT");

    // Notify Admin about new live support request.
    sendAdminPush("new_message", {
      reference: chat.chat_reference,
      message: "A member is waiting for Live Customer Support."
    }).catch(error => {
      console.error(
        "Live Support Admin push failed:",
        error.message
      );
    });

    return res.status(201).json({
      success: true,
      message: "Your support request has been added to the queue.",
      chat: {
        ...chat,
        serial_number: queue?.serial_number || chat.queue_number,
        queue_position: queue?.queue_position || 1
      },
      first_message: messageResult.rows[0]
    });

  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error(
        "Live chat rollback failed:",
        rollbackError.message
      );
    }

    // Handle concurrent duplicate chat creation.
    if (error.code === "23505") {
      return sendError(
        res,
        409,
        "An active support chat already exists."
      );
    }

    return next(error);

  } finally {
    client.release();
  }
});


// =====================================================
// MEMBER: VIEW OWN CHAT MESSAGES
//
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
       WHERE id = $1
         AND user_id = $2`,
      [
        req.params.id,
        req.auth.id
      ]
    );

    if (!chatResult.rowCount) {
      return sendError(
        res,
        404,
        "Support chat not found."
      );
    }

    const messagesResult = await pool.query(
      `SELECT
         m.id,
         m.sender_id,
         m.sender_role,
         m.message,
         m.created_at,
         u.full_name AS sender_name
       FROM live_support_messages m
       LEFT JOIN users u
         ON u.id = m.sender_id
       WHERE m.chat_id = $1
       ORDER BY m.created_at ASC, m.id ASC`,
      [req.params.id]
    );

    return res.json({
      success: true,
      chat: chatResult.rows[0],
      messages: messagesResult.rows
    });

  } catch (error) {
    return next(error);
  }
});


// =====================================================
// MEMBER: SEND MESSAGE
//
// POST /api/support/chat/:id/messages
//
// Member can send messages only while the chat
// is waiting or active.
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
      `SELECT
         id,
         chat_reference,
         status,
         assigned_staff_id
       FROM live_support_chats
       WHERE id = $1
         AND user_id = $2
       FOR UPDATE`,
      [
        req.params.id,
        req.auth.id
      ]
    );

    if (!chatResult.rowCount) {
      await client.query("ROLLBACK");

      return sendError(
        res,
        404,
        "Support chat not found."
      );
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
      [
        chat.id,
        req.auth.id,
        message
      ]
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
    } catch (rollbackError) {
      console.error(
        "Member message rollback failed:",
        rollbackError.message
      );
    }

    return next(error);

  } finally {
    client.release();
  }
});


// =====================================================
// STAFF ROUTES
// =====================================================


// =====================================================
// STAFF: VIEW WAITING QUEUE
//
// GET /api/support/staff/queue
//
// Admin and permitted Moderator can view queue.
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
         INNER JOIN live_support_chats c
           ON c.id = q.chat_id
         INNER JOIN users u
           ON u.id = c.user_id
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
      return next(error);
    }
  }
);


// =====================================================
// STAFF: VIEW ASSIGNED CHATS
//
// GET /api/support/staff/chats
//
// Admin sees all active chats.
// Moderator sees only their own assigned chats.
// =====================================================

router.get(
  "/staff/chats",
  requireSupportPermission("view"),
  async (req, res, next) => {
    try {
      let result;

      if (isMainAdmin(req)) {
        result = await pool.query(
          `SELECT
             c.id,
             c.chat_reference,
             c.user_id,
             c.status,
             c.assigned_staff_id,
             c.assigned_at,
             c.started_at,
             c.last_message_at,
             u.full_name AS member_name,
             u.email AS member_email,
             s.full_name AS staff_name
           FROM live_support_chats c
           INNER JOIN users u
             ON u.id = c.user_id
           LEFT JOIN users s
             ON s.id = c.assigned_staff_id
           WHERE c.status = 'active'
           ORDER BY c.last_message_at DESC
           LIMIT 200`
        );

      } else {
        result = await pool.query(
          `SELECT
             c.id,
             c.chat_reference,
             c.user_id,
             c.status,
             c.assigned_staff_id,
             c.assigned_at,
             c.started_at,
             c.last_message_at,
             u.full_name AS member_name,
             u.email AS member_email
           FROM live_support_chats c
           INNER JOIN users u
             ON u.id = c.user_id
           WHERE c.status = 'active'
             AND c.assigned_staff_id = $1
           ORDER BY c.last_message_at DESC
           LIMIT 200`,
          [req.auth.id]
        );
      }

      return res.json({
        success: true,
        count: result.rows.length,
        chats: result.rows
      });

    } catch (error) {
      return next(error);
    }
  }
);


// =====================================================
// STAFF: CLAIM NEXT QUEUE CHAT
//
// POST /api/support/staff/claim-next
//
// The next available waiting chat is assigned
// atomically using FOR UPDATE SKIP LOCKED.
//
// One staff member can handle one active chat.
// =====================================================

router.post(
  "/staff/claim-next",
  requireSupportPermission("edit"),
  async (req, res, next) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Lock the staff account.
      const staffResult = await client.query(
        `SELECT id, role, status
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [req.auth.id]
      );

      if (!staffResult.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          404,
          "Staff account not found."
        );
      }

      if (staffResult.rows[0].status !== "active") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          403,
          "Staff account is inactive."
        );
      }

      // Check if staff already has an active chat.
      const busyResult = await client.query(
        `SELECT id, chat_reference
         FROM live_support_chats
         WHERE assigned_staff_id = $1
           AND status = 'active'
         LIMIT 1`,
        [req.auth.id]
      );

      if (busyResult.rowCount) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: "You already have an active chat. Finish it before claiming another.",
          active_chat: busyResult.rows[0]
        });
      }

      // Get and lock the oldest queue item.
      const queueResult = await client.query(
        `SELECT
           c.id,
           c.chat_reference,
           c.user_id,
           c.queue_number
         FROM live_support_queue q
         INNER JOIN live_support_chats c
           ON c.id = q.chat_id
         WHERE c.status = 'waiting'
         ORDER BY q.queue_number ASC
         LIMIT 1
         FOR UPDATE OF q, c SKIP LOCKED`
      );

      if (!queueResult.rowCount) {
        await client.query("COMMIT");

        return res.json({
          success: true,
          message: "No waiting support chats are available.",
          chat: null
        });
      }

      const chat = queueResult.rows[0];

      // Assign the chat.
      const updated = await client.query(
        `UPDATE live_support_chats
         SET status = 'active',
             assigned_staff_id = $1,
             assigned_at = NOW(),
             started_at = NOW(),
             updated_at = NOW()
         WHERE id = $2
           AND status = 'waiting'
         RETURNING
           id,
           chat_reference,
           user_id,
           status,
           assigned_staff_id,
           assigned_at,
           started_at,
           queue_number`,
        [
          req.auth.id,
          chat.id
        ]
      );

      if (!updated.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "This chat has already been assigned."
        );
      }

      await client.query(
        `DELETE FROM live_support_queue
         WHERE chat_id = $1`,
        [chat.id]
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
      } catch (rollbackError) {
        console.error(
          "Claim chat rollback failed:",
          rollbackError.message
        );
      }

      if (error.code === "23505") {
        return sendError(
          res,
          409,
          "You already have an active chat."
        );
      }

      return next(error);

    } finally {
      client.release();
    }
  }
);


// =====================================================
// STAFF: CLAIM A SPECIFIC WAITING CHAT
//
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
        `SELECT id
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [req.auth.id]
      );

      const busy = await client.query(
        `SELECT id
         FROM live_support_chats
         WHERE assigned_staff_id = $1
           AND status = 'active'
         LIMIT 1`,
        [req.auth.id]
      );

      if (busy.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "You already have an active chat."
        );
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

        return sendError(
          res,
          404,
          "Support chat not found."
        );
      }

      if (chatResult.rows[0].status !== "waiting") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "This chat is no longer waiting."
        );
      }

      const updated = await client.query(
        `UPDATE live_support_chats
         SET status = 'active',
             assigned_staff_id = $1,
             assigned_at = NOW(),
             started_at = NOW(),
             updated_at = NOW()
         WHERE id = $2
           AND status = 'waiting'
         RETURNING
           id,
           chat_reference,
           user_id,
           status,
           assigned_staff_id,
           assigned_at,
           started_at`,
        [
          req.auth.id,
          req.params.id
        ]
      );

      if (!updated.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "This chat has already been claimed."
        );
      }

      await client.query(
        `DELETE FROM live_support_queue
         WHERE chat_id = $1`,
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
      } catch (rollbackError) {
        console.error(
          "Specific claim rollback failed:",
          rollbackError.message
        );
      }

      if (error.code === "23505") {
        return sendError(
          res,
          409,
          "You already have an active chat."
        );
      }

      return next(error);

    } finally {
      client.release();
    }
  }
);


// =====================================================
// STAFF: SEND MESSAGE
//
// POST /api/support/staff/chats/:id/messages
//
// Staff can reply only to their own assigned chat.
// Main Admin can reply to any active chat.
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
        `SELECT
           id,
           status,
           assigned_staff_id
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          404,
          "Support chat not found."
        );
      }

      const chat = chatResult.rows[0];

      if (chat.status !== "active") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "This chat is not active."
        );
      }

      if (
        !isMainAdmin(req) &&
        String(chat.assigned_staff_id) !== String(req.auth.id)
      ) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          403,
          "You are not assigned to this chat."
        );
      }

      const senderRole = isMainAdmin(req)
        ? "admin"
        : "moderator";

      const inserted = await client.query(
        `INSERT INTO live_support_messages (
           chat_id,
           sender_id,
           sender_role,
           message
         )
         VALUES ($1, $2, $3, $4)
         RETURNING id, sender_role, message, created_at`,
        [
          chat.id,
          req.auth.id,
          senderRole,
          message
        ]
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
        message: "Support reply sent.",
        reply: inserted.rows[0]
      });

    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Staff message rollback failed:",
          rollbackError.message
        );
      }

      return next(error);

    } finally {
      client.release();
    }
  }
);


// =====================================================
// STAFF: CLOSE ASSIGNED CHAT
//
// PATCH /api/support/staff/chats/:id/close
//
// Messages are preserved.
// Chat is not permanently deleted.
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
        `SELECT
           id,
           status,
           assigned_staff_id
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          404,
          "Support chat not found."
        );
      }

      const chat = chatResult.rows[0];

      if (chat.status === "closed") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "This chat is already closed."
        );
      }

      if (
        !isMainAdmin(req) &&
        String(chat.assigned_staff_id) !== String(req.auth.id)
      ) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          403,
          "You are not assigned to this chat."
        );
      }

      await client.query(
        `UPDATE live_support_chats
         SET status = 'closed',
             closed_at = NOW(),
             closed_by = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [
          req.auth.id,
          chat.id
        ]
      );

      await client.query(
        `DELETE FROM live_support_queue
         WHERE chat_id = $1`,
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
      } catch (rollbackError) {
        console.error(
          "Close chat rollback failed:",
          rollbackError.message
        );
      }

      return next(error);

    } finally {
      client.release();
    }
  }
);


// =====================================================
// MAIN ADMIN ROUTES
// =====================================================


// =====================================================
// ADMIN: LIST ALL CHATS
//
// GET /api/support/admin/chats
//
// Optional:
// ?status=waiting
// ?status=active
// ?status=closed
// ?search=name/email/reference
// =====================================================

router.get(
  "/admin/chats",
  requireMainAdmin,
  async (req, res, next) => {
    try {
      const status = cleanText(req.query.status).toLowerCase();
      const search = cleanText(req.query.search).slice(0, 100);

      const allowedStatuses = [
        "waiting",
        "active",
        "closed"
      ];

      if (
        status &&
        !allowedStatuses.includes(status)
      ) {
        return sendError(
          res,
          400,
          "Invalid chat status filter."
        );
      }

      const values = [];
      const conditions = [];

      if (status) {
        values.push(status);
        conditions.push(
          `c.status = $${values.length}`
        );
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
        ? `WHERE ${conditions.join(" AND ")}`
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
         INNER JOIN users u
           ON u.id = c.user_id
         LEFT JOIN users s
           ON s.id = c.assigned_staff_id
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
      return next(error);
    }
  }
);


// =====================================================
// ADMIN: VIEW ANY CHAT
//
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
      const chatResult = await pool.query(
        `SELECT
           c.*,
           u.full_name AS member_name,
           u.email AS member_email,
           s.full_name AS staff_name
         FROM live_support_chats c
         INNER JOIN users u
           ON u.id = c.user_id
         LEFT JOIN users s
           ON s.id = c.assigned_staff_id
         WHERE c.id = $1`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        return sendError(
          res,
          404,
          "Support chat not found."
        );
      }

      const messagesResult = await pool.query(
        `SELECT
           m.id,
           m.sender_id,
           m.sender_role,
           m.message,
           m.created_at,
           u.full_name AS sender_name
         FROM live_support_messages m
         LEFT JOIN users u
           ON u.id = m.sender_id
         WHERE m.chat_id = $1
         ORDER BY m.created_at ASC, m.id ASC`,
        [req.params.id]
      );

      return res.json({
        success: true,
        chat: chatResult.rows[0],
        messages: messagesResult.rows
      });

    } catch (error) {
      return next(error);
    }
  }
);


// =====================================================
// ADMIN: ASSIGN CHAT TO STAFF
//
// POST /api/support/admin/chats/:id/assign
//
// Body:
// {
//   "staff_id": 123
// }
//
// Staff must be an active Admin or an active
// Moderator with Support.view permission.
//
// One active chat per staff member.
// =====================================================

router.post(
  "/admin/chats/:id/assign",
  requireMainAdmin,
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    if (!validId(req.body?.staff_id)) {
      return sendError(res, 400, "Invalid staff ID.");
    }

    const staffId = String(req.body.staff_id);

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Lock staff row.
      const staffResult = await client.query(
        `SELECT id, role, status
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [staffId]
      );

      if (!staffResult.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          404,
          "Staff account not found."
        );
      }

      const staff = staffResult.rows[0];

      if (staff.status !== "active") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          400,
          "Inactive users cannot receive support chats."
        );
      }

      if (staff.role === "moderator") {
        const permissionResult = await client.query(
          `SELECT permissions, status
           FROM moderators
           WHERE user_id = $1
           LIMIT 1`,
          [staffId]
        );

        if (!permissionResult.rowCount) {
          await client.query("ROLLBACK");

          return sendError(
            res,
            403,
            "Moderator record not found."
          );
        }

        const moderator = permissionResult.rows[0];

        if (
          moderator.status !== "active" ||
          moderator.permissions?.Support?.view !== true
        ) {
          await client.query("ROLLBACK");

          return sendError(
            res,
            403,
            "This moderator does not have Support access."
          );
        }

      } else if (staff.role !== "admin") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          400,
          "Selected user is not an authorized support staff member."
        );
      }

      // Check if selected staff is already busy.
      const busy = await client.query(
        `SELECT id, chat_reference
         FROM live_support_chats
         WHERE assigned_staff_id = $1
           AND status = 'active'
         LIMIT 1`,
        [staffId]
      );

      if (busy.rowCount) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: "This staff member is already handling another chat.",
          active_chat: busy.rows[0]
        });
      }

      // Lock target chat.
      const chatResult = await client.query(
        `SELECT id, status
         FROM live_support_chats
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (!chatResult.rowCount) {
        await client.query("ROLLBACK");

        return sendError(
          res,
          404,
          "Support chat not found."
        );
      }

      const chat = chatResult.rows[0];

      if (chat.status === "closed") {
        await client.query("ROLLBACK");

        return sendError(
          res,
          409,
          "Closed chats cannot be assigned."
        );
      }

      // Waiting or already active chats can be assigned.
      const updated = await client.query(
        `UPDATE live_support_chats
         SET status = 'active',
             assigned_staff_id = $1,
             assigned_at = NOW(),
             started_at = COALESCE(started_at, NOW()),
             updated_at = NOW()
         WHERE id = $2
         RETURNING
           id,
           chat_reference,
           user_id,
           status,
           assigned_staff_id,
           assigned_at,
           started_at`,
        [
          staffId,
          req.params.id
        ]
      );

      // Remove from waiting queue.
      await client.query(
        `DELETE FROM live_support_queue
         WHERE chat_id = $1`,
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
      } catch (rollbackError) {
        console.error(
          "Admin assignment rollback failed:",
          rollbackError.message
        );
      }

      if (error.code === "23505") {
        return sendError(
          res,
          409,
          "This staff member or member already has an active chat."
        );
      }

      return next(error);

    } finally {
      client.release();
    }
  }
);


// =====================================================
// ADMIN: CLOSE ANY CHAT
//
// PATCH /api/support/admin/chats/:id/close
//
// Chat and messages are preserved.
// =====================================================

router.patch(
  "/admin/chats/:id/close",
  requireMainAdmin,
  async (req, res, next) => {
    if (!validId(req.params.id)) {
      return sendError(res, 400, "Invalid chat ID.");
    }

    try {
      const result = await pool.query(
        `UPDATE live_support_chats
         SET status = 'closed',
             closed_at = NOW(),
             closed_by = $1,
             updated_at = NOW()
         WHERE id = $2
           AND status <> 'closed'
         RETURNING
           id,
           chat_reference,
           status,
           closed_at`,
        [
          req.auth.id,
          req.params.id
        ]
      );

      if (!result.rowCount) {
        return sendError(
          res,
          404,
          "Support chat not found or already closed."
        );
      }

      await pool.query(
        `DELETE FROM live_support_queue
         WHERE chat_id = $1`,
        [req.params.id]
      );

      return res.json({
        success: true,
        message: "Chat closed successfully. Conversation history has been preserved.",
        chat: result.rows[0]
      });

    } catch (error) {
      return next(error);
    }
  }
);


// =====================================================
// EXPORT
// =====================================================

module.exports = router;
