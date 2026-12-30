
"use strict";

/**
 * RUBALIA NETWORK
 * Commission Management Module
 * Cloudflare Workers + D1
 *
 * Member:
 * GET  /api/commission/me
 *
 * Admin:
 * POST /api/commission/process/:orderId
 *
 * Required tables:
 * users
 * orders
 * order_items
 * wallets
 * wallet_transactions
 * commission_settings
 * commission_ledger
 * company_profit_ledger
 *
 * Migration:
 * cloudflare/schema/0008_commission_system.sql
 */

const DEFAULT_LEVEL_RATES = [
  20, 15, 10, 8, 6, 5, 4, 3, 2, 2
];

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

function normalize(value) {
  return String(value ?? "").trim().toLowerCase();
}

function memberId(id) {
  return `RUB${String(id).padStart(6, "0")}`;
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

function fromCents(value) {
  return Number(value) / 100;
}

function roundMoney(value) {
  const cents = moneyCents(value);

  if (cents === null) {
    throw new Error("Invalid financial amount.");
  }

  return fromCents(cents);
}

function parseJson(value, fallback = {}) {
  try {
    const result = JSON.parse(value);

    if (
      result &&
      typeof result === "object" &&
      !Array.isArray(result)
    ) {
      return result;
    }

    return fallback;
  } catch {
    return fallback;
  }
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

function validRates(value) {
  if (
    !Array.isArray(value) ||
    value.length !== 10
  ) {
    return false;
  }

  let total = 0;

  for (const rate of value) {
    const number = Number(rate);

    if (
      !Number.isFinite(number) ||
      number < 0 ||
      number > 100
    ) {
      return false;
    }

    total += number;
  }

  return total <= 100;
}

/* =====================================================
   SETTINGS
===================================================== */

async function getCommissionSettings(env) {
  const result = await env.DB.prepare(`
    SELECT
      setting_key,
      setting_value
    FROM commission_settings
    WHERE setting_key IN (
      'level_rates',
      'gateway_fee_percent'
    )
  `).all();

  const settings = {};

  for (const row of result.results || []) {
    settings[row.setting_key] = row.setting_value;
  }

  let rates = DEFAULT_LEVEL_RATES.slice();

  if (settings.level_rates) {
    try {
      const parsed = JSON.parse(
        settings.level_rates
      );

      if (validRates(parsed)) {
        rates = parsed.map(Number);
      }
    } catch {
      rates = DEFAULT_LEVEL_RATES.slice();
    }
  }

  const gatewayFeePercent = Number(
    settings.gateway_fee_percent ?? 0
  );

  if (
    !Number.isFinite(gatewayFeePercent) ||
    gatewayFeePercent < 0 ||
    gatewayFeePercent > 100
  ) {
    throw new Error(
      "Invalid commission gateway fee setting."
    );
  }

  return {
    rates,
    gatewayFeePercent
  };
}

/* =====================================================
   AUTHENTICATION
===================================================== */

async function authenticateUser(
  request,
  env,
  authenticate,
  headers
) {
  let auth;

  try {
    auth = await authenticate(request, env);
  } catch (error) {
    console.error(
      "Commission authentication failed:",
      error
    );

    return {
      error: json({
        success: false,
        message: "Authentication check failed."
      }, 500, headers)
    };
  }

  if (
    !auth ||
    auth.error ||
    !auth.user
  ) {
    return {
      error: json({
        success: false,
        message:
          auth?.error || "Authentication required."
      }, auth?.status || 401, headers)
    };
  }

  return {
    user: auth.user
  };
}

/* =====================================================
   COST SNAPSHOT
===================================================== */

/**
 * cost_snapshot is stored when the order is created.
 *
 * Supported fields:
 *
 * {
 *   "cost_price": 100,
 *   "delivery_cost": 10,
 *   "packaging_cost": 5,
 *   "other_cost": 2
 * }
 *
 * All values are per-unit costs.
 *
 * The snapshot is used instead of current product prices.
 */

function getSnapshotCost(item) {
  const snapshot = parseJson(
    item.cost_snapshot,
    {}
  );

  const costPrice = Number(
    snapshot.cost_price ?? 0
  );

  const deliveryCost = Number(
    snapshot.delivery_cost ?? 0
  );

  const packagingCost = Number(
    snapshot.packaging_cost ?? 0
  );

  const otherCost = Number(
    snapshot.other_cost ?? 0
  );

  const values = [
    costPrice,
    deliveryCost,
    packagingCost,
    otherCost
  ];

  if (
    values.some(value =>
      !Number.isFinite(value) || value < 0
    )
  ) {
    throw new Error(
      "Invalid order item cost snapshot."
    );
  }

  const quantity = Number(item.quantity);

  if (
    !Number.isInteger(quantity) ||
    quantity < 1
  ) {
    throw new Error(
      "Invalid order item quantity."
    );
  }

  return {
    productCost: costPrice * quantity,
    deliveryCost: deliveryCost * quantity,
    packagingCost: packagingCost * quantity,
    otherCost: otherCost * quantity
  };
}

/* =====================================================
   ORDER VALIDATION
===================================================== */

async function getEligibleOrder(env, orderId) {
  const order = await env.DB.prepare(`
    SELECT
      id,
      user_id,
      order_number,
      total_amount,
      status,
      payment_method,
      payment_status,
      COALESCE(
        payment_collection,
        'online'
      ) AS payment_collection,
      commission_status,
      delivered_at,
      refund_period_ends_at,
      refund_status
    FROM orders
    WHERE id = ?
    LIMIT 1
  `).bind(orderId).first();

  if (!order) {
    return {
      error: "Order not found.",
      status: 404
    };
  }

  if (normalize(order.status) !== "delivered") {
    return {
      error:
        "Commission can only be calculated for delivered orders.",
      status: 409
    };
  }

  if (
    normalize(order.refund_status) === "completed" ||
    normalize(order.payment_status) === "refunded"
  ) {
    return {
      error:
        "Refunded orders are not eligible for commission.",
      status: 409
    };
  }

  if (
    normalize(order.payment_status) !== "paid"
  ) {
    return {
      error:
        "Order payment must be confirmed before commission calculation.",
      status: 409
    };
  }

  if (
    normalize(order.commission_status) === "reversed"
  ) {
    return {
      error:
        "Commission for this order has been reversed.",
      status: 409
    };
  }

  return {
    order
  };
}

/* =====================================================
   REFERRAL CHAIN
===================================================== */

async function getUplineMembers(
  env,
  customerId
) {
  const result = await env.DB.prepare(`
    WITH RECURSIVE referral_chain (
      id,
      sponsor_id,
      level,
      visited
    ) AS (

      SELECT
        id,
        sponsor_id,
        1,
        ',' || CAST(id AS TEXT) || ','
      FROM users
      WHERE id = (
        SELECT sponsor_id
        FROM users
        WHERE id = ?
        LIMIT 1
      )

      UNION ALL

      SELECT
        u.id,
        u.sponsor_id,
        chain.level + 1,
        chain.visited ||
          CAST(u.id AS TEXT) || ','
      FROM users u

      INNER JOIN referral_chain chain
        ON u.id = chain.sponsor_id

      WHERE chain.level < 10
        AND instr(
          chain.visited,
          ',' || CAST(u.id AS TEXT) || ','
        ) = 0
    )

    SELECT
      id,
      sponsor_id,
      level
    FROM referral_chain
    ORDER BY level ASC
  `).bind(customerId).all();

  return result.results || [];
}

/* =====================================================
   PROFIT CALCULATION
===================================================== */

async function calculateOrderProfit(
  env,
  order,
  settings
) {
  const itemsResult = await env.DB.prepare(`
    SELECT
      id,
      product_id,
      package_id,
      item_type,
      product_name,
      unit_price,
      quantity,
      subtotal,
      cost_snapshot
    FROM order_items
    WHERE order_id = ?
    ORDER BY id ASC
  `).bind(order.id).all();

  const items = itemsResult.results || [];

  if (!items.length) {
    throw new Error(
      "Order items were not found."
    );
  }

  let productCostCents = 0;
  let deliveryCostCents = 0;
  let packagingCostCents = 0;
  let otherCostCents = 0;
  let itemsSubtotalCents = 0;

  for (const item of items) {
    const cost = getSnapshotCost(item);

    productCostCents += moneyCents(
      cost.productCost
    );

    deliveryCostCents += moneyCents(
      cost.deliveryCost
    );

    packagingCostCents += moneyCents(
      cost.packagingCost
    );

    otherCostCents += moneyCents(
      cost.otherCost
    );

    const subtotalCents = moneyCents(
      item.subtotal
    );

    if (
      subtotalCents === null ||
      subtotalCents < 0
    ) {
      throw new Error(
        "Invalid order item subtotal."
      );
    }

    itemsSubtotalCents += subtotalCents;
  }

  const orderTotalCents = moneyCents(
    order.total_amount
  );

  if (
    orderTotalCents === null ||
    orderTotalCents < 0
  ) {
    throw new Error(
      "Invalid order total."
    );
  }

  /*
   * The order's total_amount is the revenue.
   *
   * Product and other snapshot costs are deducted.
   *
   * If order total includes shipping charged to
   * the customer, that revenue remains included.
   *
   * Actual delivery cost is deducted separately.
   */

  const gatewayFeeCents = Math.round(
    orderTotalCents *
    settings.gatewayFeePercent /
    100
  );

  const grossProfitCents =
    orderTotalCents -
    productCostCents -
    deliveryCostCents -
    packagingCostCents -
    otherCostCents -
    gatewayFeeCents;

  return {
    orderTotal: fromCents(orderTotalCents),

    productCost: fromCents(productCostCents),

    deliveryCost: fromCents(deliveryCostCents),

    packagingCost: fromCents(packagingCostCents),

    otherCost: fromCents(otherCostCents),

    gatewayFee: fromCents(gatewayFeeCents),

    grossProfit: fromCents(
      Math.max(0, grossProfitCents)
    ),

    grossProfitCents:
      Math.max(0, grossProfitCents),

    itemsSubtotal: fromCents(
      itemsSubtotalCents
    )
  };
}

/* =====================================================
   COMMISSION GENERATION
===================================================== */

/**
 * Creates pending commissions for an eligible order.
 *
 * This function does not credit member wallets.
 *
 * It is exported for the admin order workflow.
 *
 * Duplicate order processing is blocked by:
 * - company_profit_ledger.order_id UNIQUE
 * - commission_ledger unique indexes
 * - conditional orders.commission_status update
 */

export async function createOrderCommission(
  env,
  orderId
) {
  if (!env.DB) {
    throw new Error(
      "Database connection unavailable."
    );
  }

  const id = Number(orderId);

  if (
    !Number.isSafeInteger(id) ||
    id <= 0
  ) {
    throw new Error("Invalid order ID.");
  }

  const eligibility = await getEligibleOrder(
    env,
    id
  );

  if (eligibility.error) {
    throw new Error(eligibility.error);
  }

  const order = eligibility.order;

  if (
    normalize(order.commission_status) === "pending" ||
    normalize(order.commission_status) === "released"
  ) {
    return {
      success: true,
      duplicate: true,
      message:
        "Commission has already been generated for this order."
    };
  }

  const settings = await getCommissionSettings(env);

  const profit = await calculateOrderProfit(
    env,
    order,
    settings
  );

  const profitCents = profit.grossProfitCents;

  const uplines = await getUplineMembers(
    env,
    order.user_id
  );

  const uplineByLevel = new Map();

  for (const member of uplines) {
    const level = Number(member.level);

    if (
      level >= 1 &&
      level <= 10 &&
      !uplineByLevel.has(level)
    ) {
      uplineByLevel.set(level, member);
    }
  }

  const timestamp = new Date().toISOString();

  const commissionRows = [];

  let totalScheduledCents = 0;
  let totalAllocatedCents = 0;

  for (let level = 1; level <= 10; level++) {
    const rate = Number(
      settings.rates[level - 1]
    );

    const amountCents = Math.round(
      profitCents * rate / 100
    );

    totalScheduledCents += amountCents;

    const beneficiary = uplineByLevel.get(level);

    if (!beneficiary) {
      continue;
    }

    totalAllocatedCents += amountCents;

    commissionRows.push({
      beneficiaryId: Number(beneficiary.id),
      level,
      rate,
      profitBase: fromCents(profitCents),
      amount: fromCents(amountCents)
    });
  }

  const unallocatedCents =
    Math.max(
      0,
      totalScheduledCents - totalAllocatedCents
    );

  const companyShareCents =
    Math.max(
      0,
      profitCents - totalScheduledCents
    );

  /*
   * Refund period:
   *
   * If refund_period_ends_at is present, commissions
   * remain pending until that date.
   *
   * No wallet credit is performed here.
   */

  const statements = [];

  statements.push(
    env.DB.prepare(`
      INSERT INTO company_profit_ledger (
        order_id,
        order_total,
        product_cost,
        delivery_cost,
        packaging_cost,
        other_cost,
        gateway_fee,
        gross_profit,
        total_commission,
        company_share,
        unallocated_commission,
        calculation_status,
        created_at,
        updated_at
      )
      SELECT
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        'calculated', ?, ?
      WHERE EXISTS (
        SELECT 1
        FROM orders
        WHERE id = ?
          AND status = 'delivered'
          AND payment_status = 'paid'
          AND commission_status = 'not_eligible'
          AND COALESCE(
            refund_status,
            'not_requested'
          ) != 'completed'
      )
    `).bind(
      id,
      profit.orderTotal,
      profit.productCost,
      profit.deliveryCost,
      profit.packagingCost,
      profit.otherCost,
      profit.gatewayFee,
      fromCents(profitCents),
      fromCents(totalScheduledCents),
      fromCents(companyShareCents),
      fromCents(unallocatedCents),
      timestamp,
      timestamp,
      id
    )
  );

  for (const row of commissionRows) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO commission_ledger (
          order_id,
          beneficiary_id,
          customer_id,
          level,
          rate_percent,
          profit_base,
          amount,
          status,
          created_at,
          updated_at
        )
        SELECT
          ?, ?, ?, ?, ?, ?, ?,
          'pending', ?, ?
        WHERE EXISTS (
          SELECT 1
          FROM company_profit_ledger
          WHERE order_id = ?
            AND calculation_status = 'calculated'
        )
      `).bind(
        id,
        row.beneficiaryId,
        order.user_id,
        row.level,
        row.rate,
        row.profitBase,
        row.amount,
        timestamp,
        timestamp,
        id
      )
    );
  }

  /*
   * Update order only if the profit ledger and
   * every expected commission record were created.
   */

  statements.push(
    env.DB.prepare(`
      UPDATE orders
      SET
        commission_status = 'pending',
        updated_at = ?
      WHERE id = ?
        AND status = 'delivered'
        AND payment_status = 'paid'
        AND commission_status = 'not_eligible'
        AND EXISTS (
          SELECT 1
          FROM company_profit_ledger
          WHERE order_id = ?
            AND calculation_status = 'calculated'
        )
        AND (
          SELECT COUNT(*)
          FROM commission_ledger
          WHERE order_id = ?
        ) = ?
    `).bind(
      timestamp,
      id,
      id,
      id,
      commissionRows.length
    )
  );

  /*
   * This guard is intentionally not used to silently
   * continue after partial inserts.
   *
   * D1 batch is transactional. If a UNIQUE constraint
   * or foreign-key constraint fails, the batch rolls back.
   */

  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error(
      "Commission generation batch failed:",
      error
    );

    const existing = await env.DB.prepare(`
      SELECT id
      FROM company_profit_ledger
      WHERE order_id = ?
      LIMIT 1
    `).bind(id).first();

    if (existing) {
      throw new Error(
        "Commission processing encountered an existing or incomplete ledger. Admin review is required."
      );
    }

    throw new Error(
      "Unable to generate commission for this order."
    );
  }

  const saved = await env.DB.prepare(`
    SELECT
      o.commission_status,
      p.gross_profit,
      p.total_commission,
      p.company_share,
      p.unallocated_commission,
      (
        SELECT COUNT(*)
        FROM commission_ledger c
        WHERE c.order_id = o.id
      ) AS commission_records
    FROM orders o
    LEFT JOIN company_profit_ledger p
      ON p.order_id = o.id
    WHERE o.id = ?
    LIMIT 1
  `).bind(id).first();

  if (
    !saved ||
    normalize(saved.commission_status) !== "pending" ||
    !saved.gross_profit && profitCents > 0
  ) {
    throw new Error(
      "Commission records could not be verified."
    );
  }

  return {
    success: true,
    orderId: id,
    orderNumber: order.order_number,

    grossProfit: Number(saved.gross_profit || 0),

    totalCommission: Number(
      saved.total_commission || 0
    ),

    companyShare: Number(
      saved.company_share || 0
    ),

    unallocatedCommission: Number(
      saved.unallocated_commission || 0
    ),

    commissionRecords: Number(
      saved.commission_records || 0
    ),

    status: saved.commission_status
  };
}

/* =====================================================
   MEMBER COMMISSION SUMMARY
   GET /api/commission/me
===================================================== */

async function getMemberCommission(
  env,
  headers,
  user
) {
  const result = await env.DB.prepare(`
    SELECT
      COALESCE(
        SUM(
          CASE
            WHEN status = 'credited'
            THEN amount
            ELSE 0
          END
        ),
        0
      ) AS total_earned,

      COALESCE(
        SUM(
          CASE
            WHEN status = 'pending'
            THEN amount
            ELSE 0
          END
        ),
        0
      ) AS total_pending,

      COALESCE(
        SUM(
          CASE
            WHEN status = 'reversed'
            THEN amount
            ELSE 0
          END
        ),
        0
      ) AS total_reversed,

      COUNT(*) AS total_records

    FROM commission_ledger
    WHERE beneficiary_id = ?
  `).bind(user.id).first();

  const historyResult = await env.DB.prepare(`
    SELECT
      c.id,
      c.order_id,
      c.customer_id,
      c.level,
      c.rate_percent,
      c.profit_base,
      c.amount,
      c.status,
      c.created_at,
      c.credited_at,

      o.order_number,

      customer.full_name AS customer_name,
      customer.email AS customer_email

    FROM commission_ledger c

    LEFT JOIN orders o
      ON o.id = c.order_id

    LEFT JOIN users customer
      ON customer.id = c.customer_id

    WHERE c.beneficiary_id = ?

    ORDER BY c.id DESC
    LIMIT 200
  `).bind(user.id).all();

  const history = (
    historyResult.results || []
  ).map(row => ({
    id: row.id,

    orderId: row.order_id,
    orderNumber: row.order_number || null,

    customerId: row.customer_id,
    customerMemberId: memberId(row.customer_id),

    customerName:
      row.customer_name || "Member",

    customerEmail:
      row.customer_email || null,

    level: Number(row.level),

    ratePercent: Number(
      row.rate_percent
    ),

    profitBase: Number(
      row.profit_base
    ),

    amount: Number(row.amount),

    status: row.status,

    createdAt: row.created_at,
    creditedAt: row.credited_at || null
  }));

  return json({
    success: true,

    income: {
      totalEarned: Number(
        result?.total_earned || 0
      ),

      totalPending: Number(
        result?.total_pending || 0
      ),

      totalReversed: Number(
        result?.total_reversed || 0
      ),

      totalRecords: Number(
        result?.total_records || 0
      )
    },

    history
  }, 200, headers);
}

/* =====================================================
   ADMIN: PROCESS ORDER COMMISSION
   POST /api/commission/process/:orderId
===================================================== */

async function processCommissionRoute(
  env,
  headers,
  orderId
) {
  try {
    const result = await createOrderCommission(
      env,
      orderId
    );

    return json({
      success: true,
      message: result.duplicate
        ? result.message
        : "Order commission calculated successfully.",
      commission: result
    }, 200, headers);

  } catch (error) {
    console.error(
      "Admin commission processing failed:",
      error
    );

    return json({
      success: false,
      message:
        error.message ||
        "Unable to process order commission."
    }, 409, headers);
  }
}

/* =====================================================
   MAIN ROUTER
===================================================== */

export async function handleCommissionRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (
    path !== "/api/commission/me" &&
    !/^\/api\/commission\/process\/[1-9]\d{0,14}$/.test(path)
  ) {
    return null;
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection unavailable."
    }, 503, headers);
  }

  const auth = await authenticateUser(
    request,
    env,
    authenticate,
    headers
  );

  if (auth.error) {
    return auth.error;
  }

  const user = auth.user;

  if (path === "/api/commission/me") {
    if (method !== "GET") {
      return json({
        success: false,
        message: "Method not allowed."
      }, 405, headers);
    }

    if (normalize(user.role) === "admin") {
      return json({
        success: false,
        message:
          "Administrator account does not have member commission history."
      }, 403, headers);
    }

    try {
      return await getMemberCommission(
        env,
        headers,
        user
      );
    } catch (error) {
      console.error(
        "Member commission loading failed:",
        error
      );

      return json({
        success: false,
        message: "Unable to load commission information."
      }, 500, headers);
    }
  }

  const match = path.match(
    /^\/api\/commission\/process\/([1-9]\d{0,14})$/
  );

  if (
    match &&
    method === "POST"
  ) {
    if (normalize(user.role) !== "admin") {
      return json({
        success: false,
        message:
          "Administrator permission required."
      }, 403, headers);
    }

    return processCommissionRoute(
      env,
      headers,
      Number(match[1])
    );
  }

  return json({
    success: false,
    message: "Commission API endpoint not found."
  }, 404, headers);
}
