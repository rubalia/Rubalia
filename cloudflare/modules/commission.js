
"use strict";

/**
 * RUBALIA NETWORK
 * Commission Management Module
 * Cloudflare Workers + D1
 *
 * Member:
 * GET /api/commission/me
 *
 * Admin commission processing:
 * TEMPORARILY DISABLED
 *
 * Commission calculation must remain disabled until
 * order_items.cost_snapshot is verified against the
 * actual checkout/order creation implementation.
 */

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

    orderNumber:
      row.order_number || null,

    customerId: row.customer_id,

    customerMemberId:
      memberId(row.customer_id),

    customerName:
      row.customer_name || "Member",

    customerEmail:
      row.customer_email || null,

    level: Number(row.level),

    ratePercent:
      Number(row.rate_percent),

    profitBase:
      Number(row.profit_base),

    amount:
      Number(row.amount),

    status:
      row.status,

    createdAt:
      row.created_at,

    creditedAt:
      row.credited_at || null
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

  const isMemberRoute =
    path === "/api/commission/me";

  const isProcessRoute =
    /^\/api\/commission\/process\/[1-9]\d{0,14}$/.test(path);

  if (!isMemberRoute && !isProcessRoute) {
    return null;
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection unavailable."
    }, 503, headers);
  }

  /*
   * Commission generation is intentionally disabled.
   *
   * This check is performed before authentication
   * because the endpoint is unavailable to everyone.
   *
   * No database write is performed here.
   */

  if (isProcessRoute) {
    return json({
      success: false,
      message:
        "Commission processing is temporarily disabled until order cost_snapshot is verified."
    }, 410, headers);
  }

  if (method !== "GET") {
    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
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
      message:
        "Unable to load commission information."
    }, 500, headers);
  }
}
