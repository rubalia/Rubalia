
"use strict";

/**
 * RUBALIA NETWORK
 * Member Wallet & Withdrawal API
 * Cloudflare Workers + D1
 *
 * Required tables:
 * users, wallets, wallet_transactions,
 * withdrawal_requests, withdrawal_idempotency,
 * admin_transaction_guards
 *
 * Required secret:
 * WITHDRAWAL_ENCRYPTION_KEY (Base64, 32 bytes)
 */

const ALLOWED_METHODS = new Set([
  "bkash", "nagad", "rocket", "bank"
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

function encodeBase64(input) {
  let binary = "";
  for (const byte of input) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBase64(value) {
  try {
    const binary = atob(value);
    const output = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      output[i] = binary.charCodeAt(i);
    }
    return output;
  } catch {
    return null;
  }
}

function moneyCents(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;

  const cents = Math.round(number * 100);
  return Number.isSafeInteger(cents) ? cents : null;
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

  return Number.isSafeInteger(cents) && cents > 0
    ? cents
    : null;
}

function readSetting(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? number
    : fallback;
}

async function readJson(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > MAX_BODY_LENGTH) return null;

    const body = await request.json();

    return body &&
      typeof body === "object" &&
      !Array.isArray(body)
      ? body
      : null;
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
    throw new Error("Invalid withdrawal encryption key.");
  }

  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  );
}

async function encryptAccountNumber(env, accountNumber) {
  const key = await getEncryptionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(accountNumber)
  );

  return {
    encrypted: encodeBase64(new Uint8Array(encrypted)),
    iv: encodeBase64(iv)
  };
}

async function createFingerprint(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return encodeBase64(new Uint8Array(digest));
}

async function getWallet(env, userId) {
  return env.DB.prepare(`
    SELECT id, user_id, balance, currency, status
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
    account_number_masked: row.account_number_masked,
    status: row.status,
    payment_reference: row.payment_reference || null,
    admin_note: row.admin_note || null,
    requested_at: row.requested_at,
    approved_at: row.approved_at || null,
    processing_at: row.processing_at || null,
    paid_at: row.paid_at || null,
    rejected_at: row.rejected_at || null
  };
}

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

async function getWithdrawalHistory(env, headers, userId) {
  const result = await env.DB.prepare(`
    SELECT
      id, request_reference, amount, fee,
      payment_method, account_name,
      account_number_masked, status,
      payment_reference, admin_note,
      requested_at, approved_at,
      processing_at, paid_at, rejected_at
    FROM withdrawal_requests
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT 200
  `).bind(userId).all();

  return json({
    success: true,
    withdrawals: (result.results || []).map(formatWithdrawal)
  }, 200, headers);
}

async function findPreviousRequest(env, userId, key) {
  return env.DB.prepare(`
    SELECT i.request_fingerprint, w.*
    FROM withdrawal_idempotency i
    JOIN withdrawal_requests w
      ON w.id = i.withdrawal_id
    WHERE i.user_id = ?
      AND i.idempotency_key = ?
    LIMIT 1
  `).bind(userId, key).first();
}

async function createWithdrawal(request, env, headers, user) {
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

  if (accountName.length < 2 || accountName.length > 120) {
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

  if (!/^[A-Za-z0-9._:-]{12,120}$/.test(idempotencyKey)) {
    return json({
      success: false,
      message: "A valid Idempotency-Key is required."
    }, 400, headers);
  }

  const minimumAmount = readSetting(
    env.WITHDRAWAL_MIN_AMOUNT, 100
  );

  const fixedFee = readSetting(
    env.WITHDRAWAL_FEE_FIXED, 0
  );

  const percentageFee = readSetting(
    env.WITHDRAWAL_FEE_PERCENT, 0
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
      message: `Minimum withdrawal amount is ৳${minimumAmount.toFixed(2)}.`
    }, 400, headers);
  }

  const feeCents = fixedFeeCents +
    Math.round(amountCents * percentageFee / 100);

  if (feeCents >= amountCents) {
    return json({
      success: false,
      message: "Withdrawal fee must be lower than the withdrawal amount."
    }, 400, headers);
  }

  const amount = amountCents / 100;
  const fee = feeCents / 100;
  const netAmount = (amountCents - feeCents) / 100;

  const fingerprintPayload = JSON.stringify({
    amount: amountCents,
    payment_method: paymentMethod,
    account_name: accountName,
    account_number: accountNumber
  });

  const requestFingerprint =
    await createFingerprint(fingerprintPayload);

  const previous = await findPreviousRequest(
    env, user.id, idempotencyKey
  );

  if (previous) {
    if (previous.request_fingerprint !== requestFingerprint) {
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

  const wallet = await getWallet(env, user.id);

  if (!wallet || wallet.status !== "active") {
    return json({
      success: false,
      message: "An active wallet was not found."
    }, 409, headers);
  }

  const beforeCents = moneyCents(wallet.balance);

  if (beforeCents === null || beforeCents < amountCents) {
    return json({
      success: false,
      message: "Insufficient wallet balance."
    }, 400, headers);
  }

  const before = beforeCents / 100;
  const after = (beforeCents - amountCents) / 100;

  let encrypted;

  try {
    encrypted = await encryptAccountNumber(env, accountNumber);
  } catch (error) {
    console.error("Withdrawal encryption error:", error);

    return json({
      success: false,
      message: "Withdrawal security configuration is unavailable."
    }, 503, headers);
  }

  const maskedAccount =
    "*".repeat(Math.max(0, accountNumber.length - 4)) +
    accountNumber.slice(-4);

  const requestReference =
    "RWD-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();

  const timestamp = new Date().toISOString();
  const guardId = crypto.randomUUID();

  /*
   * D1 batch executes statements transactionally.
   * Each dependent INSERT checks changes() from the
   * immediately preceding statement.
   *
   * The guard table CHECK(ok = 1) forces rollback
   * if any required operation did not happen.
   */

  try {
    await env.DB.batch([

      // 1. Debit wallet only if the exact observed
      // balance is still present.

      env.DB.prepare(`
        UPDATE wallets
        SET balance = balance - ?,
            updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND status = 'active'
          AND balance = ?
          AND balance >= ?
      `).bind(
        amount, timestamp, wallet.id,
        user.id, before, amount
      ),

      // 2. Insert request only if the wallet UPDATE
      // changed exactly one row.

      env.DB.prepare(`
        INSERT INTO withdrawal_requests (
          request_reference, user_id, wallet_id,
          amount, fee, payment_method, account_name,
          account_number_encrypted, account_number_iv,
          account_number_masked, status,
          requested_at, updated_at
        )
        SELECT
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'pending', ?, ?
        WHERE changes() = 1
      `).bind(
        requestReference, user.id, wallet.id,
        amount, fee, paymentMethod, accountName,
        encrypted.encrypted, encrypted.iv,
        maskedAccount, timestamp, timestamp
      ),

      // 3. Ledger only if request INSERT succeeded.

      env.DB.prepare(`
        INSERT INTO wallet_transactions (
          wallet_id, user_id, transaction_type,
          direction, amount, balance_before,
          balance_after, reference_type, reference_id,
          transaction_reference, description,
          created_by, created_at
        )
        SELECT
          ?, ?, 'withdrawal', 'debit',
          ?, ?, ?, 'withdrawal', id,
          ?, ?, NULL, ?
        FROM withdrawal_requests
        WHERE request_reference = ?
          AND user_id = ?
          AND changes() = 1
      `).bind(
        wallet.id, user.id, amount,
        before, after, requestReference,
        "Withdrawal amount reserved", timestamp,
        requestReference, user.id
      ),

      // 4. Idempotency record only if ledger INSERT
      // succeeded and the matching request exists.

      env.DB.prepare(`
        INSERT INTO withdrawal_idempotency (
          user_id, idempotency_key,
          request_fingerprint, withdrawal_id
        )
        SELECT ?, ?, ?, id
        FROM withdrawal_requests
        WHERE request_reference = ?
          AND user_id = ?
          AND changes() = 1
      `).bind(
        user.id, idempotencyKey,
        requestFingerprint, requestReference, user.id
      ),

      // 5. CHECK every required record.
      // CHECK(ok = 1) makes an incomplete batch fail.

      env.DB.prepare(`
        INSERT INTO admin_transaction_guards (id, ok)
        SELECT ?, CASE
          WHEN changes() = 1
           AND EXISTS (
             SELECT 1 FROM wallets
             WHERE id = ? AND user_id = ?
               AND balance = ?
           )
           AND EXISTS (
             SELECT 1 FROM withdrawal_requests
             WHERE request_reference = ?
               AND user_id = ?
               AND wallet_id = ?
               AND amount = ?
               AND status = 'pending'
           )
           AND EXISTS (
             SELECT 1 FROM wallet_transactions
             WHERE reference_type = 'withdrawal'
               AND transaction_reference = ?
               AND wallet_id = ?
               AND user_id = ?
               AND transaction_type = 'withdrawal'
               AND direction = 'debit'
               AND amount = ?
               AND balance_before = ?
               AND balance_after = ?
           )
           AND EXISTS (
             SELECT 1 FROM withdrawal_idempotency
             WHERE user_id = ?
               AND idempotency_key = ?
               AND request_fingerprint = ?
               AND withdrawal_id = (
                 SELECT id FROM withdrawal_requests
                 WHERE request_reference = ?
                   AND user_id = ?
               )
           )
          THEN 1 ELSE 0 END
      `).bind(
        guardId,
        wallet.id, user.id, after,
        requestReference, user.id, wallet.id, amount,
        requestReference, wallet.id, user.id,
        amount, before, after,
        user.id, idempotencyKey, requestFingerprint,
        requestReference, user.id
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
    `).bind(requestReference, user.id).first();

    if (!created) {
      throw new Error("Withdrawal request was not created.");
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
    console.error("Withdrawal creation error:", error);

    // A concurrent retry may have completed the request.

    try {
      const duplicate = await findPreviousRequest(
        env, user.id, idempotencyKey
      );

      if (duplicate) {
        if (duplicate.request_fingerprint !== requestFingerprint) {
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
    } catch (lookupError) {
      console.error("Idempotency recovery lookup failed:", lookupError);
    }

    return json({
      success: false,
      message: "Withdrawal request could not be created. Refresh and check your wallet before retrying."
    }, 409, headers);
  }
}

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

  if (!isMemberWalletRoute) return null;

  let auth;

  try {
    auth = await authenticate(request, env);
  } catch (error) {
    console.error("Member wallet authentication error:", error);

    return json({
      success: false,
      message: "Authentication check failed."
    }, 500, headers);
  }

  if (!auth || auth.error || !auth.user) {
    return json({
      success: false,
      message: auth?.error || "Authentication required."
    }, auth?.status || 401, headers);
  }

  if (String(auth.user.role || "").toLowerCase() === "admin") {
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

  try {
    if (
      (path === "/api/wallet" || path === "/api/wallet/") &&
      method === "GET"
    ) {
      return await getMemberWallet(env, headers, auth.user.id);
    }

    if (
      path === "/api/wallet/withdrawals" &&
      method === "GET"
    ) {
      return await getWithdrawalHistory(env, headers, auth.user.id);
    }

    if (
      path === "/api/wallet/withdraw" &&
      method === "POST"
    ) {
      return await createWithdrawal(
        request, env, headers, auth.user
      );
    }

    return json({
      success: false,
      message: "Wallet API endpoint not found."
    }, 404, headers);

  } catch (error) {
    console.error("Member wallet API error:", error);

    return json({
      success: false,
      message: "Wallet request failed."
    }, 500, headers);
  }
}
