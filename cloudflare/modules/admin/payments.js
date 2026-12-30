
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Payments, Wallet Deposits & Gateway Settings
 * Cloudflare Workers + D1
 *
 * Atomic approval protection:
 * admin_transaction_guards has CHECK (ok = 1).
 * Any failed guard causes the complete D1 batch to roll back.
 */

const GATEWAYS = [
  "bkash",
  "nagad",
  "rocket",
  "upay",
  "muktopay",
  "usdt_bep20"
];

const MAX_BODY_LENGTH = 20000;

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

function validMoney(value) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ""
  ) return null;

  const text = String(value).trim();

  if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) {
    return null;
  }

  const number = Number(text);

  if (!Number.isFinite(number) || number < 0) {
    return null;
  }

  return Math.round(number * 100) / 100;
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

function nowISO() {
  return new Date().toISOString();
}

function makeReference(prefix) {
  const random = crypto.randomUUID()
    .replace(/-/g, "")
    .slice(0, 18)
    .toUpperCase();

  return `${prefix}-${Date.now()}-${random}`;
}

function normalizeGateway(value) {
  const gateway = String(value || "")
    .trim()
    .toLowerCase();

  return GATEWAYS.includes(gateway) ? gateway : null;
}

function parseCheckoutData(value) {
  if (value && typeof value === "object") {
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  try {
    const parsed = JSON.parse(value);

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) return null;

    return parsed;
  } catch {
    return null;
  }
}

function normalizeCheckout(checkout) {
  if (!checkout || typeof checkout !== "object") {
    return { error: "Checkout information is missing." };
  }

  const shipping = checkout.shipping || {};

  const shippingName = String(
    shipping.shippingName ??
    shipping.shipping_name ??
    shipping.name ??
    ""
  ).trim();

  const shippingPhone = String(
    shipping.shippingPhone ??
    shipping.shipping_phone ??
    shipping.phone ??
    ""
  ).trim();

  const shippingAddress = String(
    shipping.shippingAddress ??
    shipping.shipping_address ??
    shipping.address ??
    ""
  ).trim();

  if (
    shippingName.length < 2 ||
    shippingName.length > 120
  ) {
    return { error: "Valid shipping name is missing." };
  }

  if (
    shippingPhone.length < 6 ||
    shippingPhone.length > 30
  ) {
    return { error: "Valid shipping phone is missing." };
  }

  if (
    shippingAddress.length < 5 ||
    shippingAddress.length > 2000
  ) {
    return { error: "Valid shipping address is missing." };
  }

  if (
    !Array.isArray(checkout.items) ||
    checkout.items.length < 1 ||
    checkout.items.length > 30
  ) {
    return { error: "Checkout items are invalid." };
  }

  const items = [];

  for (const source of checkout.items) {
    if (!source || typeof source !== "object") {
      return { error: "Invalid checkout item." };
    }

    const rawType = String(
      source.type ??
      source.item_type ??
      source.itemType ??
      "product"
    ).trim().toLowerCase();

    const itemType =
      rawType === "package" ? "package" :
      rawType === "product" ? "product" :
      null;

    if (!itemType) {
      return { error: "Invalid checkout item type." };
    }

    const rawId = itemType === "package"
      ? (
          source.packageId ??
          source.package_id ??
          source.id
        )
      : (
          source.productId ??
          source.product_id ??
          source.id
        );

    const itemId = Number(rawId);

    if (
      !Number.isSafeInteger(itemId) ||
      itemId <= 0
    ) {
      return {
        error: "A product or package ID is missing from checkout data."
      };
    }

    const quantity = Number(source.quantity);

    if (
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 100
    ) {
      return { error: "Invalid item quantity." };
    }

    const subtotal = validMoney(source.subtotal);

    if (subtotal === null) {
      return { error: "Invalid item subtotal." };
    }

    const productName = String(
      source.productName ??
      source.product_name ??
      source.name ??
      ""
    ).trim();

    if (
      !productName ||
      productName.length > 180
    ) {
      return { error: "Invalid item name." };
    }

    const unitPrice = validMoney(
      source.unitPrice ??
      source.unit_price ??
      (subtotal / quantity)
    );

    if (unitPrice === null) {
      return { error: "Invalid item unit price." };
    }

    if (
      Math.abs(subtotal - unitPrice * quantity) > 0.02
    ) {
      return {
        error: "Item subtotal does not match its unit price and quantity."
      };
    }

    items.push({
      itemType,
      itemId,
      productName,
      quantity,
      unitPrice,
      subtotal
    });
  }

  return {
    checkout: {
      shippingName,
      shippingPhone,
      shippingAddress,
      items
    }
  };
}

async function getPaymentById(env, id) {
  return env.DB.prepare(`
    SELECT
      pr.*,
      u.full_name AS customer_name,
      u.email AS customer_email
    FROM payment_requests pr
    LEFT JOIN users u ON u.id = pr.user_id
    WHERE pr.id = ?
    LIMIT 1
  `).bind(id).first();
}

async function getDepositById(env, id) {
  return env.DB.prepare(`
    SELECT
      d.*,
      u.full_name,
      u.email
    FROM deposit_requests d
    LEFT JOIN users u ON u.id = d.user_id
    WHERE d.id = ?
    LIMIT 1
  `).bind(id).first();
}

/* =====================================================
   LIVE PAYMENT REQUESTS
===================================================== */

async function listPaymentRequests(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      pr.*,
      u.full_name AS customer_name,
      u.email AS customer_email
    FROM payment_requests pr
    LEFT JOIN users u ON u.id = pr.user_id
    ORDER BY
      CASE WHEN pr.status = 'pending' THEN 0 ELSE 1 END,
      pr.id DESC
    LIMIT 2000
  `).all();

  return json({
    success: true,
    payments: result.results || []
  }, 200, headers);
}

async function paymentDetails(env, headers, id) {
  const payment = await getPaymentById(env, id);

  if (!payment) {
    return json({
      success: false,
      message: "Payment request not found."
    }, 404, headers);
  }

  return json({
    success: true,
    payment
  }, 200, headers);
}

async function rejectPayment(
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
    body.adminNote ??
    body.admin_note ??
    ""
  ).trim();

  if (note.length < 3 || note.length > 2000) {
    return json({
      success: false,
      message: "A rejection reason of 3 to 2000 characters is required."
    }, 400, headers);
  }

  const timestamp = nowISO();

  const result = await env.DB.prepare(`
    UPDATE payment_requests
    SET
      status = 'rejected',
      admin_note = ?,
      verified_by = ?,
      verified_at = ?,
      updated_at = ?
    WHERE id = ?
      AND status = 'pending'
  `).bind(
    note,
    adminUser.id,
    timestamp,
    timestamp,
    id
  ).run();

  if (!result.meta?.changes) {
    const existing = await getPaymentById(env, id);

    return json({
      success: false,
      message: existing
        ? "This payment request has already been processed."
        : "Payment request not found."
    }, existing ? 409 : 404, headers);
  }

  return json({
    success: true,
    message: "Payment request rejected successfully."
  }, 200, headers);
}

/* =====================================================
   VALIDATE ORDER ITEMS
===================================================== */

async function validateOrderItems(env, items) {
  const validated = [];

  for (const item of items) {
    let record;

    if (item.itemType === "product") {
      record = await env.DB.prepare(`
        SELECT
          id,
          name,
          price,
          stock,
          status,
          cost_price,
          delivery_cost,
          packaging_cost,
          other_cost
        FROM products
        WHERE id = ?
        LIMIT 1
      `).bind(item.itemId).first();
    } else {
      record = await env.DB.prepare(`
        SELECT
          id,
          name,
          price,
          stock,
          status,
          delivery_cost,
          packaging_cost,
          other_cost
        FROM packages
        WHERE id = ?
        LIMIT 1
      `).bind(item.itemId).first();
    }

    if (!record || record.status !== "active") {
      return {
        error: `${item.productName} is unavailable or inactive.`
      };
    }

    if (Number(record.stock) < item.quantity) {
      return {
        error:
          `Insufficient stock for ${record.name}. Available: ${record.stock}.`
      };
    }

    if (
      Math.abs(Number(record.price) - item.unitPrice) > 0.02
    ) {
      return {
        error:
          `The price of ${record.name} has changed. The customer must create a new payment request.`
      };
    }

    const costSnapshot = {
      itemType: item.itemType,
      unitCost: item.itemType === "product"
        ? Number(record.cost_price || 0)
        : (
            Number(record.delivery_cost || 0) +
            Number(record.packaging_cost || 0) +
            Number(record.other_cost || 0)
          ),
      deliveryCost: Number(record.delivery_cost || 0),
      packagingCost: Number(record.packaging_cost || 0),
      otherCost: Number(record.other_cost || 0)
    };

    validated.push({
      ...item,

      // Original stock is retained for the atomic guard.
      stockBefore: Number(record.stock),

      currentName: record.name,
      costSnapshot
    });
  }

  return { items: validated };
}

/* =====================================================
   ATOMIC PAYMENT APPROVAL
===================================================== */

async function approvePayment(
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

  const adminNote = String(
    body.adminNote ??
    body.admin_note ??
    ""
  ).trim();

  if (adminNote.length > 2000) {
    return json({
      success: false,
      message: "Admin note is too long."
    }, 400, headers);
  }

  const payment = await getPaymentById(env, id);

  if (!payment) {
    return json({
      success: false,
      message: "Payment request not found."
    }, 404, headers);
  }

  if (payment.status !== "pending") {
    return json({
      success: false,
      message: "This payment request has already been processed."
    }, 409, headers);
  }

  const gateway = normalizeGateway(payment.gateway);

  if (!gateway) {
    return json({
      success: false,
      message: "Unsupported payment gateway."
    }, 400, headers);
  }

  if (
    gateway === "usdt_bep20" &&
    adminNote.length < 5
  ) {
    return json({
      success: false,
      message:
        "For USDT approval, enter a note confirming manual BEP20 transaction verification."
    }, 400, headers);
  }

  const checkoutData = parseCheckoutData(
    payment.checkout_data
  );

  const normalized = normalizeCheckout(checkoutData);

  if (normalized.error) {
    return json({
      success: false,
      message: "Order was not created: " + normalized.error
    }, 422, headers);
  }

  const checked = await validateOrderItems(
    env,
    normalized.checkout.items
  );

  if (checked.error) {
    return json({
      success: false,
      message: checked.error
    }, 409, headers);
  }

  const items = checked.items;

  const calculatedTotal = Math.round(
    items.reduce(
      (total, item) => total + item.subtotal,
      0
    ) * 100
  ) / 100;

  const paymentAmount = validMoney(payment.amount);

  if (
    paymentAmount === null ||
    Math.abs(calculatedTotal - paymentAmount) > 0.02
  ) {
    return json({
      success: false,
      message:
        "Payment amount does not match the checkout total. No order was created."
    }, 409, headers);
  }

  const orderNumber = makeReference("RUB");
  const timestamp = nowISO();

  const statements = [];

  /*
   * 1. Decrease stock conditionally.
   * Repeated items are updated sequentially in the same batch.
   */

  for (const item of items) {
    const table = item.itemType === "product"
      ? "products"
      : "packages";

    statements.push(
      env.DB.prepare(
        `UPDATE ${table}
         SET stock = stock - ?, updated_at = ?
         WHERE id = ?
           AND status = 'active'
           AND stock >= ?
           AND ABS(price - ?) <= 0.02`
      ).bind(
        item.quantity,
        timestamp,
        item.itemId,
        item.quantity,
        item.unitPrice
      )
    );
  }

  /*
   * 2. Create order only if payment is still pending.
   */

  statements.push(
    env.DB.prepare(`
      INSERT INTO orders (
        user_id,
        order_number,
        total_amount,
        shipping_name,
        shipping_phone,
        shipping_address,
        status,
        payment_method,
        payment_status,
        payment_collection,
        commission_status,
        created_at,
        updated_at
      )
      SELECT
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        'pending',
        ?,
        'paid',
        'online',
        'not_eligible',
        ?,
        ?
      WHERE EXISTS (
        SELECT 1
        FROM payment_requests
        WHERE id = ?
          AND status = 'pending'
      )
    `).bind(
      payment.user_id,
      orderNumber,
      calculatedTotal,
      normalized.checkout.shippingName,
      normalized.checkout.shippingPhone,
      normalized.checkout.shippingAddress,
      gateway,
      timestamp,
      timestamp,
      id
    )
  );

  /*
   * 3. Insert all order items.
   */

  for (const item of items) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO order_items (
          order_id,
          product_id,
          package_id,
          item_type,
          product_name,
          unit_price,
          quantity,
          subtotal,
          cost_snapshot,
          created_at
        )
        SELECT
          o.id,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?
        FROM orders o
        WHERE o.order_number = ?
      `).bind(
        item.itemType === "product" ? item.itemId : null,
        item.itemType === "package" ? item.itemId : null,
        item.itemType,
        item.currentName,
        item.unitPrice,
        item.quantity,
        item.subtotal,
        JSON.stringify(item.costSnapshot),
        timestamp,
        orderNumber
      )
    );
  }

  /*
   * 4. Mark payment approved.
   */

  statements.push(
    env.DB.prepare(`
      UPDATE payment_requests
      SET
        status = 'approved',
        order_id = (
          SELECT id
          FROM orders
          WHERE order_number = ?
          LIMIT 1
        ),
        admin_note = ?,
        verified_by = ?,
        verified_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status = 'pending'
        AND EXISTS (
          SELECT 1
          FROM orders
          WHERE order_number = ?
        )
    `).bind(
      orderNumber,
      adminNote || null,
      adminUser.id,
      timestamp,
      timestamp,
      id,
      orderNumber
    )
  );

  /*
   * 5. Build stock expectations.
   * If the same item appears more than once, aggregate quantity.
   */

  const expectedStock = new Map();

  for (const item of items) {
    const key = `${item.itemType}:${item.itemId}`;
    const existing = expectedStock.get(key);

    if (existing) {
      existing.quantity += item.quantity;
    } else {
      expectedStock.set(key, {
        itemType: item.itemType,
        itemId: item.itemId,
        stockBefore: item.stockBefore,
        quantity: item.quantity
      });
    }
  }

  /*
   * 6. Add guard rows.
   *
   * If any expected stock, order item, or payment state is missing,
   * ok becomes 0 and CHECK(ok = 1) aborts the entire D1 batch.
   */

  const guardIds = [];

  for (const expected of expectedStock.values()) {
    const guardId = crypto.randomUUID();
    guardIds.push(guardId);

    const table = expected.itemType === "product"
      ? "products"
      : "packages";

    const expectedAfter =
      expected.stockBefore - expected.quantity;

    statements.push(
      env.DB.prepare(
        `INSERT INTO admin_transaction_guards (id, ok)
         SELECT ?, CASE WHEN EXISTS (
           SELECT 1
           FROM ${table}
           WHERE id = ?
             AND status = 'active'
             AND stock = ?
         ) THEN 1 ELSE 0 END`
      ).bind(
        guardId,
        expected.itemId,
        expectedAfter
      )
    );
  }

  /*
   * Final guard: order, items and payment must all exist.
   */

  const orderGuardId = crypto.randomUUID();
  guardIds.push(orderGuardId);

  statements.push(
    env.DB.prepare(`
      INSERT INTO admin_transaction_guards (id, ok)
      SELECT ?, CASE WHEN

        EXISTS (
          SELECT 1
          FROM orders
          WHERE order_number = ?
            AND user_id = ?
            AND payment_status = 'paid'
        )

        AND (
          SELECT COUNT(*)
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE o.order_number = ?
        ) = ?

        AND EXISTS (
          SELECT 1
          FROM payment_requests
          WHERE id = ?
            AND status = 'approved'
            AND order_id = (
              SELECT id
              FROM orders
              WHERE order_number = ?
              LIMIT 1
            )
        )

      THEN 1 ELSE 0 END
    `).bind(
      orderGuardId,
      orderNumber,
      payment.user_id,
      orderNumber,
      items.length,
      id,
      orderNumber
    )
  );

  /*
   * 7. Remove successful guard rows.
   * If a guard insert fails, D1 rolls back before reaching here.
   */

  for (const guardId of guardIds) {
    statements.push(
      env.DB.prepare(
        "DELETE FROM admin_transaction_guards WHERE id = ?"
      ).bind(guardId)
    );
  }

  /*
   * 8. Execute the complete transaction.
   */

  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error(
      "Atomic payment approval rolled back:",
      error
    );

    return json({
      success: false,
      message:
        "Payment approval failed. All order, stock and payment changes were rolled back. Refresh the request before retrying."
    }, 409, headers);
  }

  const order = await env.DB.prepare(`
    SELECT *
    FROM orders
    WHERE order_number = ?
    LIMIT 1
  `).bind(orderNumber).first();

  if (!order) {
    console.error(
      "Payment approval completed but order lookup failed:",
      orderNumber
    );

    return json({
      success: false,
      message:
        "Order confirmation could not be retrieved. Do not retry this payment. Contact the administrator."
    }, 500, headers);
  }

  return json({
    success: true,
    message: "Payment approved and order created successfully.",
    order
  }, 200, headers);
}

/* =====================================================
   WALLET DEPOSIT REQUESTS
===================================================== */

async function listWalletDeposits(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      d.*,
      u.full_name,
      u.email
    FROM deposit_requests d
    LEFT JOIN users u ON u.id = d.user_id
    ORDER BY
      CASE WHEN d.status = 'pending' THEN 0 ELSE 1 END,
      d.id DESC
    LIMIT 2000
  `).all();

  return json({
    success: true,
    deposits: result.results || []
  }, 200, headers);
}

/* =====================================================
   ATOMIC WALLET DEPOSIT APPROVAL
===================================================== */

async function approveWalletDeposit(
  env,
  headers,
  adminUser,
  id
) {
  const deposit = await getDepositById(env, id);

  if (!deposit) {
    return json({
      success: false,
      message: "Deposit request not found."
    }, 404, headers);
  }

  if (deposit.status !== "pending") {
    return json({
      success: false,
      message: "This deposit request has already been processed."
    }, 409, headers);
  }

  const amount = validMoney(deposit.amount);

  if (amount === null || amount <= 0) {
    return json({
      success: false,
      message: "Invalid deposit amount."
    }, 400, headers);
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
    deposit.wallet_id,
    deposit.user_id
  ).first();

  if (!wallet) {
    return json({
      success: false,
      message: "Member wallet was not found."
    }, 404, headers);
  }

  if (wallet.status !== "active") {
    return json({
      success: false,
      message: "Member wallet is not active."
    }, 409, headers);
  }

  if (
    String(wallet.currency).toUpperCase() !==
    String(deposit.currency).toUpperCase()
  ) {
    return json({
      success: false,
      message: "Wallet and deposit currencies do not match."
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

  const statements = [

    /*
     * 1. Update wallet only if the balance has not changed
     * and the deposit is still pending.
     */

    env.DB.prepare(`
      UPDATE wallets
      SET
        balance = balance + ?,
        updated_at = ?
      WHERE id = ?
        AND user_id = ?
        AND status = 'active'
        AND currency = ?
        AND balance = ?
        AND EXISTS (
          SELECT 1
          FROM deposit_requests
          WHERE id = ?
            AND status = 'pending'
        )
    `).bind(
      amount,
      timestamp,
      wallet.id,
      deposit.user_id,
      wallet.currency,
      before,
      id
    ),

    /*
     * 2. Insert wallet ledger record.
     */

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
        'deposit',
        'credit',
        ?,
        ?,
        ?,
        'deposit_request',
        ?,
        ?,
        ?,
        ?,
        ?
      WHERE EXISTS (
        SELECT 1
        FROM wallets
        WHERE id = ?
          AND balance = ?
      )
      AND EXISTS (
        SELECT 1
        FROM deposit_requests
        WHERE id = ?
          AND status = 'pending'
      )
    `).bind(
      wallet.id,
      deposit.user_id,
      amount,
      before,
      after,
      id,
      deposit.transaction_reference,
      "Wallet deposit approved by Admin",
      adminUser.id,
      timestamp,
      wallet.id,
      after,
      id
    ),

    /*
     * 3. Mark deposit approved only if wallet and ledger exist.
     */

    env.DB.prepare(`
      UPDATE deposit_requests
      SET
        status = 'approved',
        processed_by = ?,
        processed_at = ?,
        updated_at = ?
      WHERE id = ?
        AND status = 'pending'
        AND EXISTS (
          SELECT 1
          FROM wallets
          WHERE id = ?
            AND balance = ?
        )
        AND EXISTS (
          SELECT 1
          FROM wallet_transactions
          WHERE reference_type = 'deposit_request'
            AND reference_id = ?
            AND user_id = ?
            AND transaction_type = 'deposit'
            AND direction = 'credit'
            AND amount = ?
            AND balance_before = ?
            AND balance_after = ?
        )
    `).bind(
      adminUser.id,
      timestamp,
      timestamp,
      id,
      wallet.id,
      after,
      id,
      deposit.user_id,
      amount,
      before,
      after
    ),

    /*
     * 4. Final guard.
     * Any missing update or ledger entry aborts the entire batch.
     */

    env.DB.prepare(`
      INSERT INTO admin_transaction_guards (id, ok)
      SELECT ?, CASE WHEN

        EXISTS (
          SELECT 1
          FROM wallets
          WHERE id = ?
            AND user_id = ?
            AND status = 'active'
            AND balance = ?
        )

        AND EXISTS (
          SELECT 1
          FROM deposit_requests
          WHERE id = ?
            AND status = 'approved'
            AND processed_by = ?
        )

        AND EXISTS (
          SELECT 1
          FROM wallet_transactions
          WHERE reference_type = 'deposit_request'
            AND reference_id = ?
            AND wallet_id = ?
            AND user_id = ?
            AND transaction_type = 'deposit'
            AND direction = 'credit'
            AND amount = ?
            AND balance_before = ?
            AND balance_after = ?
        )

      THEN 1 ELSE 0 END
    `).bind(
      guardId,
      wallet.id,
      deposit.user_id,
      after,
      id,
      adminUser.id,
      id,
      wallet.id,
      deposit.user_id,
      amount,
      before,
      after
    ),

    /*
     * 5. Delete guard after successful verification.
     */

    env.DB.prepare(
      "DELETE FROM admin_transaction_guards WHERE id = ?"
    ).bind(guardId)
  ];

  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error(
      "Atomic wallet deposit approval rolled back:",
      error
    );

    return json({
      success: false,
      message:
        "Deposit approval failed. Wallet balance, ledger and deposit status were rolled back. Refresh the request before retrying."
    }, 409, headers);
  }

  return json({
    success: true,
    message: "Deposit approved and member wallet credited successfully.",
    deposit_id: Number(id),
    amount,
    currency: wallet.currency,
    balance_before: before,
    balance_after: after
  }, 200, headers);
}

async function rejectWalletDeposit(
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
    body.admin_note ??
    body.adminNote ??
    ""
  ).trim();

  if (note.length < 3 || note.length > 2000) {
    return json({
      success: false,
      message: "A rejection reason of 3 to 2000 characters is required."
    }, 400, headers);
  }

  const timestamp = nowISO();

  const result = await env.DB.prepare(`
    UPDATE deposit_requests
    SET
      status = 'rejected',
      admin_note = ?,
      processed_by = ?,
      processed_at = ?,
      updated_at = ?
    WHERE id = ?
      AND status = 'pending'
  `).bind(
    note,
    adminUser.id,
    timestamp,
    timestamp,
    id
  ).run();

  if (!result.meta?.changes) {
    const existing = await getDepositById(env, id);

    return json({
      success: false,
      message: existing
        ? "This deposit request has already been processed."
        : "Deposit request not found."
    }, existing ? 409 : 404, headers);
  }

  return json({
    success: true,
    message: "Wallet deposit request rejected successfully."
  }, 200, headers);
}

/* =====================================================
   PAYMENT GATEWAY SETTINGS
===================================================== */

async function getGatewaySettings(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      id,
      gateway,
      enabled,
      display_name,
      account_number,
      wallet_address,
      network,
      usdt_rate,
      instructions,
      updated_by,
      created_at,
      updated_at
    FROM gateway_settings
    ORDER BY id ASC
  `).all();

  return json({
    success: true,
    settings: result.results || []
  }, 200, headers);
}

async function updateGatewaySettings(
  request,
  env,
  headers,
  adminUser,
  gateway
) {
  const body = await readJson(request);

  if (!body) {
    return json({
      success: false,
      message: "Invalid request body."
    }, 400, headers);
  }

  const enabled =
    body.enabled === true ||
    body.enabled === 1 ||
    body.enabled === "1";

  const displayName = String(
    body.displayName ??
    body.display_name ??
    ""
  ).trim();

  const instructions = String(
    body.instructions ?? ""
  ).trim();

  if (
    !displayName ||
    displayName.length > 100 ||
    instructions.length > 2000
  ) {
    return json({
      success: false,
      message: "Invalid display name or payment instructions."
    }, 400, headers);
  }

  let accountNumber = null;
  let walletAddress = null;
  let network = null;
  let usdtRate = null;

  if (gateway === "usdt_bep20") {
    walletAddress = String(
      body.walletAddress ??
      body.wallet_address ??
      ""
    ).trim();

    network = "BEP20";

    usdtRate =
      body.usdtRate === null ||
      body.usdtRate === undefined ||
      body.usdtRate === ""
        ? null
        : Number(body.usdtRate);

    if (
      enabled &&
      !/^0x[a-fA-F0-9]{40}$/.test(walletAddress)
    ) {
      return json({
        success: false,
        message: "Enter a valid BEP20 wallet address."
      }, 400, headers);
    }

    if (
      enabled &&
      (
        !Number.isFinite(usdtRate) ||
        usdtRate <= 0 ||
        usdtRate > 10000000
      )
    ) {
      return json({
        success: false,
        message: "Enter a valid USDT exchange rate."
      }, 400, headers);
    }
  } else {
    accountNumber = String(
      body.accountNumber ??
      body.account_number ??
      ""
    ).trim();

    if (
      enabled &&
      (
        accountNumber.length < 5 ||
        accountNumber.length > 100
      )
    ) {
      return json({
        success: false,
        message: "Enter a valid payment account number."
      }, 400, headers);
    }
  }

  const timestamp = nowISO();

  const result = await env.DB.prepare(`
    UPDATE gateway_settings
    SET
      enabled = ?,
      display_name = ?,
      account_number = ?,
      wallet_address = ?,
      network = ?,
      usdt_rate = ?,
      instructions = ?,
      updated_by = ?,
      updated_at = ?
    WHERE gateway = ?
  `).bind(
    enabled ? 1 : 0,
    displayName,
    accountNumber,
    walletAddress,
    network,
    usdtRate,
    instructions || null,
    adminUser.id,
    timestamp,
    gateway
  ).run();

  if (!result.meta?.changes) {
    return json({
      success: false,
      message:
        "Gateway setting was not found. Check the initial gateway seed records."
    }, 404, headers);
  }

  const setting = await env.DB.prepare(`
    SELECT
      id,
      gateway,
      enabled,
      display_name,
      account_number,
      wallet_address,
      network,
      usdt_rate,
      instructions,
      updated_by,
      updated_at
    FROM gateway_settings
    WHERE gateway = ?
    LIMIT 1
  `).bind(gateway).first();

  return json({
    success: true,
    message: "Gateway settings updated successfully.",
    setting
  }, 200, headers);
}

/* =====================================================
   ADMIN PAYMENT ROUTER
===================================================== */

export async function handleAdminPayments(
  request,
  env,
  headers,
  adminUser
) {
  const method = request.method.toUpperCase();
  const path = new URL(request.url).pathname;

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
    if (
      path === "/api/payment/admin/requests" &&
      method === "GET"
    ) {
      return await listPaymentRequests(env, headers);
    }

    let match = path.match(
      /^\/api\/payment\/admin\/requests\/([1-9]\d{0,14})$/
    );

    if (match && method === "GET") {
      return await paymentDetails(
        env,
        headers,
        match[1]
      );
    }

    match = path.match(
      /^\/api\/payment\/admin\/requests\/([1-9]\d{0,14})\/approve$/
    );

    if (match && method === "PATCH") {
      return await approvePayment(
        request,
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    match = path.match(
      /^\/api\/payment\/admin\/requests\/([1-9]\d{0,14})\/reject$/
    );

    if (match && method === "PATCH") {
      return await rejectPayment(
        request,
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    if (
      path === "/api/wallet/admin/deposits" &&
      method === "GET"
    ) {
      return await listWalletDeposits(env, headers);
    }

    match = path.match(
      /^\/api\/wallet\/admin\/deposits\/([1-9]\d{0,14})\/approve$/
    );

    if (match && method === "POST") {
      return await approveWalletDeposit(
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    match = path.match(
      /^\/api\/wallet\/admin\/deposits\/([1-9]\d{0,14})\/reject$/
    );

    if (match && method === "POST") {
      return await rejectWalletDeposit(
        request,
        env,
        headers,
        adminUser,
        match[1]
      );
    }

    if (
      path === "/api/payment/admin/settings" &&
      method === "GET"
    ) {
      return await getGatewaySettings(env, headers);
    }

    match = path.match(
      /^\/api\/payment\/admin\/settings\/([a-z0-9_]+)$/
    );

    if (match && method === "PUT") {
      const gateway = normalizeGateway(match[1]);

      if (!gateway) {
        return json({
          success: false,
          message: "Unsupported payment gateway."
        }, 400, headers);
      }

      return await updateGatewaySettings(
        request,
        env,
        headers,
        adminUser,
        gateway
      );
    }

    return json({
      success: false,
      message:
        "Payment API endpoint not found or method not allowed."
    }, 404, headers);

  } catch (error) {
    console.error("Admin payments API error:", error);

    return json({
      success: false,
      message: "Unable to process payment request."
    }, 500, headers);
  }
}
