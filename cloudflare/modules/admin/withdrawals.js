
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Wallet Withdrawal Management
 * Cloudflare Workers + D1
 *
 * Routes:
 * GET  /api/wallet/admin/withdrawals
 * GET  /api/wallet/admin/withdrawals/:id/payment-details
 * POST /api/wallet/admin/withdrawals/:id/approve
 * POST /api/wallet/admin/withdrawals/:id/processing
 * POST /api/wallet/admin/withdrawals/:id/paid
 * POST /api/wallet/admin/withdrawals/:id/reject
 *
 * Required:
 * - wallets
 * - wallet_transactions
 * - withdrawal_requests
 * - admin_transaction_guards
 * - WITHDRAWAL_ENCRYPTION_KEY
 *
 * Rejection policy:
 * - The requested amount was reserved from the member wallet.
 * - The fee is deducted from the requested amount.
 * - On rejection, the requested amount is refunded.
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

function encodeBase64(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function decodeBase64(value) {
  try {
    const binary = atob(value);
    const result = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
      result[i] = binary.charCodeAt(i);
    }

    return result;
  } catch {
    return null;
  }
}

async function getEncryptionKey(env) {
  const encoded = String(
    env.WITHDRAWAL_ENCRYPTION_KEY || ""
  ).trim();

  const raw = decodeBase64(encoded);

  if (!raw || raw.length !== 32) {
    throw new Error(
      "WITHDRAWAL_ENCRYPTION_KEY configuration error."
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

  const encryptedBytes = decodeBase64(encrypted);
  const ivBytes = decodeBase64(iv);

  if (
    !encryptedBytes ||
    !ivBytes ||
    ivBytes.length !== 12
  ) {
    throw new Error("Invalid encrypted account data.");
  }

  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: ivBytes
    },
    key,
    encryptedBytes
  );

  return new TextDecoder().decode(decrypted);
}

async function readJson(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > MAX_BODY_LENGTH) {
      return null;
    }

    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return null;
    }

    return body;
  } catch {
    return null;
  }
}

function validId(value) {
  const id = Number(value);

  return (
    Number.isSafeInteger(id) &&
    id > 0
  );
}

function validNote(value, required = false) {
  const note = String(value ?? "").trim();

  if (
    required &&
    (note.length < 3 || note.length > 2000)
  ) {
    return null;
  }

  if (note.length > 2000) {
    return null;
  }

  return note;
}

function formatWithdrawal(row) {
  const amount = Number(row.amount);
  const fee = Number(row.fee);

  return {
    id: row.id,
    request_reference: row.request_reference,

    user_id: row.user_id,
    wallet_id: row.wallet_id,

    customer_name: row.customer_name || null,
    customer_email: row.customer_email || null,

    amount,
    fee,
    net_amount: Math.max(0, amount - fee),

    payment_method: row.payment_method,
    account_name: row.account_name,
    account_number_masked: row.account_number_masked,

    status: row.status,

    payment_reference: row.payment_reference || null,
    admin_note: row.admin_note || null,

    approved_by: row.approved_by || null,
    approved_at: row.approved_at || null,

    processing_at: row.processing_at || null,

    paid_by: row.paid_by || null,
    paid_at: row.paid_at || null,

    rejected_by: row.rejected_by || null,
    rejected_at: row.rejected_at || null,

    requested_at: row.requested_at,
    updated_at: row.updated_at
  };
}

async function getWithdrawalById(env, id) {
  return env.DB.prepare(`
    SELECT
      w.*,
      u.full_name AS customer_name,
      u.email AS customer_email
    FROM withdrawal_requests w
    LEFT JOIN users u
      ON u.id = w.user_id
    WHERE w.id = ?
    LIMIT 1
  `).bind(id).first();
}

// =====================================================
// LIST WITHDRAWAL REQUESTS
// GET /api/wallet/admin/withdrawals
// =====================================================

async function listWithdrawals(env, headers, url) {
  const status = String(
    url.searchParams.get("status") || ""
  ).trim().toLowerCase();

  const allowedStatuses = new Set([
    "pending",
    "approved",
    "processing",
    "paid",
    "rejected"
  ]);

  let result;

  if (status && allowedStatuses.has(status)) {
    result = await env.DB.prepare(`
      SELECT
        w.*,
        u.full_name AS customer_name,
        u.email AS customer_email
      FROM withdrawal_requests w
      LEFT JOIN users u
        ON u.id = w.user_id
      WHERE w.status = ?
      ORDER BY w.id DESC
      LIMIT 2000
    `).bind(status).all();
  } else {
    result = await env.DB.prepare(`
      SELECT
        w.*,
        u.full_name AS customer_name,
        u.email AS customer_email
      FROM withdrawal_requests w
      LEFT JOIN users u
        ON u.id = w.user_id
      ORDER BY
        CASE
          WHEN w.status = 'pending' THEN 0
          WHEN w.status = 'approved' THEN 1
          WHEN w.status = 'processing' THEN 2
          ELSE 3
        END,
        w.id DESC
      LIMIT 2000
    `).all();
  }

  return json({
    success: true,
    withdrawals: (result.results || []).map(
      formatWithdrawal
    )
  }, 200, headers);
}

// =====================================================
// PAYMENT DETAILS
// GET /api/wallet/admin/withdrawals/:id/payment-details
// =====================================================

async function paymentDetails(env, headers, id) {
  const withdrawal = await getWithdrawalById(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  let accountNumber;

  try {
    accountNumber = await decryptAccountNumber(
      env,
      withdrawal.account_number_encrypted,
      withdrawal.account_number_iv
    );
  } catch (error) {
    console.error(
      "Withdrawal account decryption failed:",
      error
    );

    return json({
      success: false,
      message: "Unable to decrypt withdrawal account details."
    }, 503, headers);
  }

  return json({
    success: true,
    withdrawal: formatWithdrawal(withdrawal),
    payment_details: {
      account_name: withdrawal.account_name,
      account_number: accountNumber,
      account_number_masked:
        withdrawal.account_number_masked,
      payment_method: withdrawal.payment_method
    }
  }, 200, headers);
}

// =====================================================
// APPROVE WITHDRAWAL
// POST /api/wallet/admin/withdrawals/:id/approve
// =====================================================

async function approveWithdrawal(
  env,
  headers,
  adminUser,
  id
) {
  const withdrawal = await getWithdrawalById(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (withdrawal.status !== "pending") {
    return json({
      success: false,
      message: "Only pending withdrawal requests can be approved."
    }, 409, headers);
  }

  const timestamp = nowISO();

  const result = await env.DB.prepare(`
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

  if (!result.meta?.changes) {
    return json({
      success: false,
      message: "Withdrawal request was already processed. Refresh the page."
    }, 409, headers);
  }

  return json({
    success: true,
    message: "Withdrawal request approved successfully.",
    withdrawal_id: Number(id),
    status: "approved"
  }, 200, headers);
}

// =====================================================
// MARK WITHDRAWAL AS PROCESSING
// POST /api/wallet/admin/withdrawals/:id/processing
// =====================================================

async function markProcessing(
  env,
  headers,
  id
) {
  const withdrawal = await getWithdrawalById(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (withdrawal.status !== "approved") {
    return json({
      success: false,
      message: "Only approved withdrawals can be marked as processing."
    }, 409, headers);
  }

  const timestamp = nowISO();

  const result = await env.DB.prepare(`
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

  if (!result.meta?.changes) {
    return json({
      success: false,
      message: "Withdrawal status changed. Refresh the page."
    }, 409, headers);
  }

  return json({
    success: true,
    message: "Withdrawal marked as processing.",
    withdrawal_id: Number(id),
    status: "processing"
  }, 200, headers);
}

// =====================================================
// MARK WITHDRAWAL AS PAID
// POST /api/wallet/admin/withdrawals/:id/paid
// =====================================================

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

  const paymentReference = String(
    body.payment_reference ??
    body.paymentReference ??
    ""
  ).trim();

  const note = validNote(
    body.admin_note ?? body.adminNote ?? ""
  );

  if (
    paymentReference.length < 3 ||
    paymentReference.length > 150
  ) {
    return json({
      success: false,
      message: "A valid payment reference is required."
    }, 400, headers);
  }

  if (note === null) {
    return json({
      success: false,
      message: "Admin note must not exceed 2000 characters."
    }, 400, headers);
  }

  const withdrawal = await getWithdrawalById(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (
    withdrawal.status !== "processing" &&
    withdrawal.status !== "approved"
  ) {
    return json({
      success: false,
      message: "Only approved or processing withdrawals can be marked as paid."
    }, 409, headers);
  }

  const timestamp = nowISO();

  try {
    const result = await env.DB.prepare(`
      UPDATE withdrawal_requests
      SET
        status = 'paid',
        payment_reference = ?,
        admin_note = ?,
        paid_by = ?,
        paid_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status IN ('approved', 'processing')
    `).bind(
      paymentReference,
      note || null,
      adminUser.id,
      timestamp,
      timestamp,
      id
    ).run();

    if (!result.meta?.changes) {
      return json({
        success: false,
        message: "Withdrawal status changed. Refresh the page."
      }, 409, headers);
    }

    return json({
      success: true,
      message: "Withdrawal marked as paid successfully.",
      withdrawal_id: Number(id),
      payment_reference: paymentReference,
      status: "paid"
    }, 200, headers);

  } catch (error) {
    if (
      String(error.message || "").includes("UNIQUE constraint failed")
    ) {
      return json({
        success: false,
        message: "This payment reference has already been used."
      }, 409, headers);
    }

    throw error;
  }
}

// =====================================================
// REJECT WITHDRAWAL AND REFUND MEMBER WALLET
// POST /api/wallet/admin/withdrawals/:id/reject
// =====================================================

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

  const note = validNote(
    body.admin_note ?? body.adminNote,
    true
  );

  if (!note) {
    return json({
      success: false,
      message: "A rejection reason of 3 to 2000 characters is required."
    }, 400, headers);
  }

  const withdrawal = await getWithdrawalById(env, id);

  if (!withdrawal) {
    return json({
      success: false,
      message: "Withdrawal request not found."
    }, 404, headers);
  }

  if (withdrawal.status !== "pending") {
    return json({
      success: false,
      message: "Only pending withdrawal requests can be rejected."
    }, 409, headers);
  }

  const amount = Number(withdrawal.amount);

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return json({
      success: false,
      message: "Invalid withdrawal amount."
    }, 409, headers);
  }

  const wallet = await env.DB.prepare(`
    SELECT
      id,
      user_id,
      balance,
      currency,
      status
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
      message: "Member wallet not found."
    }, 404, headers);
  }

  if (wallet.status !== "active") {
    return json({
      success: false,
      message: "Member wallet is not active. Refund cannot be completed."
    }, 409, headers);
  }

  const before = Number(wallet.balance);

  if (
    !Number.isFinite(before) ||
    before < 0 ||
    before + amount > 999999999999
  ) {
    return json({
      success: false,
      message: "Wallet balance is invalid or exceeds the allowed limit."
    }, 409, headers);
  }

  const after = Math.round(
    (before + amount) * 100
  ) / 100;

  const timestamp = nowISO();
  const guardId = crypto.randomUUID();

  /*
   * Fee policy:
   * Member wallet was debited by withdrawal.amount.
   * Rejection refunds withdrawal.amount.
   * Fee is not separately debited from the wallet.
   */

  const statements = [

    // 1. Credit reserved amount back to member wallet.

    env.DB.prepare(`
      UPDATE wallets
      SET
        balance = balance + ?,
        updated_at = ?
      WHERE id = ?
        AND user_id = ?
        AND status = 'active'
        AND balance = ?
        AND EXISTS (
          SELECT 1
          FROM withdrawal_requests
          WHERE id = ?
            AND status = 'pending'
            AND wallet_id = ?
            AND user_id = ?
      )
    `).bind(
      amount,
      timestamp,
      wallet.id,
      withdrawal.user_id,
      before,
      id,
      wallet.id,
      withdrawal.user_id
    ),

    // 2. Insert refund ledger record.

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
      SELECT
        ?,
        ?,
        'refund',
        'credit',
        ?,
        ?,
        ?,
        'withdrawal',
        ?,
        ?,
        ?,
        ?,
        ?
      WHERE EXISTS (
        SELECT 1
        FROM wallets
        WHERE id = ?
          AND user_id = ?
          AND balance = ?
      )
      AND EXISTS (
        SELECT 1
        FROM withdrawal_requests
        WHERE id = ?
          AND status = 'pending'
      )
    `).bind(
      wallet.id,
      withdrawal.user_id,
      amount,
      before,
      after,
      id,
      withdrawal.request_reference,
      "Rejected withdrawal amount refunded to member wallet",
      adminUser.id,
      timestamp,
      wallet.id,
      withdrawal.user_id,
      after,
      id
    ),

    // 3. Mark request rejected after refund ledger exists.

    env.DB.prepare(`
      UPDATE withdrawal_requests
      SET
        status = 'rejected',
        admin_note = ?,
        rejected_by = ?,
        rejected_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status = 'pending'
        AND EXISTS (
          SELECT 1
          FROM wallets
          WHERE id = ?
            AND user_id = ?
            AND balance = ?
        )
        AND EXISTS (
          SELECT 1
          FROM wallet_transactions
          WHERE reference_type = 'withdrawal'
            AND reference_id = ?
            AND transaction_type = 'refund'
            AND direction = 'credit'
            AND amount = ?
            AND balance_before = ?
            AND balance_after = ?
        )
    `).bind(
      note,
      adminUser.id,
      timestamp,
      timestamp,
      id,
      wallet.id,
      withdrawal.user_id,
      after,
      id,
      amount,
      before,
      after
    ),

    // 4. Atomic guard: all changes must exist.

    env.DB.prepare(`
      INSERT INTO admin_transaction_guards (id, ok)
      SELECT
        ?,
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM wallets
            WHERE id = ?
              AND user_id = ?
              AND status = 'active'
              AND balance = ?
          )
          AND EXISTS (
            SELECT 1
            FROM withdrawal_requests
            WHERE id = ?
              AND status = 'rejected'
              AND rejected_by = ?
          )
          AND EXISTS (
            SELECT 1
            FROM wallet_transactions
            WHERE reference_type = 'withdrawal'
              AND reference_id = ?
              AND wallet_id = ?
              AND user_id = ?
              AND transaction_type = 'refund'
              AND direction = 'credit'
              AND amount = ?
              AND balance_before = ?
              AND balance_after = ?
          )
          THEN 1
          ELSE 0
        END
    `).bind(
      guardId,
      wallet.id,
      withdrawal.user_id,
      after,
      id,
      adminUser.id,
      id,
      wallet.id,
      withdrawal.user_id,
      amount,
      before,
      after
    ),

    // 5. Remove temporary guard.

    env.DB.prepare(`
      DELETE FROM admin_transaction_guards
      WHERE id = ?
    `).bind(guardId)
  ];

  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error(
      "Atomic withdrawal rejection rolled back:",
      error
    );

    return json({
      success: false,
      message:
        "Withdrawal rejection failed. Wallet refund, ledger and request status were rolled back. Refresh before retrying."
    }, 409, headers);
  }

  return json({
    success: true,
    message: "Withdrawal rejected and member wallet refunded successfully.",
    withdrawal_id: Number(id),
    refunded_amount: amount,
    balance_before: before,
    balance_after: after,
    status: "rejected"
  }, 200, headers);
}

// =====================================================
// MAIN ADMIN WITHDRAWAL ROUTER
// =====================================================

export async function handleAdminWithdrawals(
  request,
  env,
  headers,
  adminUser
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (
    !adminUser ||
    String(adminUser.role || "").toLowerCase() !== "admin"
  ) {
    return json({
      success: false,
      message: "Administrator permission required."
    }, 403, headers);
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  try {
    // LIST

    if (
      path === "/api/wallet/admin/withdrawals" &&
      method === "GET"
    ) {
      return await listWithdrawals(
        env,
        headers,
        url
      );
    }

    // PAYMENT DETAILS

    let match = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/([1-9]\d{0,14})\/payment-details$/
    );

    if (match && method === "GET") {
      return await paymentDetails(
        env,
        headers,
        match[1]
      );
    }

    // APPROVE

    match = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/([1-9]\d{0,14})\/approve$/
    );

    if (match && method === "POST") {
      return await approveWithdrawal(
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    // PROCESSING

    match = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/([1-9]\d{0,14})\/processing$/
    );

    if (match && method === "POST") {
      return await markProcessing(
        env,
        headers,
        match[1]
      );
    }

    // PAID

    match = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/([1-9]\d{0,14})\/paid$/
    );

    if (match && method === "POST") {
      return await markPaid(
        request,
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    // REJECT

    match = path.match(
      /^\/api\/wallet\/admin\/withdrawals\/([1-9]\d{0,14})\/reject$/
    );

    if (match && method === "POST") {
      return await rejectWithdrawal(
        request,
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    return json({
      success: false,
      message: "Admin withdrawal API endpoint not found."
    }, 404, headers);

  } catch (error) {
    console.error(
      "Admin withdrawal API error:",
      error
    );

    return json({
      success: false,
      message: "Unable to process withdrawal request."
    }, 500, headers);
  }
}
