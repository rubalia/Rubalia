
"use strict";

/**
 * RUBALIA NETWORK
 * Member Wallet & Withdrawal API
 * Cloudflare Workers + D1
 *
 * Required D1 tables:
 * - users
 * - wallets
 * - wallet_transactions
 * - withdrawal_requests
 * - withdrawal_idempotency
 * - admin_transaction_guards
 *
 * Required Worker Secret:
 * - WITHDRAWAL_ENCRYPTION_KEY
 *
 * Optional Worker Variables:
 * - WITHDRAWAL_MIN_AMOUNT
 * - WITHDRAWAL_FEE_FIXED
 * - WITHDRAWAL_FEE_PERCENT
 */

const ALLOWED_METHODS = new Set([
  "bkash",
  "nagad",
  "rocket",
  "bank"
]);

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
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
  } catch {
    return null;
  }
}

function moneyCents(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return null;
  }

  const cents = Math.round(number * 100);

  return Number.isSafeInteger(cents)
    ? cents
    : null;
}

function parseAmount(value) {
  const text = String(value ?? "").trim();

  if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) {
    return null;
  }

  const [whole, fraction = ""] = text.split(".");
  const cents =
    Number(whole) * 100 +
    Number(fraction.padEnd(2, "0"));

  if (
    !Number.isSafeInteger(cents) ||
    cents <= 0
  ) {
    return null;
  }

  return cents;
}

function readSetting(value, fallback) {
  const number = Number(value);

  return Number.isFinite(number) && number >= 0
    ? number
    : fallback;
}

async function readJson(request) {
  try {
    const contentLength = Number(
      request.headers.get("Content-Length") || 0
    );

    if (contentLength > MAX_BODY_LENGTH) {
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

async function getEncryptionKey(env, usage) {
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
      "Withdrawal encryption key must be Base64 encoded 32 bytes."
    );
  }

  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "AES-GCM" },
    false,
    [usage]
  );
}

async function encryptAccountNumber(env, accountNumber) {
  const key = await getEncryptionKey(env, "encrypt");

  const iv = crypto.getRandomValues(
    new Uint8Array(12)
  );

  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv
    },
    key,
    new TextEncoder().encode(accountNumber)
  );

  return {
    encrypted: encodeBase64(
      new Uint8Array(encrypted)
    ),
    iv: encodeBase64(iv)
  };
}

async function createFingerprint(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return encodeBase64(
    new Uint8Array(digest)
  );
}

async function getWallet(env, userId) {
  return env.DB.prepare(`
    SELECT
      id,
      user_id,
      balance,
      currency,
      status
    FROM wallets
    WHERE user_id = ?
    LIMIT 1
  `).bind(userId).first();
}

function formatWithdrawal(row) {
  const amount = Number(row.amount);
  const fee = Number(row.fee);

  return {
    id: row.id,
    request_reference: row.request_reference,
    amount,
    fee,
    net_amount: Math.max(0, amount - fee),

    payment_method: row.payment_method,
    account_name: row.account_name,
    account_number_masked:
      row.account_number_masked,

    status: row.status,
    payment_reference:
      row.payment_reference || null,

    admin_note: row.admin_note || null,

    requested_at: row.requested_at,
    approved_at: row.approved_at || null,
    processing_at: row.processing_at || null,
    paid_at: row.paid_at || null,
    rejected_at: row.rejected_at || null
  };
}

// =====================================================
// GET MEMBER WALLET
// GET /api/wallet
// =====================================================

async function getMemberWallet(env, headers, userId) {
  const wallet = await getWallet(env, userId);

  if (!wallet) {
    return json({
      success: false,
      message: "Wallet not found."
    }, 404, headers);
  }

  return json({
    success: true,
    wallet: {
      id: wallet.id,
      balance: Number(wallet.balance),
      currency: wallet.currency,
      status: wallet.status
    }
  }, 200, headers);
}

// =====================================================
// GET MEMBER WITHDRAWAL HISTORY
// GET /api/wallet/withdrawals
// =====================================================

async function getWithdrawalHistory(
  env,
  headers,
  userId
) {
  const result = await env.DB.prepare(`
    SELECT
      id,
      request_reference,
      amount,
      fee,
      payment_method,
      account_name,
      account_number_masked,
      status,
      payment_reference,
      admin_note,
      requested_at,
      approved_at,
      processing_at,
      paid_at,
      rejected_at
    FROM withdrawal_requests
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT 200
  `).bind(userId).all();

  return json({
    success: true,
    withdrawals: (result.results || []).map(
      formatWithdrawal
    )
  }, 200, headers);
}

// =====================================================
// FIND PREVIOUS IDEMPOTENT REQUEST
// =====================================================

async function findPreviousRequest(
  env,
  userId,
  idempotencyKey
) {
  return env.DB.prepare(`
    SELECT
      i.request_fingerprint,
      w.*
    FROM withdrawal_idempotency i
    JOIN withdrawal_requests w
      ON w.id = i.withdrawal_id
    WHERE i.user_id = ?
      AND i.idempotency_key = ?
    LIMIT 1
  `).bind(
    userId,
    idempotencyKey
  ).first();
}

// =====================================================
// CREATE MEMBER WITHDRAWAL
// POST /api/wallet/withdraw
// =====================================================

async function createWithdrawal(
  request,
  env,
  headers,
  user
) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const amountCents = parseAmount(body.amount);

  const paymentMethod = String(
    body.payment_method || ""
  ).trim().toLowerCase();

  const accountName = String(
    body.account_name || ""
  ).trim();

  const accountNumber = String(
    body.account_number || ""
  ).trim();

  const idempotencyKey = String(
    request.headers.get("Idempotency-Key") || ""
  ).trim();

  // ---------------------------------------------------
  // VALIDATION
  // ---------------------------------------------------

  if (!amountCents) {
    return json({
      success: false,
      message: "Enter a valid withdrawal amount."
    }, 400, headers);
  }

  if (!ALLOWED_METHODS.has(paymentMethod)) {
    return json({
      success: false,
      message: "Invalid withdrawal payment method."
    }, 400, headers);
  }

  if (
    accountName.length < 2 ||
    accountName.length > 120
  ) {
    return json({
      success: false,
      message: "Account holder name must be 2 to 120 characters."
    }, 400, headers);
  }

  if (
    accountNumber.length < 5 ||
    accountNumber.length > 100 ||
    /[\r\n]/.test(accountNumber)
  ) {
    return json({
      success: false,
      message: "Invalid account number."
    }, 400, headers);
  }

  if (
    !/^[A-Za-z0-9._:-]{12,120}$/.test(
      idempotencyKey
    )
  ) {
    return json({
      success: false,
      message: "A valid Idempotency-Key is required."
    }, 400, headers);
  }

  // ---------------------------------------------------
  // SERVER CONTROLLED SETTINGS
  // ---------------------------------------------------

  const minimumAmount = readSetting(
    env.WITHDRAWAL_MIN_AMOUNT,
    100
  );

  const fixedFee = readSetting(
    env.WITHDRAWAL_FEE_FIXED,
    0
  );

  const percentageFee = readSetting(
    env.WITHDRAWAL_FEE_PERCENT,
    0
  );

  const minimumCents = moneyCents(minimumAmount);
  const fixedFeeCents = moneyCents(fixedFee);

  if (
    minimumCents === null ||
    fixedFeeCents === null ||
    percentageFee > 100
  ) {
    return json({
      success: false,
      message: "Withdrawal settings are invalid."
    }, 503, headers);
  }

  if (amountCents < minimumCents) {
    return json({
      success: false,
      message:
        `Minimum withdrawal amount is ৳${minimumAmount.toFixed(2)}.`
    }, 400, headers);
  }

  /*
   * Fee is deducted from the requested amount.
   *
   * Example:
   * Amount = 500
   * Fee = 10
   * Member receives = 490
   * Wallet reserve = 500
   * Rejection refund = 500
   */

  const feeCents =
    fixedFeeCents +
    Math.round(
      amountCents * percentageFee / 100
    );

  if (feeCents >= amountCents) {
    return json({
      success: false,
      message: "Withdrawal fee must be lower than the withdrawal amount."
    }, 400, headers);
  }

  const amount = amountCents / 100;
  const fee = feeCents / 100;
  const netAmount =
    (amountCents - feeCents) / 100;

  // ---------------------------------------------------
  // IDEMPOTENCY FINGERPRINT
  // ---------------------------------------------------

  const fingerprintPayload = JSON.stringify({
    amount: amountCents,
    payment_method: paymentMethod,
    account_name: accountName,
    account_number: accountNumber
  });

  const requestFingerprint =
    await createFingerprint(fingerprintPayload);

  const previous = await findPreviousRequest(
    env,
    user.id,
    idempotencyKey
  );

  if (previous) {
    if (
      previous.request_fingerprint !==
      requestFingerprint
    ) {
      return json({
        success: false,
        message: "This Idempotency-Key was already used for different request details."
      }, 409, headers);
    }

    return json({
      success: true,
      duplicate: true,
      message: "This withdrawal request was already submitted.",
      request: formatWithdrawal(previous)
    }, 200, headers);
  }

  // ---------------------------------------------------
  // WALLET CHECK
  // ---------------------------------------------------

  const wallet = await getWallet(
    env,
    user.id
  );

  if (!wallet || wallet.status !== "active") {
    return json({
      success: false,
      message: "An active wallet was not found."
    }, 409, headers);
  }

  const balanceBeforeCents =
    moneyCents(wallet.balance);

  if (
    balanceBeforeCents === null ||
    balanceBeforeCents < amountCents
  ) {
    return json({
      success: false,
      message: "Insufficient wallet balance."
    }, 400, headers);
  }

  const balanceAfterCents =
    balanceBeforeCents - amountCents;

  const balanceBefore =
    balanceBeforeCents / 100;

  const balanceAfter =
    balanceAfterCents / 100;

  // ---------------------------------------------------
  // ENCRYPT ACCOUNT NUMBER
  // ---------------------------------------------------

  let encrypted;

  try {
    encrypted = await encryptAccountNumber(
      env,
      accountNumber
    );
  } catch (error) {
    console.error(
      "Withdrawal encryption error:",
      error
    );

    return json({
      success: false,
      message: "Withdrawal security configuration is unavailable."
    }, 503, headers);
  }

  const maskedAccount =
    "*".repeat(
      Math.max(0, accountNumber.length - 4)
    ) + accountNumber.slice(-4);

  const requestReference =
    "RWD-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    crypto.randomUUID()
      .replace(/-/g, "")
      .slice(0, 10)
      .toUpperCase();

  const timestamp = new Date().toISOString();
  const guardId = crypto.randomUUID();

  // ---------------------------------------------------
  // ATOMIC WALLET TRANSACTION
  // ---------------------------------------------------

  try {
    await env.DB.batch([

      // 1. Reserve wallet balance.

      env.DB.prepare(`
        UPDATE wallets
        SET
          balance = balance - ?,
          updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND status = 'active'
          AND balance = ?
          AND balance >= ?
      `).bind(
        amount,
        timestamp,
        wallet.id,
        user.id,
        balanceBefore,
        amount
      ),

      // 2. Create withdrawal request.

      env.DB.prepare(`
        INSERT INTO withdrawal_requests (
          request_reference,
          user_id,
          wallet_id,
          amount,
          fee,
          payment_method,
          account_name,
          account_number_encrypted,
          account_number_iv,
          account_number_masked,
          status,
          requested_at,
          updated_at
        )
        SELECT
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'pending', ?, ?
        WHERE EXISTS (
          SELECT 1
          FROM wallets
          WHERE id = ?
            AND user_id = ?
            AND balance = ?
        )
      `).bind(
        requestReference,
        user.id,
        wallet.id,
        amount,
        fee,
        paymentMethod,
        accountName,
        encrypted.encrypted,
        encrypted.iv,
        maskedAccount,
        timestamp,
        timestamp,
        wallet.id,
        user.id,
        balanceAfter
      ),

      // 3. Insert permanent wallet ledger.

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
          ?, ?,
          'withdrawal',
          'debit',
          ?, ?, ?,
          'withdrawal',
          id,
          ?,
          ?,
          NULL,
          ?
        FROM withdrawal_requests
        WHERE request_reference = ?
          AND user_id = ?
      `).bind(
        wallet.id,
        user.id,
        amount,
        balanceBefore,
        balanceAfter,
        requestReference,
        "Withdrawal amount reserved",
        timestamp,
        requestReference,
        user.id
      ),

      // 4. Store idempotency key.

      env.DB.prepare(`
        INSERT INTO withdrawal_idempotency (
          user_id,
          idempotency_key,
          request_fingerprint,
          withdrawal_id
        )
        SELECT
          ?,
          ?,
          ?,
          id
        FROM withdrawal_requests
        WHERE request_reference = ?
          AND user_id = ?
      `).bind(
        user.id,
        idempotencyKey,
        requestFingerprint,
        requestReference,
        user.id
      ),

      // 5. Guard verifies every operation.

      env.DB.prepare(`
        INSERT INTO admin_transaction_guards (
          id,
          ok
        )
        SELECT
          ?,
          CASE
            WHEN EXISTS (
              SELECT 1
              FROM wallets
              WHERE id = ?
                AND user_id = ?
                AND balance = ?
            )
            AND EXISTS (
              SELECT 1
              FROM withdrawal_requests
              WHERE request_reference = ?
                AND user_id = ?
            )
            AND EXISTS (
              SELECT 1
              FROM wallet_transactions
              WHERE reference_type = 'withdrawal'
                AND reference_id = (
                  SELECT id
                  FROM withdrawal_requests
                  WHERE request_reference = ?
                )
                AND transaction_type = 'withdrawal'
                AND direction = 'debit'
            )
            AND EXISTS (
              SELECT 1
              FROM withdrawal_idempotency
              WHERE user_id = ?
                AND idempotency_key = ?
            )
            THEN 1
            ELSE 0
          END
      `).bind(
        guardId,
        wallet.id,
        user.id,
        balanceAfter,
        requestReference,
        user.id,
        requestReference,
        user.id,
        idempotencyKey
      ),

      // 6. Remove temporary guard.

      env.DB.prepare(`
        DELETE FROM admin_transaction_guards
        WHERE id = ?
      `).bind(guardId)

    ]);

    const created = await env.DB.prepare(`
      SELECT *
      FROM withdrawal_requests
      WHERE request_reference = ?
        AND user_id = ?
      LIMIT 1
    `).bind(
      requestReference,
      user.id
    ).first();

    if (!created) {
      throw new Error(
        "Withdrawal request was not created."
      );
    }

    return json({
      success: true,
      message: "Withdrawal request submitted successfully.",
      request: {
        ...formatWithdrawal(created),
        net_amount: netAmount
      }
    }, 201, headers);

  } catch (error) {
    console.error(
      "Withdrawal creation error:",
      error
    );

    // Handle simultaneous retry safely.

    const duplicate = await findPreviousRequest(
      env,
      user.id,
      idempotencyKey
    );

    if (duplicate) {
      if (
        duplicate.request_fingerprint !==
        requestFingerprint
      ) {
        return json({
          success: false,
          message: "This Idempotency-Key was already used for different request details."
        }, 409, headers);
      }

      return json({
        success: true,
        duplicate: true,
        message: "This withdrawal request was already submitted.",
        request: formatWithdrawal(duplicate)
      }, 200, headers);
    }

    return json({
      success: false,
      message: "Withdrawal request could not be created. No wallet debit was applied."
    }, 409, headers);
  }
}

// =====================================================
// MAIN MEMBER WALLET ROUTER
// =====================================================

export async function handleMemberWalletRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  const isMemberWalletRoute =
    path === "/api/wallet" ||
    path === "/api/wallet/" ||
    path === "/api/wallet/withdrawals" ||
    path === "/api/wallet/withdraw";

  if (!isMemberWalletRoute) {
    return null;
  }

  // ---------------------------------------------------
  // AUTHENTICATION
  // ---------------------------------------------------

  let auth;

  try {
    auth = await authenticate(
      request,
      env
    );
  } catch (error) {
    console.error(
      "Member wallet authentication error:",
      error
    );

    return json({
      success: false,
      message: "Authentication check failed."
    }, 500, headers);
  }

  if (
    !auth ||
    auth.error ||
    !auth.user
  ) {
    return json({
      success: false,
      message:
        auth?.error || "Authentication required."
    }, auth?.status || 401, headers);
  }

  if (
    String(auth.user.role || "").toLowerCase() === "admin"
  ) {
    return json({
      success: false,
      message: "Member wallet endpoint is not available for administrators."
    }, 403, headers);
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection is unavailable."
    }, 503, headers);
  }

  // ---------------------------------------------------
  // ROUTES
  // ---------------------------------------------------

  try {
    if (
      (
        path === "/api/wallet" ||
        path === "/api/wallet/"
      ) &&
      method === "GET"
    ) {
      return await getMemberWallet(
        env,
        headers,
        auth.user.id
      );
    }

    if (
      path === "/api/wallet/withdrawals" &&
      method === "GET"
    ) {
      return await getWithdrawalHistory(
        env,
        headers,
        auth.user.id
      );
    }

    if (
      path === "/api/wallet/withdraw" &&
      method === "POST"
    ) {
      return await createWithdrawal(
        request,
        env,
        headers,
        auth.user
      );
    }

    return json({
      success: false,
      message: "Wallet API endpoint not found."
    }, 404, headers);

  } catch (error) {
    console.error(
      "Member wallet API error:",
      error
    );

    return json({
      success: false,
      message: "Wallet request failed."
    }, 500, headers);
  }
}
