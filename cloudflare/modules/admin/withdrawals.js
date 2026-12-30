"use strict";

/**
 * RUBALIA NETWORK
 * Admin Withdrawal Management
 * Cloudflare Workers + D1
 *
 * Requires:
 * - withdrawal_requests table (migration 0009)
 * - wallets table
 * - wallet_transactions table
 * - admin_transaction_guards table
 * - WITHDRAWAL_ENCRYPTION_KEY Worker Secret (Base64, 32 bytes)
 */

const MAX_BODY_LENGTH = 10000;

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

function nowISO() {
  return new Date().toISOString();
}

async function readJson(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > MAX_BODY_LENGTH) return null;

    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) return null;

    return body;
  } catch {
    return null;
  }
}

function validId(value) {
  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0
    ? id
    : null;
}

function decodeBase64(value) {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
  } catch {
    return null;
  }
}

async function getEncryptionKey(env) {
  const encoded = String(
    env.WITHDRAWAL_ENCRYPTION_KEY || ""
  ).trim();

  if (!encoded) {
    throw new Error(
      "Withdrawal encryption key is not configured."
    );
  }

  const raw = decodeBase64(encoded);

  if (!raw || raw.length !== 32) {
    throw new Error(
      "Withdrawal encryption key must be a Base64 encoded 32-byte key."
    );
  }

  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );
}

async function decryptAccountNumber(env, encrypted, iv) {
  const key = await getEncryptionKey(env);

  const ciphertext = decodeBase64(encrypted);
  const nonce = decodeBase64(iv);

  if (
    !ciphertext ||
    !nonce ||
    nonce.length !== 12
  ) {
    throw new Error("Encrypted account data is invalid.");
  }

  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: nonce
    },
    key,
    ciphertext
  );

  return new TextDecoder().decode(decrypted);
}

async function getWithdrawal(env, id) {
  return env.DB.prepare(`
    SELECT
      w.*,
      u.full_name,
      u.email
    FROM withdrawal_requests w
    LEFT JOIN users u ON u.id = w.user_id
    WHERE w.id = ?
    LIMIT 1
  `).bind(id).first();
}

async function listWithdrawals(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      w.id,
      w.request_reference,
      w.user_id,
      u.full_name,
      u.email,
      w.amount,
      w.fee,
      w.payment_method,
      w.account_name,
      w.account_number_masked,
      w.status,
      w.payment_reference,
      w.admin_note,
      w.approved_at,
      w.processing_at,
      w.paid_at,
      w.rejected_at,
      w.requested_at,
      w.updated_at
    FROM withdrawal_requests w
    LEFT JOIN users u ON u.id = w.user_id
    ORDER BY
      CASE WHEN w.status = 'pending' THEN 0
           WHEN w.status = 'approved' THEN 1
           WHEN w.status = 'processing' THEN 2
           ELSE 3 END,
      w.id DESC
    LIMIT 2000
  `).all();

  return json({
    success: true,
    withdrawals: result.results || []
  }, 200, headers);
}

async function paymentDetails(env, headers, id) {
  const withdrawal = await getWithdrawal(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (
    !["pending", "approved", "processing"].includes(
      withdrawal.status
    )
  ) {
    return json({
      success: false,
      message: "Payment details are not available for this request."
    }, 409, headers);
  }

  try {
    const accountNumber = await decryptAccountNumber(
      env,
      withdrawal.account_number_encrypted,
      withdrawal.account_number_iv
    );

    return json({
      success: true,
      payment_details: {
        payment_method: withdrawal.payment_method,
        account_name: withdrawal.account_name,
        account_number: accountNumber
      }
    }, 200, headers);

  } catch (error) {
    console.error("Withdrawal decryption error:", error);

    return json({
      success: false,
      message: "Unable to decrypt payment details. Check encryption configuration."
    }, 503, headers);
  }
}

async function processSimpleStatus(
  env,
  headers,
  adminUser,
  id,
  action
) {
  const withdrawal = await getWithdrawal(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  const timestamp = nowISO();

  let result;

  if (action === "approve") {
    if (withdrawal.status !== "pending") {
      return json({
        success: false,
        message: "Only pending withdrawals can be approved."
      }, 409, headers);
    }

    result = await env.DB.prepare(`
      UPDATE withdrawal_requests
      SET
        status = 'approved',
        approved_by = ?,
        approved_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status = 'pending'
    `).bind(
      adminUser.id,
      timestamp,
      timestamp,
      id
    ).run();

  } else if (action === "processing") {
    if (withdrawal.status !== "approved") {
      return json({
        success: false,
        message: "Only approved withdrawals can be marked as processing."
      }, 409, headers);
    }

    result = await env.DB.prepare(`
      UPDATE withdrawal_requests
      SET
        status = 'processing',
        processing_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status = 'approved'
    `).bind(
      timestamp,
      timestamp,
      id
    ).run();
  }

  if (!result?.meta?.changes) {
    return json({
      success: false,
      message: "Withdrawal status changed. Refresh and try again."
    }, 409, headers);
  }

  return json({
    success: true,
    message: action === "approve"
      ? "Withdrawal approved successfully."
      : "Withdrawal marked as processing."
  }, 200, headers);
}

async function markPaid(
  request,
  env,
  headers,
  adminUser,
  id
) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const reference = String(
    body.payment_reference || ""
  ).trim();

  if (reference.length < 3 || reference.length > 150) {
    return json({
      success: false,
      message: "Payment reference must be 3 to 150 characters."
    }, 400, headers);
  }

  const withdrawal = await getWithdrawal(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (!["approved", "processing"].includes(withdrawal.status)) {
    return json({
      success: false,
      message: "Only approved or processing withdrawals can be marked paid."
    }, 409, headers);
  }

  const timestamp = nowISO();

  try {
    const result = await env.DB.prepare(`
      UPDATE withdrawal_requests
      SET
        status = 'paid',
        payment_reference = ?,
        paid_by = ?,
        paid_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status = ?
    `).bind(
      reference,
      adminUser.id,
      timestamp,
      timestamp,
      id,
      withdrawal.status
    ).run();

    if (!result.meta?.changes) {
      return json({
        success: false,
        message: "Withdrawal status changed. Refresh and try again."
      }, 409, headers);
    }

    return json({
      success: true,
      message: "Withdrawal payment recorded successfully."
    }, 200, headers);

  } catch (error) {
    if (
      String(error.message || "").toLowerCase().includes("unique")
    ) {
      return json({
        success: false,
        message: "This payment reference has already been used."
      }, 409, headers);
    }

    throw error;
  }
}

async function rejectWithdrawal(
  request,
  env,
  headers,
  adminUser,
  id
) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const note = String(
    body.admin_note || ""
  ).trim();

  if (note.length > 1000) {
    return json({
      success: false,
      message: "Admin note is too long."
    }, 400, headers);
  }

  const withdrawal = await getWithdrawal(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (!["pending", "approved"].includes(withdrawal.status)) {
    return json({
      success: false,
      message: "This withdrawal cannot be rejected in its current status."
    }, 409, headers);
  }

  const wallet = await env.DB.prepare(`
    SELECT id, user_id, balance, status
    FROM wallets
    WHERE id = ?
      AND user_id = ?
    LIMIT 1
  `).bind(
    withdrawal.wallet_id,
    withdrawal.user_id
  ).first();

  if (!wallet) {
    return json({
      success: false,
      message: "Member wallet was not found."
    }, 409, headers);
  }

  const refundAmount =
    Math.round(
      (Number(withdrawal.amount) + Number(withdrawal.fee)) * 100
    ) / 100;

  if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
    return json({
      success: false,
      message: "Invalid withdrawal refund amount."
    }, 409, headers);
  }

  const balanceBefore = Number(wallet.balance);
  const balanceAfter =
    Math.round((balanceBefore + refundAmount) * 100) / 100;

  const timestamp = nowISO();
  const guardId = crypto.randomUUID();

  try {
    const statements = [
      env.DB.prepare(`
        UPDATE wallets
        SET
          balance = balance + ?,
          updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND status = 'active'
          AND balance = ?
      `).bind(
        refundAmount,
        timestamp,
        wallet.id,
        withdrawal.user_id,
        balanceBefore
      ),

      env.DB.prepare(`
        UPDATE withdrawal_requests
        SET
          status = 'rejected',
          admin_note = ?,
          rejected_by = ?,
          rejected_at = ?,
          updated_at = ?
        WHERE id = ?
          AND status = ?
      `).bind(
        note || "Rejected by administrator.",
        adminUser.id,
        timestamp,
        timestamp,
        id,
        withdrawal.status
      ),

      env.DB.prepare(`
        INSERT INTO wallet_transactions (
          wallet_id,
          user_id,
          transaction_type,
          direction,
          amount,
          balance_before,
          balance_after,
          reference_type,
          reference_id,
          transaction_reference,
          description,
          created_by,
          created_at
        )
        VALUES (
          ?, ?, 'refund', 'credit', ?, ?, ?,
          'withdrawal', ?, ?, ?, ?, ?
        )
      `).bind(
        wallet.id,
        withdrawal.user_id,
        refundAmount,
        balanceBefore,
        balanceAfter,
        id,
        withdrawal.request_reference,
        "Withdrawal rejection refund",
        adminUser.id,
        timestamp
      ),

      env.DB.prepare(`
        INSERT INTO admin_transaction_guards (id, ok)
        SELECT
          ?,
          CASE
            WHEN EXISTS (
              SELECT 1
              FROM withdrawal_requests
              WHERE id = ?
                AND status = 'rejected'
                AND rejected_by = ?
            )
            AND EXISTS (
              SELECT 1
              FROM wallets
              WHERE id = ?
                AND balance = ?
            )
            AND EXISTS (
              SELECT 1
              FROM wallet_transactions
              WHERE reference_type = 'withdrawal'
                AND reference_id = ?
                AND transaction_type = 'refund'
            )
            THEN 1
            ELSE 0
          END
      `).bind(
        guardId,
        id,
        adminUser.id,
        wallet.id,
        balanceAfter,
        id
      ),

      env.DB.prepare(`
        DELETE FROM admin_transaction_guards
        WHERE id = ?
      `).bind(guardId)
    ];

    await env.DB.batch(statements);

    return json({
      success: true,
      message: "Withdrawal rejected and reserved wallet amount refunded successfully."
    }, 200, headers);

  } catch (error) {
    console.error("Withdrawal rejection error:", error);

    return json({
      success: false,
      message: "Withdrawal rejection failed. No refund was applied."
    }, 409, headers);
  }
}

export async function handleAdminWithdrawals(
  request,
  env,
  headers,
  adminUser
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  try {
    if (
      path === "/api/wallet/admin/withdrawals" &&
      method === "GET"
    ) {
      return await listWithdrawals(env, headers);
    }

    const detailsMatch = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/(\d+)\/payment-details$/
    );

    if (detailsMatch && method === "GET") {
      return await paymentDetails(
        env,
        headers,
        validId(detailsMatch[1])
      );
    }

    const actionMatch = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/(\d+)\/(approve|processing|paid|reject)$/
    );

    if (actionMatch && method === "POST") {
      const id = validId(actionMatch[1]);
      const action = actionMatch[2];

      if (!id) {
        return json({
          success: false,
          message: "Invalid withdrawal ID."
        }, 400, headers);
      }

      if (action === "paid") {
        return await markPaid(
          request,
          env,
          headers,
          adminUser,
          id
        );
      }

      if (action === "reject") {
        return await rejectWithdrawal(
          request,
          env,
          headers,
          adminUser,
          id
        );
      }

      return await processSimpleStatus(
        env,
        headers,
        adminUser,
        id,
        action
      );
    }

    return json({
      success: false,
      message: "Withdrawal API endpoint not found."
    }, 404, headers);

  } catch (error) {
    console.error("Admin withdrawal API error:", error);

    return json({
      success: false,
      message: "Withdrawal operation failed."
    }, 500, headers);
  }
}
