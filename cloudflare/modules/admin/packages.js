
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Packages API
 * Cloudflare Workers + D1
 *
 * Routes:
 * GET    /api/packages/admin/all
 * POST   /api/packages
 * PUT    /api/packages/:id
 * PATCH  /api/packages/:id/status
 * DELETE /api/packages/:id
 */

const PACKAGE_CATEGORIES = [
  "Beauty & Cosmetics",
  "Health & Wellness",
  "Personal Care",
  "Home & Kitchen",
  "Food & Grocery",
  "Fashion & Clothing",
  "Electronics & Gadgets",
  "Baby & Kids",
  "Household Products",
  "Lifestyle & Accessories"
];

const PACKAGE_STATUSES = [
  "draft",
  "active",
  "inactive",
  "archived"
];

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
  ) {
    return null;
  }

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

function validStock(value) {
  const number = Number(value);

  if (
    !Number.isSafeInteger(number) ||
    number < 0 ||
    number > 2147483647
  ) {
    return null;
  }

  return number;
}

function safeImageUrl(value) {
  const text = String(value ?? "").trim();

  if (!text || text.length > 2000) return null;

  try {
    const url = new URL(text);

    if (
      url.protocol !== "https:" &&
      url.protocol !== "http:"
    ) {
      return null;
    }

    return url.toString();
  } catch {
    return null;
  }
}

async function readJson(request) {
  try {
    const length = Number(
      request.headers.get("Content-Length") || 0
    );

    if (length > 20000) return null;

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

function normalizeProductIds(body) {
  let ids;

  if (Array.isArray(body.productIds)) {
    ids = body.productIds;
  } else {
    ids = [
      body.product1Id ?? null,
      body.product2Id ?? null,
      body.product3Id ?? null
    ];
  }

  ids = ids
    .filter(value => value !== null && value !== "")
    .map(value => Number(value));

  if (
    ids.length < 1 ||
    ids.length > 3 ||
    ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
    new Set(ids).size !== ids.length
  ) {
    return null;
  }

  return ids;
}

function validatePackage(body, existing = null) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    return { error: "Invalid package information." };
  }

  const name = String(body.name ?? "").trim();
  const category = String(body.category ?? "").trim();
  const description = String(body.description ?? "").trim();

  if (name.length < 2 || name.length > 180) {
    return {
      error: "Package name must be between 2 and 180 characters."
    };
  }

  if (!category || category.length > 100) {
    return {
      error: "A valid package category is required."
    };
  }

  if (
    !PACKAGE_CATEGORIES.includes(category) &&
    (!existing || existing.category !== category)
  ) {
    return { error: "Invalid package category." };
  }

  if (description.length > 5000) {
    return {
      error: "Description cannot exceed 5000 characters."
    };
  }

  const imageUrl = safeImageUrl(body.imageUrl);

  if (
    String(body.imageUrl ?? "").trim() &&
    !imageUrl
  ) {
    return { error: "Invalid package image URL." };
  }

  const price = validMoney(body.price);
  const stock = validStock(body.stock);
  const deliveryCost = validMoney(body.deliveryCost);
  const packagingCost = validMoney(body.packagingCost);
  const otherCost = validMoney(body.otherCost);

  if (price === null) {
    return { error: "Package selling price is invalid." };
  }

  if (stock === null) {
    return {
      error: "Stock must be a non-negative whole number."
    };
  }

  if (deliveryCost === null) {
    return { error: "Delivery cost is invalid." };
  }

  if (packagingCost === null) {
    return { error: "Packaging cost is invalid." };
  }

  if (otherCost === null) {
    return { error: "Other cost is invalid." };
  }

  const productIds = normalizeProductIds(body);

  if (!productIds) {
    return {
      error: "Select one to three different products."
    };
  }

  return {
    package: {
      name,
      category,
      description: description || null,
      image_url: imageUrl,
      productIds,
      product_1_id: productIds[0] || null,
      product_2_id: productIds[1] || null,
      product_3_id: productIds[2] || null,
      price,
      stock,
      delivery_cost: deliveryCost,
      packaging_cost: packagingCost,
      other_cost: otherCost
    }
  };
}

async function getActiveProducts(env, ids) {
  const placeholders = ids.map(() => "?").join(",");

  const result = await env.DB.prepare(`
    SELECT
      id,
      name,
      sku,
      category,
      price,
      stock,
      status,
      cost_price,
      delivery_cost,
      packaging_cost,
      other_cost
    FROM products
    WHERE id IN (${placeholders})
      AND status = 'active'
  `).bind(...ids).all();

  const products = result.results || [];

  if (products.length !== ids.length) {
    return null;
  }

  const byId = new Map(
    products.map(product => [Number(product.id), product])
  );

  return ids.map(id => byId.get(id));
}

/**
 * Package cost calculation:
 *
 * Product component cost =
 *   Sum of each selected product's:
 *   purchase cost + delivery + packaging + other cost
 *
 * Total package cost =
 *   Product component cost +
 *   Package delivery +
 *   Package packaging +
 *   Package other cost
 */
function calculateCosts(item, products) {
  const componentProductCost = products.reduce(
    (total, product) => {
      const purchaseCost = Number(product.cost_price || 0);
      const productDelivery = Number(product.delivery_cost || 0);
      const productPackaging = Number(product.packaging_cost || 0);
      const productOther = Number(product.other_cost || 0);

      return (
        total +
        purchaseCost +
        productDelivery +
        productPackaging +
        productOther
      );
    },
    0
  );

  const deliveryCost = Number(item.delivery_cost || 0);
  const packagingCost = Number(item.packaging_cost || 0);
  const otherCost = Number(item.other_cost || 0);

  const totalCost =
    componentProductCost +
    deliveryCost +
    packagingCost +
    otherCost;

  const sellingPrice = Number(item.price || 0);

  return {
    componentProductCost: Math.round(componentProductCost * 100) / 100,
    deliveryCost,
    packagingCost,
    otherCost,
    totalCost: Math.round(totalCost * 100) / 100,
    estimatedProfit: Math.round(
      (sellingPrice - totalCost) * 100
    ) / 100
  };
}

async function loadPackageProducts(env, item) {
  const ids = [
    item.product_1_id,
    item.product_2_id,
    item.product_3_id
  ].filter(value => value !== null && value !== undefined);

  if (!ids.length) return [];

  const placeholders = ids.map(() => "?").join(",");

  const result = await env.DB.prepare(`
    SELECT
      id,
      name,
      sku,
      category,
      price,
      stock,
      status,
      cost_price,
      delivery_cost,
      packaging_cost,
      other_cost
    FROM products
    WHERE id IN (${placeholders})
  `).bind(...ids).all();

  const byId = new Map(
    (result.results || []).map(product => [
      Number(product.id),
      product
    ])
  );

  return ids
    .map(id => byId.get(Number(id)))
    .filter(Boolean);
}

async function getPackageResponse(env, rows) {
  const packages = [];

  for (const item of rows) {
    const products = await loadPackageProducts(env, item);

    packages.push({
      ...item,
      products,
      costs: calculateCosts(item, products)
    });
  }

  return packages;
}

async function handleGetAll(env, headers) {
  const result = await env.DB.prepare(`
    SELECT
      id,
      name,
      category,
      description,
      image_url,
      product_1_id,
      product_2_id,
      product_3_id,
      price,
      stock,
      delivery_cost,
      packaging_cost,
      other_cost,
      status,
      created_at,
      updated_at
    FROM packages
    ORDER BY id DESC
    LIMIT 5000
  `).all();

  const packages = await getPackageResponse(
    env,
    result.results || []
  );

  return json({
    success: true,
    packages
  }, 200, headers);
}

async function handleCreate(request, env, headers) {
  const body = await readJson(request);
  const validation = validatePackage(body);

  if (validation.error) {
    return json({
      success: false,
      message: validation.error
    }, 400, headers);
  }

  const p = validation.package;

  const products = await getActiveProducts(
    env,
    p.productIds
  );

  if (!products) {
    return json({
      success: false,
      message: "One or more selected products are unavailable or inactive."
    }, 400, headers);
  }

  const result = await env.DB.prepare(`
    INSERT INTO packages (
      name,
      category,
      description,
      image_url,
      product_1_id,
      product_2_id,
      product_3_id,
      price,
      stock,
      delivery_cost,
      packaging_cost,
      other_cost,
      status
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')
  `).bind(
    p.name,
    p.category,
    p.description,
    p.image_url,
    p.product_1_id,
    p.product_2_id,
    p.product_3_id,
    p.price,
    p.stock,
    p.delivery_cost,
    p.packaging_cost,
    p.other_cost
  ).run();

  return json({
    success: true,
    message: "Package created successfully.",
    package_id: result.meta?.last_row_id ?? null
  }, 201, headers);
}

async function handleUpdate(request, env, headers, id) {
  const existing = await env.DB.prepare(`
    SELECT id, category
    FROM packages
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  if (!existing) {
    return json({
      success: false,
      message: "Package not found."
    }, 404, headers);
  }

  const body = await readJson(request);
  const validation = validatePackage(body, existing);

  if (validation.error) {
    return json({
      success: false,
      message: validation.error
    }, 400, headers);
  }

  const p = validation.package;

  const products = await getActiveProducts(
    env,
    p.productIds
  );

  if (!products) {
    return json({
      success: false,
      message: "One or more selected products are unavailable or inactive."
    }, 400, headers);
  }

  await env.DB.prepare(`
    UPDATE packages
    SET
      name = ?,
      category = ?,
      description = ?,
      image_url = ?,
      product_1_id = ?,
      product_2_id = ?,
      product_3_id = ?,
      price = ?,
      stock = ?,
      delivery_cost = ?,
      packaging_cost = ?,
      other_cost = ?,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ?
  `).bind(
    p.name,
    p.category,
    p.description,
    p.image_url,
    p.product_1_id,
    p.product_2_id,
    p.product_3_id,
    p.price,
    p.stock,
    p.delivery_cost,
    p.packaging_cost,
    p.other_cost,
    id
  ).run();

  return json({
    success: true,
    message: "Package updated successfully."
  }, 200, headers);
}

async function handleStatus(request, env, headers, id) {
  const body = await readJson(request);
  const status = String(body?.status || "")
    .trim()
    .toLowerCase();

  if (!PACKAGE_STATUSES.includes(status)) {
    return json({
      success: false,
      message: "Invalid package status."
    }, 400, headers);
  }

  const existing = await env.DB.prepare(`
    SELECT id
    FROM packages
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  if (!existing) {
    return json({
      success: false,
      message: "Package not found."
    }, 404, headers);
  }

  await env.DB.prepare(`
    UPDATE packages
    SET
      status = ?,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ?
  `).bind(status, id).run();

  return json({
    success: true,
    message: "Package status updated successfully."
  }, 200, headers);
}

async function handleArchive(env, headers, id) {
  const existing = await env.DB.prepare(`
    SELECT id, status
    FROM packages
    WHERE id = ?
    LIMIT 1
  `).bind(id).first();

  if (!existing) {
    return json({
      success: false,
      message: "Package not found."
    }, 404, headers);
  }

  if (existing.status === "archived") {
    return json({
      success: true,
      message: "Package is already archived."
    }, 200, headers);
  }

  await env.DB.prepare(`
    UPDATE packages
    SET
      status = 'archived',
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ?
  `).bind(id).run();

  return json({
    success: true,
    message: "Package archived successfully."
  }, 200, headers);
}

export async function handleAdminPackages(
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
      path === "/api/packages/admin/all" &&
      method === "GET"
    ) {
      return await handleGetAll(env, headers);
    }

    if (
      path === "/api/packages" &&
      method === "POST"
    ) {
      return await handleCreate(request, env, headers);
    }

    const statusMatch = path.match(
      /^\/api\/packages\/([1-9]\d{0,14})\/status$/
    );

    if (statusMatch && method === "PATCH") {
      return await handleStatus(
        request,
        env,
        headers,
        statusMatch[1]
      );
    }

    const itemMatch = path.match(
      /^\/api\/packages\/([1-9]\d{0,14})$/
    );

    if (itemMatch && method === "PUT") {
      return await handleUpdate(
        request,
        env,
        headers,
        itemMatch[1]
      );
    }

    if (itemMatch && method === "DELETE") {
      return await handleArchive(
        env,
        headers,
        itemMatch[1]
      );
    }

    if (
      path === "/api/packages" ||
      path.startsWith("/api/packages/")
    ) {
      return json({
        success: false,
        message: "Package API endpoint not found or method not allowed."
      }, 404, headers);
    }

    return null;

  } catch (error) {
    console.error("Admin packages API error:", error);

    return json({
      success: false,
      message: "Unable to process package request."
    }, 500, headers);
  }
}
