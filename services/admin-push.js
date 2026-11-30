"use strict";

const pool = require("../config/database");
const { sendPush } = require("./firebase-admin");

const SITE = "https://rubalia.github.io/Rubalia/";

const EVENT_CONFIG = {
  new_order: {
    title: "New Order Received",
    message: "A new customer order has been received.",
    link: SITE + "admin/admin-orders.html"
  },
  new_deposit: {
    title: "New Deposit Request",
    message: "A new wallet deposit request has been submitted.",
    link: SITE + "admin/admin-payments.html"
  },
  new_withdrawal: {
    title: "New Withdrawal Request",
    message: "A new withdrawal request has been submitted.",
    link: SITE + "admin/admin-withdrawals.html"
  },
  new_message: {
    title: "New Support Message",
    message: "A member is waiting for Live Customer Support.",
    link: SITE + "admin/admin-support.html"
  },
  new_payment: {
    title: "New Payment Submitted",
    message: "A customer has submitted a payment for verification.",
    link: SITE + "admin/admin-payments.html"
  },
  new_member: {
    title: "New Member Registered",
    message: "A new member has registered on Rubalia Network.",
    link: SITE + "admin/admin-users.html"
  },
  new_refund: {
    title: "New Refund Request",
    message: "A customer has requested a refund.",
    link: SITE + "admin/admin-refunds.html"
  },
  system_alert: {
    title: "Rubalia System Alert",
    message: "A system event requires administrator attention.",
    link: SITE + "admin/admin-system-health.html"
  },
  new_announcement: {
    title: "New Admin Announcement",
    message: "A new announcement has been published.",
    link: SITE + "admin/admin-announcements.html"
  }
};

function clean(value, max = 1000) {
  return String(value || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .trim()
    .slice(0, max);
}

async function removeInvalidTokens(tokens) {
  if (!Array.isArray(tokens) || !tokens.length) return;

  try {
    await pool.query(
      `DELETE FROM push_devices
       WHERE token = ANY($1::text[])`,
      [tokens]
    );
  } catch (error) {
    console.error(
      "[Admin Push] Invalid token cleanup failed:",
      error.message
    );
  }
}

async function sendAdminPush(event, details = {}) {
  try {
    const config = EVENT_CONFIG[event];

    if (!config) {
      console.warn("[Admin Push] Unknown event:", event);
      return {
        success: false,
        reason: "unknown_event"
      };
    }

    const result = await pool.query(
      `SELECT DISTINCT d.token
       FROM push_devices d
       INNER JOIN users u ON u.id = d.user_id
       WHERE LOWER(u.role) = 'admin'
         AND LOWER(u.status) = 'active'
         AND d.token IS NOT NULL
         AND d.token <> ''`
    );

    const tokens = result.rows.map(row => row.token);

    if (!tokens.length) {
      console.log(
        "[Admin Push] No registered active Admin devices."
      );

      return {
        success: true,
        deviceCount: 0,
        successCount: 0,
        failureCount: 0
      };
    }

    let message = clean(details.message || config.message, 900);
    const reference = clean(details.reference, 100);

    if (reference) {
      message += " Reference: " + reference;
    }

    const pushResult = await sendPush(tokens, {
      title: config.title,
      message,
      link: config.link
    });

    if (
      Array.isArray(pushResult.invalidTokens) &&
      pushResult.invalidTokens.length
    ) {
      await removeInvalidTokens(pushResult.invalidTokens);
    }

    console.log(
      "[Admin Push]",
      event,
      "Devices:",
      tokens.length,
      "Success:",
      pushResult.successCount,
      "Failed:",
      pushResult.failureCount
    );

    return {
      success: true,
      deviceCount: tokens.length,
      successCount: pushResult.successCount,
      failureCount: pushResult.failureCount
    };

  } catch (error) {
    console.error(
      "[Admin Push] Delivery failed:",
      event,
      error.message
    );

    return {
      success: false,
      reason: "delivery_failed",
      message: error.message
    };
  }
}

module.exports = {
  sendAdminPush,
  EVENT_CONFIG
};
