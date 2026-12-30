
"use strict";

/**
 * RUBALIA NETWORK
 * Admin Products API Module
 * Cloudflare Workers + D1
 *
 * Routes:
 * GET    /api/products/admin/all
 * POST   /api/products
 * PUT    /api/products/:id
 * DELETE /api/products/:id  -> Archive product
 */

const PRODUCT_CATEGORIES = [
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

const PRODUCT_STATUSES = ["active", "draft", "archived"];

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

function validId(value) {
  return /^[1-9]\d{0,14}$/.test(String(value));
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
    number < 0
  ) {
    return null;
  }

  return number;
}

function validateProduct(body, existingProduct = null) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      error: "Invalid product information."
    };
  }

  const name = String(body.name ?? "").trim();
  const category = String(body.category ?? "").trim();
  const sku = String(body.sku ?? "").trim();
  const description = String(body.description ?? "").trim();

  if (!name) {
    return { error: "Product name is required." };
  }

  if (name.length > 180) {
    return { error: "Product name cannot exceed 180 characters." };
  }

  if (!category || category.length > 100) {
    return { error: "A valid product category is required." };
  }

  if (!PRODUCT_CATEGORIES.includes(category)) {
    if (
      !existingProduct ||
      existingProduct.category !== category
    ) {
      return { error: "Invalid product category." };
    }
  }

  if (sku.length > 80) {
    return { error: "SKU cannot exceed 80 characters." };
  }

  if (description.length > 5000) {
    return { error: "Description cannot exceed 5000 characters." };
  }

  const price = validMoney(body.price);
  const costPrice = validMoney(body.costPrice);
  const deliveryCost = validMoney(body.deliveryCost);
  const packagingCost = validMoney(body.packagingCost);
  const otherCost = validMoney(body.otherCost);
  const stock = validStock(body.stock);

  if (price === null) {
    return { error: "Selling price is invalid." };
  }

  if (costPrice === null) {
    return { error: "Cost price is invalid." };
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

  if (stock === null) {
    return { error: "Stock must be a non-negative whole number." };
  }

  const status = String(body.status ?? "draft").trim().toLowerCase();

  if (!PRODUCT_STATUSES.includes(status)) {
    return { error: "Invalid product status." };
  }

  return {
    product: {
      name,
      category,
      sku: sku || null,
      description: description || null,
      price,
      stock,
      status,
      cost_price: costPrice,
      delivery_cost: deliveryCost,
      packaging_cost: packagingCost,
      other_cost: otherCost
    }
  };
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

export async function handleAdminProducts(
  request,
  env,
  headers,
  adminUser
) {
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const path = url.pathname;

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
    // =====================================================
    // GET ALL PRODUCTS
    // GET /api/products/admin/all
    // =====================================================

    if (
      path === "/api/products/admin/all" &&
      method === "GET"
    ) {
      const result = await env.DB.prepare(`
        SELECT
          id,
          name,
          category,
          sku,
          description,
          price,
          stock,
          status,
          cost_price,
          delivery_cost,
          packaging_cost,
          other_cost,
          created_at,
          updated_at
        FROM products
        ORDER BY id DESC
        LIMIT 5000
      `).all();

      return json({
        success: true,
        products: result.results || []
      }, 200, headers);
    }

    // =====================================================
    // CREATE PRODUCT
    // POST /api/products
    // =====================================================

    if (
      path === "/api/products" &&
      method === "POST"
    ) {
      const body = await readJson(request);
      const validation = validateProduct(body);

      if (validation.error) {
        return json({
          success: false,
          message: validation.error
        }, 400, headers);
      }

      const p = validation.product;

      try {
        const result = await env.DB.prepare(`
          INSERT INTO products (
            name,
            category,
            sku,
            description,
            price,
            stock,
            status,
            cost_price,
            delivery_cost,
            packaging_cost,
            other_cost
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          p.name,
          p.category,
          p.sku,
          p.description,
          p.price,
          p.stock,
          p.status,
          p.cost_price,
          p.delivery_cost,
          p.packaging_cost,
          p.other_cost
        ).run();

        return json({
          success: true,
          message: "Product created successfully.",
          product_id: result.meta?.last_row_id ?? null
        }, 201, headers);

      } catch (error) {
        if (
          String(error.message || "").toLowerCase().includes("unique")
        ) {
          return json({
            success: false,
            message: "This SKU is already assigned to another product."
          }, 409, headers);
        }

        throw error;
      }
    }

    // =====================================================
    // UPDATE PRODUCT
    // PUT /api/products/:id
    // =====================================================

    const updateMatch = path.match(/^\/api\/products\/([1-9]\d{0,14})$/);

    if (updateMatch && method === "PUT") {
      const id = updateMatch[1];

      const existing = await env.DB.prepare(`
        SELECT id, category
        FROM products
        WHERE id = ?
        LIMIT 1
      `).bind(id).first();

      if (!existing) {
        return json({
          success: false,
          message: "Product not found."
        }, 404, headers);
      }

      const body = await readJson(request);
      const validation = validateProduct(body, existing);

      if (validation.error) {
        return json({
          success: false,
          message: validation.error
        }, 400, headers);
      }

      const p = validation.product;

      try {
        await env.DB.prepare(`
          UPDATE products
          SET
            name = ?,
            category = ?,
            sku = ?,
            description = ?,
            price = ?,
            stock = ?,
            status = ?,
            cost_price = ?,
            delivery_cost = ?,
            packaging_cost = ?,
            other_cost = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?
        `).bind(
          p.name,
          p.category,
          p.sku,
          p.description,
          p.price,
          p.stock,
          p.status,
          p.cost_price,
          p.delivery_cost,
          p.packaging_cost,
          p.other_cost,
          id
        ).run();

        return json({
          success: true,
          message: "Product updated successfully."
        }, 200, headers);

      } catch (error) {
        if (
          String(error.message || "").toLowerCase().includes("unique")
        ) {
          return json({
            success: false,
            message: "This SKU is already assigned to another product."
          }, 409, headers);
        }

        throw error;
      }
    }

    // =====================================================
    // ARCHIVE PRODUCT
    // DELETE /api/products/:id
    //
    // Product is not physically deleted.
    // Status changes to archived.
    // =====================================================

    if (updateMatch && method === "DELETE") {
      const id = updateMatch[1];

      const result = await env.DB.prepare(`
        UPDATE products
        SET
          status = 'archived',
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ?
          AND status != 'archived'
      `).bind(id).run();

      if (!result.meta?.changes) {
        const existing = await env.DB.prepare(`
          SELECT id, status
          FROM products
          WHERE id = ?
          LIMIT 1
        `).bind(id).first();

        if (!existing) {
          return json({
            success: false,
            message: "Product not found."
          }, 404, headers);
        }

        return json({
          success: true,
          message: "Product is already archived."
        }, 200, headers);
      }

      return json({
        success: true,
        message: "Product archived successfully."
      }, 200, headers);
    }

    // =====================================================
    // METHOD NOT ALLOWED / UNKNOWN PRODUCT ROUTE
    // =====================================================

    if (
      path === "/api/products" ||
      path === "/api/products/admin/all" ||
      updateMatch
    ) {
      return json({
        success: false,
        message: "Method not allowed."
      }, 405, headers);
    }

    return json({
      success: false,
      message: "Product API endpoint not found."
    }, 404, headers);

  } catch (error) {
    console.error("Admin products API error:", error);

    return json({
      success: false,
      message: "Unable to process product request."
    }, 500, headers);
  }
}
