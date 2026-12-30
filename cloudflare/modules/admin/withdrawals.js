"use strict";

/**
 * RUBALIA NETWORK
 * Member Wallet & Withdrawal API
 * Cloudflare Workers + D1
 *
 * Required:
 * - wallets
 * - wallet_transactions
 * - withdrawal_requests
 * - withdrawal_idempotency
 * - WITHDRAWAL_ENCRYPTION_KEY: Base64 encoded 32-byte AES key
 *
 * Optional Worker vars:
 * - WITHDRAWAL_MIN_AMOUNT (default 100 BDT)
 * - WITHDRAWAL_FEE_FIXED (default 0 BDT)
 * - WITHDRAWAL_FEE_PERCENT (default 0 percent)
 */

const METHODS = new Set(["bkash", "nagad", "rocket", "bank"]);
const MAX_BODY = 10000;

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

function moneyCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const cents = Math.round(n * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

function amountFromBody(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) return null;

  const [whole, fraction = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));

  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

function decodeBase64(value) {
  try {
    const binary = atob(value);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function encodeBase64(value) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function encryptionKey(env, usage) {
  const raw = decodeBase64(
    String(env.WITHDRAWAL_ENCRYPTION_KEY || "").trim()
  );

  if (!raw || raw.length !== 32) {
    throw new Error("WITHDRAWAL_ENCRYPTION_KEY must be Base64 encoded 32 bytes.");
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
  const key = await encryptionKey(env, "encrypt");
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

async function fingerprint(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return encodeBase64(new Uint8Array(digest));
}

async function readJson(request) {
  try {
    const length = Number(request.headers.get("Content-Length") || 0);
    if (length > MAX_BODY) return null;

    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? body
      : null;
  } catch {
    return null;
  }
}

function positiveSetting(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function publicRequest(row) {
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
    approved_at: row.approved_at,
    processing_at: row.processing_at,
    paid_at: row.paid_at,
    rejected_at: row.rejected_at
  };
}

async function getWallet(env, userId) {
  return env.DB.prepare(`
    SELECT id, user_id, balance, currency, status
    FROM wallets
    WHERE user_id = ?
    LIMIT 1
  `).bind(userId).first();
}

async function walletResponse(env, headers, userId) {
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

async function historyResponse(env, headers, userId) {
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
    withdrawals: (result.results || []).map(publicRequest)
  }, 200, headers);
}

async function createWithdrawal(request, env, headers, user) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const amountCents = amountFromBody(body.amount);
  const method = String(body.payment_method || "").trim().toLowerCase();
  const accountName = String(body.account_name || "").trim();
  const accountNumber = String(body.account_number || "").trim();
  const idempotencyKey = String(
    request.headers.get("Idempotency-Key") || ""
  ).trim();

  if (!amountCents) {
    return json({
      success: false,
      message: "Enter a valid withdrawal amount."
    }, 400, headers);
  }

  if (!METHODS.has(method)) {
    return json({
      success: false,
      message: "Invalid withdrawal method."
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

  const minAmountCents = moneyCents(
    positiveSetting(env.WITHDRAWAL_MIN_AMOUNT, 100)
  );

  const fixedFeeCents = moneyCents(
    positiveSetting(env.WITHDRAWAL_FEE_FIXED, 0)
  );

  const feePercent = positiveSetting(
    env.WITHDRAWAL_FEE_PERCENT,
    0
  );

  if (
    minAmountCents === null ||
    fixedFeeCents === null ||
    feePercent > 100
  ) {
    return json({
      success: false,
      message: "Withdrawal settings are invalid."
    }, 503, headers);
  }

  if (amountCents < minAmountCents) {
    return json({
      success: false,
      message: `Minimum withdrawal amount is ৳${(minAmountCents / 100).toFixed(2)}.`
    }, 400, headers);
  }

  const feeCents =
    fixedFeeCents + Math.round(amountCents * feePercent / 100);

  if (feeCents >= amountCents) {
    return json({
      success: false,
      message: "Withdrawal fee must be lower than the requested amount."
    }, 400, headers);
  }

  const amount = amountCents / 100;
  const fee = feeCents / 100;
  const netAmount = (amountCents - feeCents) / 100;

  const canonicalPayload = JSON.stringify({
    amount: amountCents,
    payment_method: method,
    account_name: accountName,
    account_number: accountNumber
  });

  const requestFingerprint = await fingerprint(canonicalPayload);

  // Return the original request when the same key is retried.
  const previous = await env.DB.prepare(`
    SELECT
      i.request_fingerprint,
      w.*
    FROM withdrawal_idempotency i
    JOIN withdrawal_requests w ON w.id = i.withdrawal_id
    WHERE i.user_id = ?
      AND i.idempotency_key = ?
    LIMIT 1
  `).bind(user.id, idempotencyKey).first();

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
      request: publicRequest(previous)
    }, 200, headers);
  }

  const wallet = await getWallet(env, user.id);

  if (!wallet || wallet.status !== "active") {
    return json({
      success: false,
      message: "An active wallet was not found."
    }, 409, headers);
  }

  const balanceBeforeCents = moneyCents(wallet.balance);

  if (
    balanceBeforeCents === null ||
    balanceBeforeCents < amountCents
  ) {
    return json({
      success: false,
      message: "Insufficient wallet balance."
    }, 400, headers);
  }

  const balanceAfterCents = balanceBeforeCents - amountCents;
  const balanceBefore = balanceBeforeCents / 100;
  const balanceAfter = balanceAfterCents / 100;

  const encrypted = await encryptAccountNumber(env, accountNumber);
  const masked = "*".repeat(Math.max(0, accountNumber.length - 4)) +
    accountNumber.slice(-4);

  const reference = "RWD-" +
    Date.now().toString(36).toUpperCase() + "-" +
    crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();

  const timestamp = new Date().toISOString();
  const withdrawalId = crypto.randomUUID();
  const guardId = crypto.randomUUID();

  try {
    /*
     * D1 batch is transactional. The guard insert deliberately fails
     * if the conditional wallet debit or any required insert did not
     * happen, rolling back the complete batch.
     */
    const results = await env.DB.batch([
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
        amount,
        timestamp,
        wallet.id,
        user.id,
        balanceBefore,
        amount
      ),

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
        reference,
        user.id,
        wallet.id,
        amount,
        fee,
        method,
        accountName,
        encrypted.encrypted,
        encrypted.iv,
        masked,
        timestamp,
        timestamp,
        wallet.id,
        user.id,
        balanceAfter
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
        SELECT
          ?, ?, 'withdrawal', 'debit', ?, ?, ?,
          'withdrawal', id, ?, ?, NULL, ?
        FROM withdrawal_requests
        WHERE request_reference = ?
          AND user_id = ?
      `).bind(
        wallet.id,
        user.id,
        amount,
        balanceBefore,
        balanceAfter,
        reference,
        "Withdrawal amount reserved",
        timestamp,
        reference,
        user.id
      ),

      env.DB.prepare(`
        INSERT INTO withdrawal_idempotency (
          user_id,
          idempotency_key,
          request_fingerprint,
          withdrawal_id
        )
        SELECT ?, ?, ?, id
        FROM withdrawal_requests
        WHERE request_reference = ?
          AND user_id = ?
      `).bind(
        user.id,
        idempotencyKey,
        requestFingerprint,
        reference,
        user.id
      ),

      env.DB.prepare(`
        INSERT INTO admin_transaction_guards (id, ok)
        SELECT
          ?,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM wallets
              WHERE id = ?
                AND user_id = ?
                AND balance = ?
            )
            AND EXISTS (
              SELECT 1 FROM withdrawal_requests
              WHERE request_reference = ?
                AND user_id = ?
            )
            AND EXISTS (
              SELECT 1 FROM wallet_transactions
              WHERE reference_type = 'withdrawal'
                AND reference_id = (
                  SELECT id FROM withdrawal_requests
                  WHERE request_reference = ?
                )
                AND transaction_type = 'withdrawal'
                AND direction = 'debit'
            )
            AND EXISTS (
              SELECT 1 FROM withdrawal_idempotency
              WHERE user_id = ?
                AND idempotency_key = ?
            )
            THEN 1 ELSE 0
          END
      `).bind(
        guardId,
        wallet.id,
        user.id,
        balanceAfter,
        reference,
        user.id,
        reference,
        user.id,
        idempotencyKey
      ),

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
    `).bind(reference, user.id).first();

    if (!created) {
      throw new Error("WITHDRAWAL_CREATE_FAILED");
    }

    return json({
      success: true,
      message: "Withdrawal request submitted successfully.",
      request: {
        ...publicRequest(created),
        net_amount: netAmount
      }
    }, 201, headers);

  } catch (error) {
    console.error("Withdrawal creation failed:", error);

    // A concurrent retry may have inserted the idempotency row first.
    const duplicate = await env.DB.prepare(`
      SELECT
        i.request_fingerprint,
        w.*
      FROM withdrawal_idempotency i
      JOIN withdrawal_requests w ON w.id = i.withdrawal_id
      WHERE i.user_id = ?
        AND i.idempotency_key = ?
      LIMIT 1
    `).bind(user.id, idempotencyKey).first();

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
        request: publicRequest(duplicate)
      }, 200, headers);
    }

    return json({
      success: false,
      message: "Withdrawal request could not be created. No wallet debit was applied."
    }, 409, headers);
  }
}

export async function handleMemberWalletRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const path = new URL(request.url).pathname;
  const method = request.method.toUpperCase();

  if (
    path !== "/api/wallet" &&
    path !== "/api/wallet/" &&
    path !== "/api/wallet/withdrawals" &&
    path !== "/api/wallet/withdraw"
  ) {
    return null;
  }

  let auth;

  try {
    auth = await authenticate(request, env);
  } catch (error) {
    console.error("Member wallet authentication failed:", error);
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
      return await walletResponse(env, headers, auth.user.id);
    }

    if (
      path === "/api/wallet/withdrawals" &&
      method === "GET"
    ) {
      return await historyResponse(env, headers, auth.user.id);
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
      message: "Wallet endpoint not found."
    }, 404, headers);

  } catch (error) {
    console.error("Member wallet API error:", error);

    return json({
      success: false,
      message: "Wallet request failed."
    }, 500, headers);
  }
}
