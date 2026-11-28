// =============================================================================
// FILE 2 OF 5: cashbook-api/routes-inventory.js
// PRODUCTS, BRANCHES, DEDICATED OPENING STOCK, YARN, TRANSFERS, WASTE, ADJUSTMENTS & WAREHOUSE STOCK-IN
// Version: 4.3.3 (Added Main Warehouse Direct Stock-In & Bulk Import Endpoints)
// =============================================================================

import {
    jsonResponse,
    errorResponse,
    getMyanmarTodayDate,
    getMyanmarYearUtcBounds,
    roundKyat,
    roundQty,
    getQueryYear,
    can,
    requirePermission,
    resolveBranchId,
    normalizeShopCategory,
    getCategoryPrefix,
    generateProductCodes,
    generateUniqueInvoice,
    createStockMovementStmt,
    logAudit,
    HIGH_VALUE_ADJUSTMENT_THRESHOLD_KYAT
} from "./utils.js";

function sanitizeProductForRole(productRow, canViewCost) {
    const clean = {
        ...productRow,
        shop_category: normalizeShopCategory(productRow.shop_category, productRow.category),
        retail_price: roundKyat(productRow.retail_price || 0),
        wholesale_price: roundKyat(productRow.wholesale_price || 0),
        alert_quantity: roundQty(productRow.alert_quantity ?? 5),
        quantity: roundQty(productRow.quantity || 0),
        stock: roundQty(productRow.quantity || 0)
    };
    if (canViewCost) {
        clean.cost_price = roundKyat(productRow.cost_price || 0);
    } else {
        delete clean.cost_price;
    }
    return clean;
}

function buildProductSignature({ shopCategory, category, itemName, pattern, color, size }) {
    return [
        normalizeShopCategory(shopCategory, category),
        String(category || "").trim().toLowerCase(),
        String(itemName || "").trim().toLowerCase(),
        String(pattern || "").trim().toLowerCase(),
        String(color || "").trim().toLowerCase(),
        String(size || "ထည်").trim().toLowerCase()
    ].join("|");
}

function resolveRowBranchId(rawBranchInput, branchesList, fallbackBranchId = null) {
    if (rawBranchInput !== undefined && rawBranchInput !== null && String(rawBranchInput).trim() !== "") {
        const s = String(rawBranchInput).trim();
        const lower = s.toLowerCase();

        // Direct ID match
        const byId = branchesList.find(b => String(b.id) === s);
        if (byId) return Number(byId.id);

        // Code match (MAIN, SH1..SH4, WH)
        const byCode = branchesList.find(b => String(b.code || "").trim().toLowerCase() === lower);
        if (byCode) return Number(byCode.id);

        // Exact or partial Name match (including Warehouse aliases)
        const byName = branchesList.find(b => {
            const bName = String(b.name || "").trim().toLowerCase();
            return bName === lower || bName.includes(lower) || lower.includes(bName);
        });
        if (byName) return Number(byName.id);

        if (lower.includes("warehouse") || lower.includes("ဂိုဒေါင်") || lower === "wh") {
            const wh = branchesList.find(b => String(b.type || "").toLowerCase() === "warehouse");
            if (wh) return Number(wh.id);
        }
    }
    return fallbackBranchId ? Number(fallbackBranchId) : null;
}

function isWarehouseRecord(branchRow) {
    if (!branchRow) return false;
    return String(branchRow.type || "").trim().toLowerCase() === "warehouse" ||
        String(branchRow.code || "").trim().toUpperCase() === "WH";
}

export async function handleInventoryRoutes(request, env, url, path, method, auth) {
    const currentUserId = Number(auth.uid);
    const currentUserRole = auth.role;
    const userBranchId = Number(auth.branch_id || 1);
    const canViewCost = can(auth, "product.view_cost");

    // =========================================================================
    // 1. BRANCHES API (Includes Location #6 Main Warehouse)
    // =========================================================================
    if (path === "/api/branches" && method === "GET") {
        if (currentUserRole === "cashier") {
            const { results } = await env.DB.prepare(`
                SELECT id, code, name, type, phone, address, is_active
                FROM branches
                WHERE id = ? AND is_active = 1
            `).bind(userBranchId).all();
            return jsonResponse(results || []);
        }

        const { results } = await env.DB.prepare(`
            SELECT id, code, name, type, phone, address, is_active
            FROM branches
            WHERE is_active = 1
            ORDER BY id ASC
        `).all();
        return jsonResponse(results || []);
    }

    // =========================================================================
    // 2. PRODUCTS MASTER & BRANCH INVENTORY (Supports ?shop_category=stock|yarn)
    // =========================================================================
    if (path === "/api/products" && method === "GET") {
        const requestedBranch = url.searchParams.get("branch_id");
        const resolvedBranch = resolveBranchId(auth, requestedBranch, { allowAllForAdmin: true });
        const categoryFilter = url.searchParams.get("category");
        const shopCategoryParam = String(url.searchParams.get("shop_category") || "").trim().toLowerCase();
        const searchFilter = url.searchParams.get("q") || url.searchParams.get("search");
        const includeInactive = url.searchParams.get("include_inactive") === "1" && can(auth, "product.update");

        const whereClauses = [];
        const bindings = [];

        if (!includeInactive) {
            whereClauses.push("p.is_active = 1");
        }
        if (shopCategoryParam === "stock") {
            whereClauses.push("(COALESCE(p.shop_category, 'stock') = 'stock' AND LOWER(COALESCE(p.category, '')) NOT LIKE '%ချည်%' AND LOWER(COALESCE(p.category, '')) NOT LIKE '%yarn%')");
        } else if (shopCategoryParam === "yarn") {
            whereClauses.push("(COALESCE(p.shop_category, 'stock') = 'yarn' OR LOWER(COALESCE(p.category, '')) LIKE '%ချည်%' OR LOWER(COALESCE(p.category, '')) LIKE '%yarn%')");
        }
        if (categoryFilter && String(categoryFilter).trim() !== "") {
            whereClauses.push("p.category = ?");
            bindings.push(String(categoryFilter).trim());
        }
        if (searchFilter && String(searchFilter).trim() !== "") {
            const likeTerm = `%${String(searchFilter).trim()}%`;
            whereClauses.push("(p.item_name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ? OR p.category LIKE ?)");
            bindings.push(likeTerm, likeTerm, likeTerm, likeTerm);
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

        let sql = "";
        let queryBindings = [];

        if (resolvedBranch === "ALL") {
            sql = `
                SELECT 
                    p.id, p.sku, p.barcode, COALESCE(p.shop_category, 'stock') AS shop_category,
                    p.category, p.item_name, p.pattern, p.size, p.color,
                    p.product_type, p.cost_price, p.retail_price, p.wholesale_price, p.alert_quantity,
                    p.is_active, p.created_at,
                    COALESCE(SUM(bi.quantity), 0) AS quantity
                FROM products p
                LEFT JOIN branch_inventory bi ON p.id = bi.product_id
                ${whereSql}
                GROUP BY p.id
                ORDER BY p.category ASC, p.item_name ASC, p.id DESC
            `;
            queryBindings = [...bindings];
        } else {
            sql = `
                SELECT 
                    p.id, p.sku, p.barcode, COALESCE(p.shop_category, 'stock') AS shop_category,
                    p.category, p.item_name, p.pattern, p.size, p.color,
                    p.product_type, p.cost_price, p.retail_price, p.wholesale_price, p.alert_quantity,
                    p.is_active, p.created_at,
                    ? AS branch_id,
                    COALESCE(bi.quantity, 0) AS quantity
                FROM products p
                LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
                ${whereSql}
                ORDER BY p.category ASC, p.item_name ASC, p.id DESC
            `;
            queryBindings = [Number(resolvedBranch), Number(resolvedBranch), ...bindings];
        }

        const { results } = await env.DB.prepare(sql).bind(...queryBindings).all();
        const sanitized = (results || []).map(r => sanitizeProductForRole(r, canViewCost));
        return jsonResponse(sanitized);
    }

    if (path === "/api/products" && method === "POST") {
        requirePermission(auth, "product.create", "ပစ္စည်းအသစ် ဖန်တီးခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const body = await request.json().catch(() => ({}));
        const category = String(body.category || "").trim();
        const itemName = String(body.item_name ?? body.itemName ?? "").trim();
        const shopCategory = normalizeShopCategory(body.shop_category ?? body.shopCategory, category);

        if (!category || !itemName) {
            return errorResponse("ပစ္စည်းအမျိုးအစား (category) နှင့် ပစ္စည်းအမည် (item_name) မဖြစ်မနေ လိုအပ်ပါသည်", 400);
        }

        const pattern = body.pattern && String(body.pattern).trim() !== "" ? String(body.pattern).trim() : null;
        const color = body.color && String(body.color).trim() !== "" ? String(body.color).trim() : null;
        const defaultUnit = shopCategory === "yarn" ? "ပေါင်" : "ထည်";
        const size = body.size && String(body.size).trim() !== "" ? String(body.size).trim() : defaultUnit;
        const rawProdType = String(body.product_type ?? body.productType ?? "").toLowerCase();
        const productType = ["manufactured", "trading"].includes(rawProdType) ? rawProdType : "manufactured";

        const costPrice = roundKyat(body.cost_price ?? body.costPrice ?? 0);
        const retailPrice = roundKyat(body.retail_price ?? body.retailPrice ?? 0);
        const wholesalePrice = roundKyat(body.wholesale_price ?? body.wholesalePrice ?? retailPrice);
        const alertQuantity = roundQty(body.alert_quantity ?? body.alertQuantity ?? (shopCategory === "yarn" ? 10 : 5));

        if (costPrice < 0 || retailPrice < 0 || wholesalePrice < 0 || alertQuantity < 0) {
            return errorResponse("ဈေးနှုန်းနှင့် သတိပေးအရေအတွက်များသည် သုညအောက် မငယ်ရပါ", 400);
        }

        const { sku, barcode } = await generateProductCodes(
            env.DB,
            category,
            body.sku,
            body.barcode,
            shopCategory
        );

        const dup = await env.DB.prepare(`
            SELECT id FROM products
            WHERE (sku IS NOT NULL AND sku = ?) OR (barcode IS NOT NULL AND barcode = ?)
            LIMIT 1
        `).bind(sku, barcode).first();

        if (dup) {
            return errorResponse("SKU သို့မဟုတ် Barcode သည် အခြားပစ္စည်းတစ်ခုတွင် အသုံးပြုထားပြီး ဖြစ်နေပါသည်", 409);
        }

        const res = await env.DB.prepare(`
            INSERT INTO products (
                sku, barcode, shop_category, category, item_name, pattern, size, color,
                product_type, cost_price, retail_price, wholesale_price, alert_quantity, is_active
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).bind(
            sku, barcode, shopCategory, category, itemName, pattern, size, color,
            productType, costPrice, retailPrice, wholesalePrice, alertQuantity
        ).run();

        const newProductId = res.meta.last_row_id;

        await logAudit(env.DB, {
            branchId: userBranchId,
            userId: currentUserId,
            action: "CREATE_PRODUCT",
            tableName: "products",
            recordId: newProductId,
            details: { sku, barcode, shop_category: shopCategory, category, item_name: itemName }
        });

        return jsonResponse({
            id: newProductId,
            sku,
            barcode,
            shop_category: shopCategory,
            message: `ပစ္စည်း Master (${sku}) သိမ်းဆည်းပြီးပါပြီ`
        }, 201);
    }

    if (path.startsWith("/api/products/") && path !== "/api/products/bulk" && method === "PUT") {
        requirePermission(auth, "product.update", "ပစ္စည်းအချက်အလက် ပြင်ဆင်ခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const productId = Number(path.split("/").pop());
        if (!productId) return errorResponse("ပစ္စည်း ID မမှန်ကန်ပါ", 400);

        const body = await request.json().catch(() => ({}));

        if (body.quantity !== undefined || body.initial_stock !== undefined || body.initialStock !== undefined || body.opening_stock !== undefined || body.openingStock !== undefined) {
            return errorResponse(
                "ပစ္စည်းအချက်အလက် ပြင်ဆင်ရာတွင် လက်ကျန်စတော့ (quantity) ကို တိုက်ရိုက်ပြင်ဆင်ခွင့် မရှိပါ။ Opening Stock သို့မဟုတ် Stock Adjustment စနစ်ကို အသုံးပြုပါ။",
                400
            );
        }

        const existing = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first();
        if (!existing) return errorResponse("ပစ္စည်း ရှာမတွေ့ပါ", 404);

        const category = String(body.category ?? existing.category ?? "").trim();
        const itemName = String(body.item_name ?? body.itemName ?? existing.item_name ?? "").trim();
        if (!category || !itemName) {
            return errorResponse("ပစ္စည်းအမျိုးအစားနှင့် အမည် မဖြစ်မနေ လိုအပ်ပါသည်", 400);
        }

        const shopCategory = body.shop_category !== undefined || body.shopCategory !== undefined
            ? normalizeShopCategory(body.shop_category ?? body.shopCategory, category)
            : normalizeShopCategory(existing.shop_category, category);

        let sku = body.sku !== undefined
            ? (body.sku && String(body.sku).trim() !== "" ? String(body.sku).trim() : existing.sku)
            : existing.sku;
        let barcode = body.barcode !== undefined
            ? (body.barcode && String(body.barcode).trim() !== "" ? String(body.barcode).trim() : existing.barcode)
            : existing.barcode;

        if (!sku || !barcode) {
            const generated = await generateProductCodes(env.DB, category, sku, barcode, shopCategory);
            sku = generated.sku;
            barcode = generated.barcode;
        }

        const pattern = body.pattern !== undefined
            ? (body.pattern && String(body.pattern).trim() !== "" ? String(body.pattern).trim() : null)
            : existing.pattern;
        const color = body.color !== undefined
            ? (body.color && String(body.color).trim() !== "" ? String(body.color).trim() : null)
            : existing.color;
        const size = body.size !== undefined && String(body.size).trim() !== ""
            ? String(body.size).trim()
            : existing.size;

        const costPrice = (body.cost_price !== undefined || body.costPrice !== undefined)
            ? roundKyat(body.cost_price ?? body.costPrice)
            : roundKyat(existing.cost_price);
        const retailPrice = (body.retail_price !== undefined || body.retailPrice !== undefined)
            ? roundKyat(body.retail_price ?? body.retailPrice)
            : roundKyat(existing.retail_price);
        const wholesalePrice = (body.wholesale_price !== undefined || body.wholesalePrice !== undefined)
            ? roundKyat(body.wholesale_price ?? body.wholesalePrice)
            : roundKyat(existing.wholesale_price);
        const alertQuantity = (body.alert_quantity !== undefined || body.alertQuantity !== undefined)
            ? roundQty(body.alert_quantity ?? body.alertQuantity)
            : roundQty(existing.alert_quantity);

        if (costPrice < 0 || retailPrice < 0 || wholesalePrice < 0 || alertQuantity < 0) {
            return errorResponse("ဈေးနှုန်းနှင့် သတိပေးအရေအတွက်များသည် သုညအောက် မငယ်ရပါ", 400);
        }

        if (sku || barcode) {
            const dup = await env.DB.prepare(`
                SELECT id FROM products
                WHERE ((sku IS NOT NULL AND sku = ?) OR (barcode IS NOT NULL AND barcode = ?))
                  AND id != ?
                LIMIT 1
            `).bind(sku || "__NONE__", barcode || "__NONE__", productId).first();

            if (dup) {
                return errorResponse("SKU သို့မဟုတ် Barcode သည် အခြားပစ္စည်းတစ်ခုတွင် အသုံးပြုထားပြီး ဖြစ်နေပါသည်", 409);
            }
        }

        await env.DB.prepare(`
            UPDATE products SET
                sku = ?, barcode = ?, shop_category = ?, category = ?, item_name = ?, pattern = ?, size = ?, color = ?,
                cost_price = ?, retail_price = ?, wholesale_price = ?, alert_quantity = ?
            WHERE id = ?
        `).bind(
            sku, barcode, shopCategory, category, itemName, pattern, size, color,
            costPrice, retailPrice, wholesalePrice, alertQuantity, productId
        ).run();

        await logAudit(env.DB, {
            branchId: userBranchId,
            userId: currentUserId,
            action: "UPDATE_PRODUCT",
            tableName: "products",
            recordId: productId,
            details: { sku, barcode, shop_category: shopCategory, item_name: itemName, cost_price: costPrice, retail_price: retailPrice, wholesale_price: wholesalePrice }
        });

        return jsonResponse({ sku, barcode, shop_category: shopCategory, message: "ပစ္စည်းအချက်အလက် ပြင်ဆင်သိမ်းဆည်းပြီးပါပြီ" });
    }

    if (path.startsWith("/api/products/") && method === "DELETE") {
        requirePermission(auth, "product.delete", "ပစ္စည်းဖျက်သိမ်းခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const productId = Number(path.split("/").pop());
        if (!productId) return errorResponse("ပစ္စည်း ID မမှန်ကန်ပါ", 400);

        const existing = await env.DB.prepare("SELECT id, item_name, sku FROM products WHERE id = ?").bind(productId).first();
        if (!existing) return errorResponse("ပစ္စည်း ရှာမတွေ့ပါ", 404);

        await env.DB.prepare("UPDATE products SET is_active = 0 WHERE id = ?").bind(productId).run();

        await logAudit(env.DB, {
            branchId: userBranchId,
            userId: currentUserId,
            action: "SOFT_DELETE_PRODUCT",
            tableName: "products",
            recordId: productId,
            details: { sku: existing.sku, item_name: existing.item_name }
        });

        return jsonResponse({ message: "ပစ္စည်းအား စာရင်းမှ ပိတ်သိမ်း (Soft Delete) ပြီးပါပြီ" });
    }

    if (path === "/api/products/bulk" && method === "POST") {
        requirePermission(auth, "product.bulk_import", "CSV အစုလိုက် သွင်းယူခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const body = await request.json().catch(() => ({}));
        const rows = Array.isArray(body.items) ? body.items : (Array.isArray(body.products) ? body.products : []);
        if (rows.length === 0) {
            return errorResponse("သွင်းယူမည့် ပစ္စည်းစာရင်း မပါဝင်ပါ", 400);
        }
        if (rows.length > 500) {
            return errorResponse("တစ်ကြိမ်လျှင် ပစ္စည်း အမျိုးအစား ၅၀၀ အထိသာ သွင်းယူနိုင်ပါသည်", 400);
        }

        const [existingCodesRes, seqRowsRes] = await env.DB.batch([
            env.DB.prepare("SELECT sku, barcode FROM products WHERE sku IS NOT NULL OR barcode IS NOT NULL"),
            env.DB.prepare("SELECT prefix, last_seq FROM product_sequences")
        ]);

        const usedCodes = new Set();
        for (const r of (existingCodesRes.results || [])) {
            if (r.sku) usedCodes.add(String(r.sku).trim());
            if (r.barcode) usedCodes.add(String(r.barcode).trim());
        }

        const seqMap = new Map();
        for (const s of (seqRowsRes.results || [])) {
            seqMap.set(String(s.prefix), Number(s.last_seq || 0));
        }

        const touchedPrefixes = new Set();
        const nextAutoSku = (catName, shopCat) => {
            const prefix = getCategoryPrefix(catName, shopCat);
            let seq = seqMap.get(prefix) || 0;
            while (true) {
                seq += 1;
                const candidate = `${prefix}-${String(seq).padStart(4, "0")}`;
                if (!usedCodes.has(candidate)) {
                    seqMap.set(prefix, seq);
                    touchedPrefixes.add(prefix);
                    usedCodes.add(candidate);
                    return candidate;
                }
            }
        };

        const batch = [];
        let importedCount = 0;

        for (const r of rows) {
            const category = String(r.category || "").trim();
            const itemName = String(r.item_name ?? r.itemName ?? "").trim();
            if (!category || !itemName) continue;

            const shopCategory = normalizeShopCategory(r.shop_category ?? r.shopCategory, category);
            let sku = r.sku && String(r.sku).trim() !== "" ? String(r.sku).trim() : null;
            if (!sku) {
                sku = nextAutoSku(category, shopCategory);
            } else {
                usedCodes.add(sku);
            }

            let barcode = r.barcode && String(r.barcode).trim() !== "" ? String(r.barcode).trim() : sku;
            usedCodes.add(barcode);

            const pattern = r.pattern && String(r.pattern).trim() !== "" ? String(r.pattern).trim() : null;
            const color = r.color && String(r.color).trim() !== "" ? String(r.color).trim() : null;
            const defaultUnit = shopCategory === "yarn" ? "ပေါင်" : "ထည်";
            const size = r.size && String(r.size).trim() !== "" ? String(r.size).trim() : defaultUnit;
            const costPrice = Math.max(0, roundKyat(r.cost_price ?? r.costPrice ?? 0));
            const retailPrice = Math.max(0, roundKyat(r.retail_price ?? r.retailPrice ?? 0));
            const wholesalePrice = Math.max(0, roundKyat(r.wholesale_price ?? r.wholesalePrice ?? retailPrice));
            const alertQuantity = Math.max(0, roundQty(r.alert_quantity ?? r.alertQuantity ?? (shopCategory === "yarn" ? 10 : 5)));

            batch.push(
                env.DB.prepare(`
                    INSERT INTO products (sku, barcode, shop_category, category, item_name, pattern, size, color, cost_price, retail_price, wholesale_price, alert_quantity, is_active)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                    ON CONFLICT(sku) DO UPDATE SET
                        shop_category = excluded.shop_category,
                        category = excluded.category,
                        item_name = excluded.item_name,
                        pattern = COALESCE(excluded.pattern, products.pattern),
                        size = excluded.size,
                        color = COALESCE(excluded.color, products.color),
                        cost_price = excluded.cost_price,
                        retail_price = excluded.retail_price,
                        wholesale_price = excluded.wholesale_price,
                        is_active = 1
                `).bind(sku, barcode, shopCategory, category, itemName, pattern, size, color, costPrice, retailPrice, wholesalePrice, alertQuantity)
            );
            importedCount += 1;
        }

        if (importedCount === 0) {
            return errorResponse("မှန်ကန်သော ပစ္စည်းအချက်အလက် မတွေ့ရှိပါ", 400);
        }

        for (const pfx of touchedPrefixes) {
            batch.push(
                env.DB.prepare(`
                    INSERT INTO product_sequences (prefix, last_seq, updated_at)
                    VALUES (?, ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(prefix) DO UPDATE SET
                        last_seq = MAX(product_sequences.last_seq, excluded.last_seq),
                        updated_at = CURRENT_TIMESTAMP
                `).bind(pfx, seqMap.get(pfx))
            );
        }

        try {
            await env.DB.batch(batch);
        } catch (err) {
            if (String(err.message).includes("UNIQUE constraint")) {
                return errorResponse("CSV ဖိုင်ထဲတွင် SKU သို့မဟုတ် Barcode ထပ်နေသော ပစ္စည်း ပါဝင်နေပါသည်", 409);
            }
            throw err;
        }

        await logAudit(env.DB, {
            branchId: userBranchId,
            userId: currentUserId,
            action: "BULK_IMPORT_PRODUCTS",
            tableName: "products",
            recordId: null,
            details: { imported_count: importedCount }
        });

        return jsonResponse({
            importedCount,
            message: `ပစ္စည်း Master (${importedCount}) မျိုး အောင်မြင်စွာ သွင်းယူပြီးပါပြီ`
        }, 201);
    }

    // =========================================================================
    // 3. BRANCH TRANSFERS — STATE MACHINE
    // =========================================================================
    if (path === "/api/transfers" && method === "GET") {
        requirePermission(auth, "transfer.view");

        const requestedBranch = url.searchParams.get("branch_id");
        const resolvedBranch = resolveBranchId(auth, requestedBranch, { allowAllForAdmin: true });
        const statusFilter = url.searchParams.get("status");
        const year = getQueryYear(url);
        const { startUtc, endUtc } = getMyanmarYearUtcBounds(year);

        const whereClauses = ["t.created_at >= ? AND t.created_at <= ?"];
        const bindings = [startUtc, endUtc];

        if (resolvedBranch !== "ALL") {
            whereClauses.push("(t.from_branch_id = ? OR t.to_branch_id = ?)");
            bindings.push(Number(resolvedBranch), Number(resolvedBranch));
        }

        if (statusFilter && String(statusFilter).trim() !== "") {
            whereClauses.push("t.status = ?");
            bindings.push(String(statusFilter).trim().toLowerCase());
        }

        const sql = `
            SELECT 
                t.id, t.transfer_no, t.from_branch_id, t.to_branch_id,
                fb.name AS from_branch_name, fb.code AS from_branch_code,
                tb.name AS to_branch_name, tb.code AS to_branch_code,
                t.product_id, p.sku, p.barcode, p.category, p.item_name, p.color, p.size,
                t.quantity, t.status, t.notes,
                t.created_by, cu.full_name AS created_by_name,
                t.dispatched_by, t.dispatched_at,
                t.received_by, t.received_at,
                t.cancelled_by, t.cancelled_at, t.cancel_reason,
                t.created_at
            FROM stock_transfers t
            JOIN branches fb ON t.from_branch_id = fb.id
            JOIN branches tb ON t.to_branch_id = tb.id
            JOIN products p ON t.product_id = p.id
            LEFT JOIN users cu ON t.created_by = cu.id
            WHERE ${whereClauses.join(" AND ")}
            ORDER BY t.id DESC
            LIMIT 1000
        `;

        const { results } = await env.DB.prepare(sql).bind(...bindings).all();
        return jsonResponse(results || []);
    }

    if (path === "/api/transfers" && method === "POST") {
        requirePermission(auth, "transfer.create", "ဆိုင်ခွဲလွှဲပြောင်းမှု ဖန်တီးခွင့် မရှိပါ");

        const body = await request.json().catch(() => ({}));
        const fromBranchId = resolveBranchId(
            auth,
            body.from_branch_id ?? body.fromBranchId ?? body.branch_id ?? body.branchId,
            { isWrite: true, strictStaffCheck: true }
        );
        const toBranchId = Number(body.to_branch_id ?? body.toBranchId);
        const productId = Number(body.product_id ?? body.productId);
        const quantity = roundQty(body.quantity);
        const notes = body.notes ? String(body.notes).trim() : null;

        if (!toBranchId || toBranchId <= 0 || fromBranchId === toBranchId) {
            return errorResponse("ပေးပို့မည့်ဆိုင်ခွဲ/ဂိုဒေါင်နှင့် လက်ခံမည့်ဆိုင်ခွဲ မတူညီရပါ", 400);
        }
        if (!productId || quantity <= 0) {
            return errorResponse("ပစ္စည်းနှင့် လွှဲပြောင်းမည့် အရေအတွက် မှန်ကန်စွာ ထည့်သွင်းပါ", 400);
        }

        const [destBranch, stockRow] = await env.DB.batch([
            env.DB.prepare("SELECT id, name FROM branches WHERE id = ? AND is_active = 1").bind(toBranchId),
            env.DB.prepare(`
                SELECT p.id, p.item_name, COALESCE(bi.quantity, 0) AS current_stock
                FROM products p
                LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
                WHERE p.id = ? AND p.is_active = 1
            `).bind(fromBranchId, productId)
        ]);

        if (!(destBranch.results || [])[0]) {
            return errorResponse("လက်ခံမည့် ဆိုင်ခွဲ/ဂိုဒေါင် ရှာမတွေ့ပါ", 404);
        }
        const prod = (stockRow.results || [])[0];
        if (!prod) {
            return errorResponse("ပစ္စည်း ရှာမတွေ့ပါ", 404);
        }
        if (Number(prod.current_stock) < quantity) {
            return errorResponse(`"${prod.item_name}" လက်ကျန်စတော့ (${prod.current_stock}) မလုံလောက်ပါ`, 400);
        }

        const transferNo = await generateUniqueInvoice(env.DB, "TRF", fromBranchId);

        const res = await env.DB.prepare(`
            INSERT INTO stock_transfers (
                transfer_no, from_branch_id, to_branch_id, product_id, quantity, status, notes, created_by
            ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
        `).bind(transferNo, fromBranchId, toBranchId, productId, quantity, notes, currentUserId).run();

        const transferId = res.meta.last_row_id;

        await logAudit(env.DB, {
            branchId: fromBranchId,
            userId: currentUserId,
            action: "CREATE_TRANSFER_PENDING",
            tableName: "stock_transfers",
            recordId: transferId,
            details: { transfer_no: transferNo, from_branch_id: fromBranchId, to_branch_id: toBranchId, product_id: productId, quantity }
        });

        return jsonResponse({
            id: transferId,
            transfer_no: transferNo,
            status: "pending",
            message: "လွှဲပြောင်းစာရင်း (Pending) စတင်ဖန်တီးပြီးပါပြီ။ ပစ္စည်းပို့ဆောင်ချိန်တွင် Dispatch နှိပ်ပါ။"
        }, 201);
    }

    if (path.startsWith("/api/transfers/") && (method === "PUT" || method === "POST" || method === "DELETE")) {
        const parts = path.split("/").filter(Boolean);
        const transferId = Number(parts[2]);
        const subAction = parts[3] ? parts[3].toLowerCase() : null;

        if (!transferId) return errorResponse("လွှဲပြောင်းမှတ်တမ်း ID မမှန်ကန်ပါ", 400);

        const body = method !== "DELETE" ? await request.json().catch(() => ({})) : {};
        const requestedAction = (
            subAction ||
            (method === "DELETE" ? "cancel" : String(body.action || body.status || "").trim().toLowerCase())
        );

        const trf = await env.DB.prepare("SELECT * FROM stock_transfers WHERE id = ?").bind(transferId).first();
        if (!trf) return errorResponse("လွှဲပြောင်းမှတ်တမ်း ရှာမတွေ့ပါ", 404);

        const today = getMyanmarTodayDate();

        if (requestedAction === "dispatch" || requestedAction === "dispatched") {
            requirePermission(auth, "transfer.dispatch", "ပစ္စည်းပို့ဆောင်အတည်ပြုခွင့် (Dispatch) မရှိပါ");

            if (currentUserRole === "branch_manager" && Number(trf.from_branch_id) !== userBranchId) {
                return errorResponse("ပေးပို့သည့် ဆိုင်ခွဲ/ဂိုဒေါင်၏ မန်နေဂျာမှသာ Dispatch ပြုလုပ်နိုင်ပါသည်", 403);
            }
            if (trf.status !== "pending") {
                return errorResponse(`လက်ရှိအခြေအနေ (${trf.status}) မှ Dispatch ပြုလုပ်၍ မရပါ`, 400);
            }

            const stockCheck = await env.DB.prepare(
                "SELECT COALESCE(quantity, 0) AS qty FROM branch_inventory WHERE branch_id = ? AND product_id = ?"
            ).bind(Number(trf.from_branch_id), Number(trf.product_id)).first();

            if (!stockCheck || Number(stockCheck.qty) < Number(trf.quantity)) {
                return errorResponse(`ထွက်ဆိုင်/ဂိုဒေါင်တွင် လက်ကျန်စတော့ (${stockCheck?.qty || 0}) မလုံလောက်ပါ`, 400);
            }

            try {
                const batchRes = await env.DB.batch([
                    env.DB.prepare(`
                        UPDATE stock_transfers
                        SET status = 'dispatched', dispatched_by = ?, dispatched_at = CURRENT_TIMESTAMP
                        WHERE id = ? AND status = 'pending'
                    `).bind(currentUserId, transferId),
                    env.DB.prepare(`
                        UPDATE branch_inventory
                        SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP
                        WHERE branch_id = ? AND product_id = ?
                    `).bind(roundQty(trf.quantity), Number(trf.from_branch_id), Number(trf.product_id)),
                    createStockMovementStmt(env.DB, {
                        branchId: Number(trf.from_branch_id),
                        productId: Number(trf.product_id),
                        movementType: "TRANSFER_OUT",
                        quantity: roundQty(trf.quantity),
                        effectiveDate: today,
                        sourceTable: "stock_transfers",
                        sourceId: transferId,
                        reason: `Transfer ${trf.transfer_no} dispatched to branch #${trf.to_branch_id}`,
                        createdBy: currentUserId
                    })
                ]);

                if (!batchRes[0]?.meta?.changes) {
                    return errorResponse("ဤလွှဲပြောင်းမှတ်တမ်းသည် အခြေအနေ ပြောင်းလဲသွားပြီ ဖြစ်ပါသည်", 409);
                }

                return jsonResponse({
                    id: transferId,
                    status: "dispatched",
                    message: "ပစ္စည်းပို့ဆောင်မှု (Dispatched) မှတ်တမ်းတင်ပြီး စတော့မှ နုတ်ယူပြီးပါပြီ"
                });
            } catch (err) {
                if (String(err.message).includes("CHECK constraint")) {
                    return errorResponse("ထွက်ဆိုင်/ဂိုဒေါင်တွင် လက်ကျန်စတော့ မလုံလောက်တော့ပါ", 400);
                }
                throw err;
            }
        }

        if (requestedAction === "receive" || requestedAction === "received") {
            requirePermission(auth, "transfer.receive", "လွှဲပြောင်းပစ္စည်း လက်ခံခွင့် မရှိပါ");

            if ((currentUserRole === "branch_manager" || currentUserRole === "cashier") && Number(trf.to_branch_id) !== userBranchId) {
                return errorResponse("လက်ခံမည့် ဆိုင်ခွဲ/ဂိုဒေါင်မှ ဝန်ထမ်းသာ ပစ္စည်းလက်ခံအတည်ပြုနိုင်ပါသည်", 403);
            }
            if (trf.status !== "dispatched") {
                return errorResponse(`ပစ္စည်းလက်ခံရန် Dispatched အခြေအနေ ဖြစ်ရပါမည် (လက်ရှိ: ${trf.status})`, 400);
            }

            const batchRes = await env.DB.batch([
                env.DB.prepare(`
                    UPDATE stock_transfers
                    SET status = 'received', received_by = ?, received_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'dispatched'
                `).bind(currentUserId, transferId),
                env.DB.prepare(`
                    INSERT INTO branch_inventory (branch_id, product_id, quantity)
                    VALUES (?, ?, ?)
                    ON CONFLICT(branch_id, product_id) DO UPDATE SET
                        quantity = branch_inventory.quantity + excluded.quantity,
                        updated_at = CURRENT_TIMESTAMP
                `).bind(Number(trf.to_branch_id), Number(trf.product_id), roundQty(trf.quantity)),
                createStockMovementStmt(env.DB, {
                    branchId: Number(trf.to_branch_id),
                    productId: Number(trf.product_id),
                    movementType: "TRANSFER_IN",
                    quantity: roundQty(trf.quantity),
                    effectiveDate: today,
                    sourceTable: "stock_transfers",
                    sourceId: transferId,
                    reason: `Transfer ${trf.transfer_no} received from branch #${trf.from_branch_id}`,
                    createdBy: currentUserId
                })
            ]);

            if (!batchRes[0]?.meta?.changes) {
                return errorResponse("ဤလွှဲပြောင်းမှတ်တမ်းသည် အခြေအနေ ပြောင်းလဲသွားပြီ ဖြစ်ပါသည်", 409);
            }

            return jsonResponse({
                id: transferId,
                status: "received",
                message: "လွှဲပြောင်းပစ္စည်း လက်ခံရရှိပြီး စတော့သို့ ပေါင်းထည့်ပြီးပါပြီ"
            });
        }

        if (requestedAction === "complete" || requestedAction === "completed") {
            requirePermission(auth, "transfer.receive");
            if (trf.status !== "received") {
                return errorResponse("Completed သတ်မှတ်ရန် ပစ္စည်းလက်ခံပြီး (received) ဖြစ်ရပါမည်", 400);
            }
            await env.DB.prepare("UPDATE stock_transfers SET status = 'completed' WHERE id = ? AND status = 'received'")
                .bind(transferId).run();
            return jsonResponse({ id: transferId, status: "completed", message: "လွှဲပြောင်းမှု လုပ်ငန်းစဉ် ပြီးဆုံးပါပြီ" });
        }

        if (requestedAction === "cancel" || requestedAction === "cancelled") {
            requirePermission(auth, "transfer.cancel", "လွှဲပြောင်းမှု ပယ်ဖျက်ခွင့် မရှိပါ");

            if (currentUserRole === "branch_manager" && Number(trf.from_branch_id) !== userBranchId && Number(trf.to_branch_id) !== userBranchId) {
                return errorResponse("အခြားဆိုင်ခွဲ၏ လွှဲပြောင်းမှုအား ပယ်ဖျက်ခွင့် မရှိပါ", 403);
            }
            if (trf.status !== "pending" && trf.status !== "dispatched") {
                return errorResponse(`လက်ခံပြီးသား (${trf.status}) လွှဲပြောင်းမှုအား ပယ်ဖျက်၍ မရနိုင်ပါ`, 400);
            }

            const cancelReason = body.reason || body.cancel_reason || "Cancelled by user";

            if (trf.status === "pending") {
                await env.DB.prepare(`
                    UPDATE stock_transfers
                    SET status = 'cancelled', cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP, cancel_reason = ?
                    WHERE id = ? AND status = 'pending'
                `).bind(currentUserId, String(cancelReason).trim(), transferId).run();

                return jsonResponse({ id: transferId, status: "cancelled", message: "Pending လွှဲပြောင်းမှုကို ပယ်ဖျက်ပြီးပါပြီ" });
            }

            const batchRes = await env.DB.batch([
                env.DB.prepare(`
                    UPDATE stock_transfers
                    SET status = 'cancelled', cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP, cancel_reason = ?
                    WHERE id = ? AND status = 'dispatched'
                `).bind(currentUserId, String(cancelReason).trim(), transferId),
                env.DB.prepare(`
                    INSERT INTO branch_inventory (branch_id, product_id, quantity)
                    VALUES (?, ?, ?)
                    ON CONFLICT(branch_id, product_id) DO UPDATE SET
                        quantity = branch_inventory.quantity + excluded.quantity,
                        updated_at = CURRENT_TIMESTAMP
                `).bind(Number(trf.from_branch_id), Number(trf.product_id), roundQty(trf.quantity)),
                createStockMovementStmt(env.DB, {
                    branchId: Number(trf.from_branch_id),
                    productId: Number(trf.product_id),
                    movementType: "TRANSFER_IN",
                    quantity: roundQty(trf.quantity),
                    effectiveDate: today,
                    sourceTable: "stock_transfers",
                    sourceId: transferId,
                    reason: `Reversal for cancelled dispatched transfer ${trf.transfer_no}: ${cancelReason}`,
                    createdBy: currentUserId
                })
            ]);

            if (!batchRes[0]?.meta?.changes) {
                return errorResponse("ဤလွှဲပြောင်းမှတ်တမ်းသည် အခြေအနေ ပြောင်းလဲသွားပြီ ဖြစ်ပါသည်", 409);
            }

            return jsonResponse({
                id: transferId,
                status: "cancelled",
                message: "Dispatched လွှဲပြောင်းမှုကို ပယ်ဖျက်ပြီး ထွက်ဆိုင်/ဂိုဒေါင်သို့ စတော့ ပြန်လည်ပေါင်းထည့်ပေးပြီးပါပြီ"
            });
        }

        return errorResponse("Transfer action မမှန်ကန်ပါ (dispatch / receive / complete / cancel သာ ခွင့်ပြုပါသည်)", 400);
    }

    // =========================================================================
    // 4. WASTE LOGS API
    // =========================================================================
    if (path === "/api/waste" && method === "GET") {
        requirePermission(auth, "waste.view", "အလေအလွင့်စာရင်း ကြည့်ရှုခွင့် မရှိပါ");

        const requestedBranch = url.searchParams.get("branch_id");
        const resolvedBranch = resolveBranchId(auth, requestedBranch, { allowAllForAdmin: true });
        const year = getQueryYear(url);
        const { startUtc, endUtc } = getMyanmarYearUtcBounds(year);

        let sql = `
            SELECT 
                w.id, w.reference_no, w.branch_id, b.name AS branch_name,
                w.product_id, p.sku, p.barcode, p.category, p.item_name, p.color, p.size,
                w.quantity, w.unit_cost, (w.quantity * w.unit_cost) AS total_loss,
                w.reason, w.status, w.recorded_by, u.full_name AS recorded_by_name, w.created_at
            FROM waste_logs w
            JOIN branches b ON w.branch_id = b.id
            JOIN products p ON w.product_id = p.id
            LEFT JOIN users u ON w.recorded_by = u.id
            WHERE w.created_at >= ? AND w.created_at <= ?
              AND COALESCE(w.status, 'completed') != 'cancelled'
        `;
        const bindings = [startUtc, endUtc];

        if (resolvedBranch !== "ALL") {
            sql += " AND w.branch_id = ?";
            bindings.push(Number(resolvedBranch));
        }
        sql += " ORDER BY w.id DESC LIMIT 1000";

        const { results } = await env.DB.prepare(sql).bind(...bindings).all();
        const rows = (results || []).map(row => {
            if (!canViewCost) {
                const { unit_cost, total_loss, ...rest } = row;
                return rest;
            }
            return row;
        });
        return jsonResponse(rows);
    }

    if (path === "/api/waste" && method === "POST") {
        requirePermission(auth, "waste.create", "အလေအလွင့်/ပျက်စီးစာရင်း သွင်းခွင့် မရှိပါ");

        const body = await request.json().catch(() => ({}));
        const branchId = resolveBranchId(auth, body.branch_id ?? body.branchId, { isWrite: true, strictStaffCheck: true });
        const productId = Number(body.product_id ?? body.productId);
        const quantity = roundQty(body.quantity);
        const reason = String(body.reason || "").trim();

        if (!productId || quantity <= 0 || !reason) {
            return errorResponse("ပစ္စည်း၊ အရေအတွက်နှင့် ပျက်စီးရသည့် အကြောင်းရင်း လိုအပ်ပါသည်", 400);
        }

        const prod = await env.DB.prepare(`
            SELECT p.id, p.item_name, p.cost_price, COALESCE(bi.quantity, 0) AS current_stock
            FROM products p
            LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
            WHERE p.id = ? AND p.is_active = 1
        `).bind(branchId, productId).first();

        if (!prod) return errorResponse("ပစ္စည်း ရှာမတွေ့ပါ", 404);
        if (Number(prod.current_stock) < quantity) {
            return errorResponse(`"${prod.item_name}" လက်ကျန်စတော့ (${prod.current_stock}) မလုံလောက်ပါ`, 400);
        }

        const refNo = await generateUniqueInvoice(env.DB, "WST", branchId);
        const unitCost = roundKyat(prod.cost_price || 0);
        const today = getMyanmarTodayDate();

        const wasteInsert = await env.DB.prepare(`
            INSERT INTO waste_logs (reference_no, branch_id, product_id, quantity, unit_cost, reason, status, recorded_by)
            VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)
        `).bind(refNo, branchId, productId, quantity, unitCost, reason, currentUserId).run();

        const wasteId = wasteInsert.meta.last_row_id;

        try {
            await env.DB.batch([
                env.DB.prepare(`
                    UPDATE branch_inventory
                    SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP
                    WHERE branch_id = ? AND product_id = ?
                `).bind(quantity, branchId, productId),
                createStockMovementStmt(env.DB, {
                    branchId,
                    productId,
                    movementType: "WASTE_OUT",
                    quantity,
                    effectiveDate: today,
                    sourceTable: "waste_logs",
                    sourceId: wasteId,
                    reason,
                    createdBy: currentUserId
                })
            ]);
        } catch (err) {
            await env.DB.prepare("DELETE FROM waste_logs WHERE id = ?").bind(wasteId).run().catch(() => {});
            if (String(err.message).includes("CHECK constraint")) {
                return errorResponse("စတော့လက်ကျန် မလုံလောက်တော့ပါ", 400);
            }
            throw err;
        }

        return jsonResponse({
            id: wasteId,
            reference_no: refNo,
            message: "အလေအလွင့်စာရင်း မှတ်တမ်းတင်ပြီး စတော့မှ နုတ်ယူပြီးပါပြီ"
        }, 201);
    }

    if (path.startsWith("/api/waste/") && method === "DELETE") {
        requirePermission(auth, "waste.delete", "အလေအလွင့်မှတ်တမ်း ပယ်ဖျက်ခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const wasteId = Number(path.split("/").pop());
        if (!wasteId) return errorResponse("ID မမှန်ကန်ပါ", 400);

        const waste = await env.DB.prepare("SELECT * FROM waste_logs WHERE id = ?").bind(wasteId).first();
        if (!waste || waste.status === "cancelled") {
            return errorResponse("မှတ်တမ်း ရှာမတွေ့ပါ သို့မဟုတ် ပယ်ဖျက်ထားပြီး ဖြစ်ပါသည်", 404);
        }

        await env.DB.batch([
            env.DB.prepare("UPDATE waste_logs SET status = 'cancelled' WHERE id = ?").bind(wasteId),
            env.DB.prepare(`
                INSERT INTO branch_inventory (branch_id, product_id, quantity)
                VALUES (?, ?, ?)
                ON CONFLICT(branch_id, product_id) DO UPDATE SET
                    quantity = branch_inventory.quantity + excluded.quantity,
                    updated_at = CURRENT_TIMESTAMP
            `).bind(Number(waste.branch_id), Number(waste.product_id), roundQty(waste.quantity)),
            createStockMovementStmt(env.DB, {
                branchId: Number(waste.branch_id),
                productId: Number(waste.product_id),
                movementType: "ADJUSTMENT_IN",
                quantity: roundQty(waste.quantity),
                effectiveDate: getMyanmarTodayDate(),
                sourceTable: "waste_logs",
                sourceId: wasteId,
                reason: `Reversal of cancelled waste log ${waste.reference_no}`,
                createdBy: currentUserId
            })
        ]);

        return jsonResponse({ message: "အလေအလွင့်မှတ်တမ်း ပယ်ဖျက်ပြီး စတော့ ပြန်လည်ပေါင်းထည့်ပြီးပါပြီ" });
    }

    // =========================================================================
    // 5. YARN INVENTORY & WEAVER ISSUE / RETURN (Strictly shop_category = 'yarn')
    // =========================================================================
    if (path === "/api/yarns" && method === "GET") {
        requirePermission(auth, "yarn.view");

        const requestedBranch = url.searchParams.get("branch_id");
        const resolvedBranch = resolveBranchId(auth, requestedBranch, { allowAllForAdmin: true });
        const branchNum = resolvedBranch === "ALL" ? null : Number(resolvedBranch);

        const yarnWhere = "(COALESCE(p.shop_category, 'stock') = 'yarn' OR LOWER(COALESCE(p.category, '')) LIKE '%ချည်%' OR LOWER(COALESCE(p.category, '')) LIKE '%yarn%')";

        const yarnSql = branchNum
            ? `
                SELECT p.id, p.sku, p.barcode, COALESCE(p.shop_category, 'yarn') AS shop_category,
                       p.category, p.item_name, p.pattern, p.color, p.size,
                       p.cost_price, p.retail_price, p.wholesale_price, p.alert_quantity,
                       COALESCE(bi.quantity, 0) AS quantity
                FROM products p
                LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
                WHERE p.is_active = 1 AND ${yarnWhere}
                ORDER BY p.item_name ASC
            `
            : `
                SELECT p.id, p.sku, p.barcode, COALESCE(p.shop_category, 'yarn') AS shop_category,
                       p.category, p.item_name, p.pattern, p.color, p.size,
                       p.cost_price, p.retail_price, p.wholesale_price, p.alert_quantity,
                       COALESCE(SUM(bi.quantity), 0) AS quantity
                FROM products p
                LEFT JOIN branch_inventory bi ON p.id = bi.product_id
                WHERE p.is_active = 1 AND ${yarnWhere}
                GROUP BY p.id
                ORDER BY p.item_name ASC
            `;

        const issueSql = branchNum
            ? `
                SELECT yi.*, p.item_name AS yarn_name, p.color AS yarn_color, p.size AS unit
                FROM yarn_issues yi
                JOIN products p ON yi.yarn_id = p.id
                WHERE yi.branch_id = ? AND COALESCE(yi.status, 'completed') != 'cancelled'
                ORDER BY yi.id DESC LIMIT 300
            `
            : `
                SELECT yi.*, p.item_name AS yarn_name, p.color AS yarn_color, p.size AS unit
                FROM yarn_issues yi
                JOIN products p ON yi.yarn_id = p.id
                WHERE COALESCE(yi.status, 'completed') != 'cancelled'
                ORDER BY yi.id DESC LIMIT 300
            `;

        const [yarnsRes, issuesRes] = await env.DB.batch([
            branchNum ? env.DB.prepare(yarnSql).bind(branchNum) : env.DB.prepare(yarnSql),
            branchNum ? env.DB.prepare(issueSql).bind(branchNum) : env.DB.prepare(issueSql)
        ]);

        return jsonResponse({
            yarns: (yarnsRes.results || []).map(y => sanitizeProductForRole(y, canViewCost)),
            issues: issuesRes.results || []
        });
    }

    if (path === "/api/yarns/issue" && method === "POST") {
        requirePermission(auth, "yarn.issue", "ရက်ကန်းသို့ ချည်ထုတ်ပေးခွင့် မရှိပါ");

        const body = await request.json().catch(() => ({}));
        const branchId = resolveBranchId(auth, body.branch_id ?? body.branchId, { isWrite: true, strictStaffCheck: true });
        const yarnId = Number(body.yarn_id ?? body.yarnId ?? body.product_id ?? body.productId);
        const weaverName = String(body.weaver_name ?? body.weaverName ?? "").trim();
        const quantity = roundQty(body.quantity);
        const issueType = String(body.issue_type ?? body.issueType ?? "ISSUE").toUpperCase() === "RETURN" ? "RETURN" : "ISSUE";
        const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.issue_date || "").trim())
            ? String(body.issue_date).trim()
            : getMyanmarTodayDate();
        const notes = body.notes ? String(body.notes).trim() : null;

        if (!yarnId || !weaverName || quantity <= 0) {
            return errorResponse("ချည်အမျိုးအစား၊ ရက်ကန်းသမားအမည်နှင့် အရေအတွက် လိုအပ်ပါသည်", 400);
        }

        const yarnProd = await env.DB.prepare(`
            SELECT p.id, p.item_name, COALESCE(bi.quantity, 0) AS current_stock
            FROM products p
            LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
            WHERE p.id = ? AND p.is_active = 1
        `).bind(branchId, yarnId).first();

        if (!yarnProd) return errorResponse("ချည်ပစ္စည်း ရှာမတွေ့ပါ", 404);
        if (issueType === "ISSUE" && Number(yarnProd.current_stock) < quantity) {
            return errorResponse(`"${yarnProd.item_name}" လက်ကျန် (${yarnProd.current_stock}) မလုံလောက်ပါ`, 400);
        }

        const refNo = await generateUniqueInvoice(env.DB, "YRN", branchId);
        const insRes = await env.DB.prepare(`
            INSERT INTO yarn_issues (reference_no, branch_id, yarn_id, weaver_name, issue_type, quantity, issue_date, notes, status, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?)
        `).bind(refNo, branchId, yarnId, weaverName, issueType, quantity, issueDate, notes, currentUserId).run();

        const issueId = insRes.meta.last_row_id;

        try {
            const invStmt = issueType === "ISSUE"
                ? env.DB.prepare(`
                    UPDATE branch_inventory
                    SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP
                    WHERE branch_id = ? AND product_id = ?
                `).bind(quantity, branchId, yarnId)
                : env.DB.prepare(`
                    INSERT INTO branch_inventory (branch_id, product_id, quantity)
                    VALUES (?, ?, ?)
                    ON CONFLICT(branch_id, product_id) DO UPDATE SET
                        quantity = branch_inventory.quantity + excluded.quantity,
                        updated_at = CURRENT_TIMESTAMP
                `).bind(branchId, yarnId, quantity);

            await env.DB.batch([
                invStmt,
                createStockMovementStmt(env.DB, {
                    branchId,
                    productId: yarnId,
                    movementType: issueType === "ISSUE" ? "YARN_ISSUE_OUT" : "YARN_RETURN_IN",
                    quantity,
                    effectiveDate: issueDate,
                    sourceTable: "yarn_issues",
                    sourceId: issueId,
                    reason: `${issueType === "ISSUE" ? "Issued to" : "Returned from"} weaver: ${weaverName}`,
                    createdBy: currentUserId
                })
            ]);
        } catch (err) {
            await env.DB.prepare("DELETE FROM yarn_issues WHERE id = ?").bind(issueId).run().catch(() => {});
            if (String(err.message).includes("CHECK constraint")) {
                return errorResponse("ချည်လက်ကျန်စတော့ မလုံလောက်တော့ပါ", 400);
            }
            throw err;
        }

        return jsonResponse({
            id: issueId,
            reference_no: refNo,
            message: issueType === "ISSUE"
                ? "ရက်ကန်းသို့ ချည်ထုတ်ပေးမှု မှတ်တမ်းတင်ပြီး စတော့နုတ်ယူပြီးပါပြီ"
                : "ချည်အပို ပြန်အပ်နှံမှု မှတ်တမ်းတင်ပြီး စတော့ပေါင်းထည့်ပြီးပါပြီ"
        }, 201);
    }

    // =========================================================================
    // 6. DEDICATED OPENING STOCK MODULE API (Admin & Finance Only)
    // Additive multi-batch entry + CSV Import + Auto SKU/Code-128 + Safe Edit/Del
    // =========================================================================

    // 6.1 GET /api/opening-stock (Flat 16-column rows, newest on top!)
    if (path === "/api/opening-stock" && method === "GET") {
        requirePermission(auth, "opening.view", "Opening Stock ကြည့်ရှုခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const requestedBranch = url.searchParams.get("branch_id");
        const resolvedBranch = resolveBranchId(auth, requestedBranch, { allowAllForAdmin: true });
        const shopCategoryParam = String(url.searchParams.get("shop_category") || "").trim().toLowerCase();
        const categoryFilter = String(url.searchParams.get("category") || "").trim();
        const searchFilter = String(url.searchParams.get("q") || url.searchParams.get("search") || "").trim();

        const whereClauses = ["osc.status = 'approved'", "p.is_active = 1"];
        const bindings = [];

        if (resolvedBranch !== "ALL") {
            whereClauses.push("osc.branch_id = ?");
            bindings.push(Number(resolvedBranch));
        }
        if (shopCategoryParam === "stock" || shopCategoryParam === "yarn") {
            whereClauses.push("COALESCE(p.shop_category, 'stock') = ?");
            bindings.push(shopCategoryParam);
        }
        if (categoryFilter) {
            whereClauses.push("p.category = ?");
            bindings.push(categoryFilter);
        }
        if (searchFilter) {
            const like = `%${searchFilter}%`;
            whereClauses.push("(p.sku LIKE ? OR p.barcode LIKE ? OR p.item_name LIKE ? OR p.category LIKE ? OR p.color LIKE ? OR b.name LIKE ?)");
            bindings.push(like, like, like, like, like, like);
        }

        const { results } = await env.DB.prepare(`
            SELECT 
                osi.id AS item_id,
                osc.id AS count_id,
                osc.as_of_date,
                osc.branch_id,
                b.name AS branch_name,
                b.code AS branch_code,
                b.type AS branch_type,
                p.id AS product_id,
                p.sku,
                p.barcode,
                COALESCE(p.shop_category, 'stock') AS shop_category,
                p.category,
                p.item_name,
                p.pattern,
                p.color,
                p.size,
                p.cost_price,
                p.retail_price,
                p.wholesale_price,
                p.alert_quantity,
                osi.quantity AS opening_qty,
                COALESCE(bi.quantity, 0) AS current_stock,
                cu.full_name AS created_by_name,
                osc.notes,
                osc.created_at
            FROM opening_stock_items osi
            JOIN opening_stock_counts osc ON osi.count_id = osc.id
            JOIN branches b ON osc.branch_id = b.id
            JOIN products p ON osi.product_id = p.id
            LEFT JOIN branch_inventory bi ON bi.branch_id = osc.branch_id AND bi.product_id = osi.product_id
            LEFT JOIN users cu ON osc.created_by = cu.id
            WHERE ${whereClauses.join(" AND ")}
            ORDER BY osi.id DESC, osc.id DESC
            LIMIT 2000
        `).bind(...bindings).all();

        const rows = (results || []).map(r => ({
            ...r,
            shop_category: normalizeShopCategory(r.shop_category, r.category),
            cost_price: canViewCost ? roundKyat(r.cost_price || 0) : 0,
            retail_price: roundKyat(r.retail_price || 0),
            wholesale_price: roundKyat(r.wholesale_price || 0),
            opening_qty: roundQty(r.opening_qty || 0),
            current_stock: roundQty(r.current_stock || 0)
        }));

        return jsonResponse(rows);
    }

    // 6.2 POST /api/opening-stock/entry (Single Item Add New — Additive, Never Overwrites)
    if (path === "/api/opening-stock/entry" && method === "POST") {
        requirePermission(auth, "opening.create", "Opening Stock စာရင်းသွင်းခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const body = await request.json().catch(() => ({}));
        const branchId = resolveBranchId(auth, body.branch_id ?? body.branchId, { isWrite: true, strictStaffCheck: true });
        const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.as_of_date ?? body.asOfDate ?? body.date ?? "").trim())
            ? String(body.as_of_date ?? body.asOfDate ?? body.date).trim()
            : getMyanmarTodayDate();
        const openingQty = roundQty(body.opening_qty ?? body.openingQty ?? body.quantity ?? body.current_stock ?? 0);

        if (openingQty <= 0) {
            return errorResponse("ကနဦးလက်ကျန် အရေအတွက်သည် သုညထက် ကြီးရပါမည်", 400);
        }

        const branchExists = await env.DB.prepare("SELECT id, name FROM branches WHERE id = ? AND is_active = 1").bind(branchId).first();
        if (!branchExists) {
            return errorResponse("ရွေးချယ်ထားသော ဆိုင်ခွဲ/ဂိုဒေါင် ရှာမတွေ့ပါ", 404);
        }

        let targetProductId = Number(body.product_id ?? body.productId ?? 0);
        let finalSku = body.sku && String(body.sku).trim() !== "" ? String(body.sku).trim() : null;
        let finalBarcode = body.barcode && String(body.barcode).trim() !== "" ? String(body.barcode).trim() : null;
        let shopCategory = normalizeShopCategory(body.shop_category ?? body.shopCategory, body.category);

        if (targetProductId > 0) {
            const existingProd = await env.DB.prepare(
                "SELECT id, sku, barcode, shop_category, category FROM products WHERE id = ? AND is_active = 1"
            ).bind(targetProductId).first();
            if (!existingProd) {
                return errorResponse("ရွေးချယ်ထားသော ပစ္စည်း Master ရှာမတွေ့ပါ", 404);
            }
            finalSku = existingProd.sku;
            finalBarcode = existingProd.barcode;
            shopCategory = normalizeShopCategory(existingProd.shop_category, existingProd.category);
        } else {
            const category = String(body.category || "").trim();
            const itemName = String(body.item_name ?? body.itemName ?? "").trim();
            if (!category || !itemName) {
                return errorResponse("အမျိုးအစား (Category) နှင့် ပစ္စည်းအမည် (Item Name) မဖြစ်မနေ လိုအပ်ပါသည်", 400);
            }

            const pattern = body.pattern && String(body.pattern).trim() !== "" ? String(body.pattern).trim() : null;
            const color = body.color && String(body.color).trim() !== "" ? String(body.color).trim() : null;
            const defaultUnit = shopCategory === "yarn" ? "ပေါင်" : "ထည်";
            const size = body.size && String(body.size).trim() !== "" ? String(body.size).trim() : defaultUnit;

            const costPrice = Math.max(0, roundKyat(body.cost_price ?? body.costPrice ?? 0));
            const retailPrice = Math.max(0, roundKyat(body.retail_price ?? body.retailPrice ?? 0));
            const wholesalePrice = Math.max(0, roundKyat(body.wholesale_price ?? body.wholesalePrice ?? retailPrice));
            const alertQuantity = Math.max(0, roundQty(body.alert_quantity ?? body.alertQuantity ?? (shopCategory === "yarn" ? 10 : 5)));

            // Try to match existing product first (by SKU/Barcode, or exact signature)
            let matchedProd = null;
            if (finalSku || finalBarcode) {
                matchedProd = await env.DB.prepare(`
                    SELECT id, sku, barcode, shop_category, cost_price, retail_price, wholesale_price
                    FROM products
                    WHERE is_active = 1 AND ((? IS NOT NULL AND sku = ?) OR (? IS NOT NULL AND barcode = ?))
                    LIMIT 1
                `).bind(finalSku, finalSku, finalBarcode, finalBarcode).first();
            }

            if (!matchedProd) {
                const { results: sameCatProds } = await env.DB.prepare(`
                    SELECT id, sku, barcode, shop_category, category, item_name, pattern, color, size, cost_price, retail_price, wholesale_price
                    FROM products
                    WHERE is_active = 1 AND LOWER(TRIM(item_name)) = LOWER(?) AND LOWER(TRIM(category)) = LOWER(?)
                `).bind(itemName, category).all();

                const targetSig = buildProductSignature({ shopCategory, category, itemName, pattern, color, size });
                matchedProd = (sameCatProds || []).find(p =>
                    buildProductSignature({
                        shopCategory: p.shop_category,
                        category: p.category,
                        itemName: p.item_name,
                        pattern: p.pattern,
                        color: p.color,
                        size: p.size
                    }) === targetSig
                ) || null;
            }

            if (matchedProd) {
                targetProductId = Number(matchedProd.id);
                finalSku = matchedProd.sku;
                finalBarcode = matchedProd.barcode;
                shopCategory = normalizeShopCategory(matchedProd.shop_category, category);

                // Only fill missing (0) master prices if provided
                const nextCost = Number(matchedProd.cost_price || 0) === 0 && costPrice > 0 ? costPrice : Number(matchedProd.cost_price || 0);
                const nextRetail = Number(matchedProd.retail_price || 0) === 0 && retailPrice > 0 ? retailPrice : Number(matchedProd.retail_price || 0);
                const nextWholesale = Number(matchedProd.wholesale_price || 0) === 0 && wholesalePrice > 0 ? wholesalePrice : Number(matchedProd.wholesale_price || 0);
                if (nextCost !== Number(matchedProd.cost_price || 0) || nextRetail !== Number(matchedProd.retail_price || 0) || nextWholesale !== Number(matchedProd.wholesale_price || 0)) {
                    await env.DB.prepare(
                        "UPDATE products SET cost_price = ?, retail_price = ?, wholesale_price = ? WHERE id = ?"
                    ).bind(nextCost, nextRetail, nextWholesale, targetProductId).run();
                }
            } else {
                const codes = await generateProductCodes(env.DB, category, finalSku, finalBarcode, shopCategory);
                finalSku = codes.sku;
                finalBarcode = codes.barcode;

                const prodIns = await env.DB.prepare(`
                    INSERT INTO products (
                        sku, barcode, shop_category, category, item_name, pattern, size, color,
                        product_type, cost_price, retail_price, wholesale_price, alert_quantity, is_active
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manufactured', ?, ?, ?, ?, 1)
                `).bind(
                    finalSku, finalBarcode, shopCategory, category, itemName, pattern, size, color,
                    costPrice, retailPrice, wholesalePrice, alertQuantity
                ).run();

                targetProductId = Number(prodIns.meta.last_row_id);
            }
        }

        const notes = body.notes ? String(body.notes).trim() : "Opening Stock Entry";
        const hdrRes = await env.DB.prepare(`
            INSERT INTO opening_stock_counts (
                branch_id, status, as_of_date, created_by, submitted_at, decided_by, decided_at, notes
            ) VALUES (?, 'approved', ?, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP, ?)
        `).bind(branchId, asOfDate, currentUserId, currentUserId, notes).run();

        const countId = Number(hdrRes.meta.last_row_id);

        try {
            await env.DB.batch([
                env.DB.prepare(`
                    INSERT INTO opening_stock_items (count_id, product_id, quantity)
                    VALUES (?, ?, ?)
                `).bind(countId, targetProductId, openingQty),
                env.DB.prepare(`
                    INSERT INTO branch_inventory (branch_id, product_id, quantity)
                    VALUES (?, ?, ?)
                    ON CONFLICT(branch_id, product_id) DO UPDATE SET
                        quantity = branch_inventory.quantity + excluded.quantity,
                        updated_at = CURRENT_TIMESTAMP
                `).bind(branchId, targetProductId, openingQty),
                createStockMovementStmt(env.DB, {
                    branchId,
                    productId: targetProductId,
                    movementType: "OPENING",
                    quantity: openingQty,
                    effectiveDate: asOfDate,
                    sourceTable: "opening_stock_counts",
                    sourceId: countId,
                    reason: `Opening Stock #${countId}`,
                    createdBy: currentUserId,
                    approvedBy: currentUserId
                })
            ]);
        } catch (err) {
            await env.DB.prepare("DELETE FROM opening_stock_counts WHERE id = ?").bind(countId).run().catch(() => {});
            throw err;
        }

        await logAudit(env.DB, {
            branchId,
            userId: currentUserId,
            action: "ADD_OPENING_STOCK_ENTRY",
            tableName: "opening_stock_counts",
            recordId: countId,
            details: { branch_id: branchId, product_id: targetProductId, sku: finalSku, shop_category: shopCategory, quantity: openingQty, as_of_date: asOfDate }
        });

        return jsonResponse({
            count_id: countId,
            product_id: targetProductId,
            sku: finalSku,
            barcode: finalBarcode,
            shop_category: shopCategory,
            message: `${branchExists.name} ထဲသို့ Opening Stock (${finalSku} • ${openingQty}) ပေါင်းထည့်သိမ်းဆည်းပြီးပါပြီ`
        }, 201);
    }

    // 6.3 POST /api/opening-stock/bulk (CSV Bulk Import — Additive, Never Overwrites!)
    if (path === "/api/opening-stock/bulk" && method === "POST") {
        requirePermission(auth, "opening.create", "Opening Stock CSV သွင်းခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const body = await request.json().catch(() => ({}));
        const rawRows = Array.isArray(body.items) ? body.items : [];
        if (rawRows.length === 0) {
            return errorResponse("သွင်းယူမည့် Opening Stock စာရင်း မပါဝင်ပါ", 400);
        }
        if (rawRows.length > 500) {
            return errorResponse("တစ်ကြိမ်လျှင် အများဆုံး အတန်း ၅၀၀ အထိသာ သွင်းယူနိုင်ပါသည်", 400);
        }

        const defaultBranchRaw = body.default_branch_id ?? body.branch_id ?? body.branchId;
        const defaultAsOfDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.as_of_date ?? body.asOfDate ?? "").trim())
            ? String(body.as_of_date ?? body.asOfDate).trim()
            : getMyanmarTodayDate();

        const [branchesRes, prodsRes, seqRowsRes] = await env.DB.batch([
            env.DB.prepare("SELECT id, code, name, type FROM branches WHERE is_active = 1"),
            env.DB.prepare("SELECT id, sku, barcode, shop_category, category, item_name, pattern, size, color, cost_price, retail_price, wholesale_price FROM products WHERE is_active = 1"),
            env.DB.prepare("SELECT prefix, last_seq FROM product_sequences")
        ]);

        const branchesList = branchesRes.results || [];
        const existingProds = prodsRes.results || [];
        const defaultBranchId = resolveRowBranchId(defaultBranchRaw, branchesList, null);

        const usedCodes = new Set();
        const prodBySku = new Map();
        const prodByBarcode = new Map();
        const prodBySig = new Map();

        for (const p of existingProds) {
            if (p.sku) {
                usedCodes.add(String(p.sku).trim());
                prodBySku.set(String(p.sku).trim().toLowerCase(), p);
            }
            if (p.barcode) {
                usedCodes.add(String(p.barcode).trim());
                prodByBarcode.set(String(p.barcode).trim().toLowerCase(), p);
            }
            const sig = buildProductSignature({
                shopCategory: p.shop_category,
                category: p.category,
                itemName: p.item_name,
                pattern: p.pattern,
                color: p.color,
                size: p.size
            });
            if (!prodBySig.has(sig)) {
                prodBySig.set(sig, p);
            }
        }

        const seqMap = new Map();
        for (const s of (seqRowsRes.results || [])) {
            seqMap.set(String(s.prefix), Number(s.last_seq || 0));
        }

        const touchedPrefixes = new Set();
        const nextAutoSku = (catName, shopCat) => {
            const prefix = getCategoryPrefix(catName, shopCat);
            let seq = seqMap.get(prefix) || 0;
            while (true) {
                seq += 1;
                const candidate = `${prefix}-${String(seq).padStart(4, "0")}`;
                if (!usedCodes.has(candidate)) {
                    seqMap.set(prefix, seq);
                    touchedPrefixes.add(prefix);
                    usedCodes.add(candidate);
                    return candidate;
                }
            }
        };

        const newProductsToInsert = [];
        const pendingEntries = [];
        let skippedZeroQty = 0;

        for (let idx = 0; idx < rawRows.length; idx++) {
            const r = rawRows[idx];
            const rowBranchId = resolveRowBranchId(
                r.branch_id ?? r.branchId ?? r.shop_name ?? r.shopName ?? r.branch_name ?? r.branchCode,
                branchesList,
                defaultBranchId
            );
            if (!rowBranchId) {
                return errorResponse(`အတန်း (${idx + 1}) တွင် ဆိုင်ခွဲ / ဂိုဒေါင် (SHOP NAME) မှန်ကန်စွာ မပါဝင်ပါ`, 400);
            }

            const qty = roundQty(r.quantity ?? r.opening_qty ?? r.openingQty ?? r.current_stock ?? 0);
            if (qty <= 0) {
                skippedZeroQty += 1;
                continue;
            }

            const category = String(r.category || "").trim();
            const itemName = String(r.item_name ?? r.itemName ?? "").trim();
            if (!category || !itemName) {
                return errorResponse(`အတန်း (${idx + 1}) တွင် Category နှင့် Item Name လိုအပ်ပါသည်`, 400);
            }

            const shopCategory = normalizeShopCategory(r.shop_category ?? r.shopCategory, category);
            const pattern = r.pattern && String(r.pattern).trim() !== "" ? String(r.pattern).trim() : null;
            const color = r.color && String(r.color).trim() !== "" ? String(r.color).trim() : null;
            const defaultUnit = shopCategory === "yarn" ? "ပေါင်" : "ထည်";
            const size = r.size && String(r.size).trim() !== "" ? String(r.size).trim() : defaultUnit;

            const rawSku = r.sku && String(r.sku).trim() !== "" && String(r.sku).trim() !== "-" ? String(r.sku).trim() : null;
            const rawBarcode = r.barcode && String(r.barcode).trim() !== "" && String(r.barcode).trim() !== "-" ? String(r.barcode).trim() : null;

            const costPrice = Math.max(0, roundKyat(r.cost_price ?? r.costPrice ?? 0));
            const retailPrice = Math.max(0, roundKyat(r.retail_price ?? r.retailPrice ?? 0));
            const wholesalePrice = Math.max(0, roundKyat(r.wholesale_price ?? r.wholesalePrice ?? retailPrice));
            const alertQuantity = Math.max(0, roundQty(r.alert_quantity ?? r.alertQuantity ?? (shopCategory === "yarn" ? 10 : 5)));

            const rowDate = /^\d{4}-\d{2}-\d{2}$/.test(String(r.as_of_date ?? r.date ?? "").trim())
                ? String(r.as_of_date ?? r.date).trim()
                : defaultAsOfDate;

            let matched = null;
            if (rawSku && prodBySku.has(rawSku.toLowerCase())) {
                matched = prodBySku.get(rawSku.toLowerCase());
            } else if (rawBarcode && prodByBarcode.has(rawBarcode.toLowerCase())) {
                matched = prodByBarcode.get(rawBarcode.toLowerCase());
            } else {
                const sig = buildProductSignature({ shopCategory, category, itemName, pattern, color, size });
                if (prodBySig.has(sig)) {
                    matched = prodBySig.get(sig);
                }
            }

            let resolvedSku = null;
            let resolvedProductId = null;

            if (matched) {
                resolvedProductId = Number(matched.id);
                resolvedSku = matched.sku;
            } else {
                const sku = rawSku || nextAutoSku(category, shopCategory);
                const barcode = rawBarcode || sku;
                usedCodes.add(sku);
                usedCodes.add(barcode);

                const newProdPlaceholder = {
                    id: null,
                    sku,
                    barcode,
                    shop_category: shopCategory,
                    category,
                    item_name: itemName,
                    pattern,
                    size,
                    color,
                    cost_price: costPrice,
                    retail_price: retailPrice,
                    wholesale_price: wholesalePrice,
                    alert_quantity: alertQuantity
                };

                prodBySku.set(sku.toLowerCase(), newProdPlaceholder);
                prodByBarcode.set(barcode.toLowerCase(), newProdPlaceholder);
                const sig = buildProductSignature({ shopCategory, category, itemName, pattern, color, size });
                prodBySig.set(sig, newProdPlaceholder);

                newProductsToInsert.push(newProdPlaceholder);
                resolvedSku = sku;
            }

            pendingEntries.push({
                branchId: rowBranchId,
                asOfDate: rowDate,
                productId: resolvedProductId,
                sku: resolvedSku,
                quantity: qty
            });
        }

        if (pendingEntries.length === 0) {
            return errorResponse("သွင်းယူရန် အရေအတွက် (> 0) ပါသော အချက်အလက် မတွေ့ရှိပါ", 400);
        }

        // Insert new products in chunks and update product_sequences
        if (newProductsToInsert.length > 0) {
            const insertProdStmts = newProductsToInsert.map(np =>
                env.DB.prepare(`
                    INSERT INTO products (
                        sku, barcode, shop_category, category, item_name, pattern, size, color,
                        product_type, cost_price, retail_price, wholesale_price, alert_quantity, is_active
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manufactured', ?, ?, ?, ?, 1)
                `).bind(
                    np.sku, np.barcode, np.shop_category, np.category, np.item_name,
                    np.pattern, np.size, np.color, np.cost_price, np.retail_price, np.wholesale_price, np.alert_quantity
                )
            );

            for (const pfx of touchedPrefixes) {
                insertProdStmts.push(
                    env.DB.prepare(`
                        INSERT INTO product_sequences (prefix, last_seq, updated_at)
                        VALUES (?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(prefix) DO UPDATE SET
                            last_seq = MAX(product_sequences.last_seq, excluded.last_seq),
                            updated_at = CURRENT_TIMESTAMP
                    `).bind(pfx, seqMap.get(pfx))
                );
            }

            for (let i = 0; i < insertProdStmts.length; i += 80) {
                await env.DB.batch(insertProdStmts.slice(i, i + 80));
            }

            // Refresh IDs for newly inserted products
            const { results: refreshedProds } = await env.DB.prepare(
                "SELECT id, sku FROM products WHERE is_active = 1 AND sku IS NOT NULL"
            ).all();
            const skuToIdMap = new Map((refreshedProds || []).map(r => [String(r.sku).trim().toLowerCase(), Number(r.id)]));

            for (const entry of pendingEntries) {
                if (!entry.productId && entry.sku) {
                    entry.productId = skuToIdMap.get(String(entry.sku).trim().toLowerCase()) || null;
                }
            }
        }

        // Group entries by (branchId, asOfDate) and merge duplicate products within same batch
        const groups = new Map();
        for (const entry of pendingEntries) {
            if (!entry.productId) continue;
            const gKey = `${entry.branchId}|${entry.asOfDate}`;
            if (!groups.has(gKey)) {
                groups.set(gKey, {
                    branchId: entry.branchId,
                    asOfDate: entry.asOfDate,
                    itemsMap: new Map()
                });
            }
            const g = groups.get(gKey);
            g.itemsMap.set(entry.productId, roundQty((g.itemsMap.get(entry.productId) || 0) + entry.quantity));
        }

        let totalRowsSaved = 0;
        const ledgerStmts = [];

        for (const g of groups.values()) {
            const hdrRes = await env.DB.prepare(`
                INSERT INTO opening_stock_counts (
                    branch_id, status, as_of_date, created_by, submitted_at, decided_by, decided_at, notes
                ) VALUES (?, 'approved', ?, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP, 'CSV Bulk Opening Import')
            `).bind(g.branchId, g.asOfDate, currentUserId, currentUserId).run();

            const countId = Number(hdrRes.meta.last_row_id);

            for (const [productId, qty] of g.itemsMap.entries()) {
                ledgerStmts.push(
                    env.DB.prepare(`
                        INSERT INTO opening_stock_items (count_id, product_id, quantity)
                        VALUES (?, ?, ?)
                    `).bind(countId, productId, qty),
                    env.DB.prepare(`
                        INSERT INTO branch_inventory (branch_id, product_id, quantity)
                        VALUES (?, ?, ?)
                        ON CONFLICT(branch_id, product_id) DO UPDATE SET
                            quantity = branch_inventory.quantity + excluded.quantity,
                            updated_at = CURRENT_TIMESTAMP
                    `).bind(g.branchId, productId, qty),
                    createStockMovementStmt(env.DB, {
                        branchId: g.branchId,
                        productId,
                        movementType: "OPENING",
                        quantity: qty,
                        effectiveDate: g.asOfDate,
                        sourceTable: "opening_stock_counts",
                        sourceId: countId,
                        reason: `CSV Opening Import #${countId}`,
                        createdBy: currentUserId,
                        approvedBy: currentUserId
                    })
                );
                totalRowsSaved += 1;
            }
        }

        for (let i = 0; i < ledgerStmts.length; i += 90) {
            await env.DB.batch(ledgerStmts.slice(i, i + 90));
        }

        await logAudit(env.DB, {
            branchId: defaultBranchId || userBranchId,
            userId: currentUserId,
            action: "BULK_OPENING_STOCK_IMPORT",
            tableName: "opening_stock_counts",
            recordId: null,
            details: { imported_entries: totalRowsSaved, new_products: newProductsToInsert.length, skipped_zero_qty: skippedZeroQty }
        });

        return jsonResponse({
            importedCount: totalRowsSaved,
            newProductsCount: newProductsToInsert.length,
            skippedZeroQty,
            message: `Opening Stock (${totalRowsSaved}) မျိုး ပေါင်းထည့်သွင်းယူပြီးပါပြီ (ပစ္စည်းအသစ် ${newProductsToInsert.length} မျိုး Auto Code-128 ဖန်တီးပြီး)`
        }, 201);
    }

    // 6.4 PUT /api/opening-stock/item/:itemId (Edit single Opening Stock item safely)
    if (path.startsWith("/api/opening-stock/item/") && method === "PUT") {
        requirePermission(auth, "opening.create", "Opening Stock ပြင်ဆင်ခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const itemId = Number(path.split("/").pop());
        if (!itemId) return errorResponse("Opening Stock Item ID မမှန်ကန်ပါ", 400);

        const body = await request.json().catch(() => ({}));
        const row = await env.DB.prepare(`
            SELECT osi.id, osi.count_id, osi.product_id, osi.quantity,
                   osc.branch_id, osc.as_of_date,
                   p.sku, p.barcode, p.shop_category, p.category, p.item_name, p.pattern, p.color, p.size,
                   p.cost_price, p.retail_price, p.wholesale_price,
                   COALESCE(bi.quantity, 0) AS current_stock
            FROM opening_stock_items osi
            JOIN opening_stock_counts osc ON osi.count_id = osc.id
            JOIN products p ON osi.product_id = p.id
            LEFT JOIN branch_inventory bi ON bi.branch_id = osc.branch_id AND bi.product_id = osi.product_id
            WHERE osi.id = ?
        `).bind(itemId).first();

        if (!row) return errorResponse("Opening Stock မှတ်တမ်း ရှာမတွေ့ပါ", 404);

        const newQty = body.opening_qty !== undefined || body.quantity !== undefined
            ? roundQty(body.opening_qty ?? body.quantity)
            : roundQty(row.quantity);

        if (newQty <= 0) {
            return errorResponse("ကနဦးလက်ကျန် အရေအတွက်သည် သုညထက် ကြီးရပါမည်", 400);
        }

        const diffQty = roundQty(newQty - roundQty(row.quantity));
        if (roundQty(row.current_stock) + diffQty < 0) {
            return errorResponse(
                `ဤပစ္စည်းသည် အရောင်း/လွှဲပြောင်းထားပြီးဖြစ်သဖြင့် လက်ရှိလက်ကျန် (${row.current_stock}) ထက် လျှော့ချ၍ မရနိုင်ပါ`,
                400
            );
        }

        const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.as_of_date ?? body.date ?? "").trim())
            ? String(body.as_of_date ?? body.date).trim()
            : row.as_of_date;

        const category = String(body.category ?? row.category ?? "").trim();
        const itemName = String(body.item_name ?? body.itemName ?? row.item_name ?? "").trim();
        const shopCategory = normalizeShopCategory(body.shop_category ?? body.shopCategory ?? row.shop_category, category);
        const pattern = body.pattern !== undefined ? (body.pattern ? String(body.pattern).trim() : null) : row.pattern;
        const color = body.color !== undefined ? (body.color ? String(body.color).trim() : null) : row.color;
        const size = body.size && String(body.size).trim() !== "" ? String(body.size).trim() : row.size;
        const costPrice = body.cost_price !== undefined ? Math.max(0, roundKyat(body.cost_price)) : roundKyat(row.cost_price);
        const retailPrice = body.retail_price !== undefined ? Math.max(0, roundKyat(body.retail_price)) : roundKyat(row.retail_price);
        const wholesalePrice = body.wholesale_price !== undefined ? Math.max(0, roundKyat(body.wholesale_price)) : roundKyat(row.wholesale_price);

        const batch = [
            env.DB.prepare(`
                UPDATE products
                SET shop_category = ?, category = ?, item_name = ?, pattern = ?, color = ?, size = ?,
                    cost_price = ?, retail_price = ?, wholesale_price = ?
                WHERE id = ?
            `).bind(shopCategory, category, itemName, pattern, color, size, costPrice, retailPrice, wholesalePrice, Number(row.product_id)),
            env.DB.prepare("UPDATE opening_stock_counts SET as_of_date = ? WHERE id = ?").bind(asOfDate, Number(row.count_id)),
            env.DB.prepare("UPDATE opening_stock_items SET quantity = ? WHERE id = ?").bind(newQty, itemId)
        ];

        if (diffQty !== 0) {
            batch.push(
                env.DB.prepare(`
                    INSERT INTO branch_inventory (branch_id, product_id, quantity)
                    VALUES (?, ?, ?)
                    ON CONFLICT(branch_id, product_id) DO UPDATE SET
                        quantity = branch_inventory.quantity + excluded.quantity,
                        updated_at = CURRENT_TIMESTAMP
                `).bind(Number(row.branch_id), Number(row.product_id), diffQty),
                createStockMovementStmt(env.DB, {
                    branchId: Number(row.branch_id),
                    productId: Number(row.product_id),
                    movementType: diffQty > 0 ? "OPENING" : "ADJUSTMENT_OUT",
                    quantity: Math.abs(diffQty),
                    effectiveDate: asOfDate,
                    sourceTable: "opening_stock_counts",
                    sourceId: Number(row.count_id),
                    reason: `Edited Opening Stock item #${itemId} (${row.quantity} -> ${newQty})`,
                    createdBy: currentUserId,
                    approvedBy: currentUserId
                })
            );
        }

        try {
            await env.DB.batch(batch);
        } catch (err) {
            if (String(err.message).includes("CHECK constraint")) {
                return errorResponse("စတော့လက်ကျန် မလုံလောက်သဖြင့် လျှော့ချ၍ မရနိုင်ပါ", 400);
            }
            throw err;
        }

        await logAudit(env.DB, {
            branchId: row.branch_id,
            userId: currentUserId,
            action: "UPDATE_OPENING_STOCK_ITEM",
            tableName: "opening_stock_items",
            recordId: itemId,
            details: { old_qty: row.quantity, new_qty: newQty, shop_category: shopCategory }
        });

        return jsonResponse({ message: "Opening Stock မှတ်တမ်း ပြင်ဆင်သိမ်းဆည်းပြီးပါပြီ" });
    }

    // 6.5 DELETE /api/opening-stock/item/:itemId (Safely revert single Opening Stock entry)
    if (path.startsWith("/api/opening-stock/item/") && method === "DELETE") {
        requirePermission(auth, "opening.delete", "Opening Stock ဖျက်သိမ်းခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const itemId = Number(path.split("/").pop());
        if (!itemId) return errorResponse("ID မမှန်ကန်ပါ", 400);

        const row = await env.DB.prepare(`
            SELECT osi.id, osi.count_id, osi.product_id, osi.quantity,
                   osc.branch_id, p.item_name,
                   COALESCE(bi.quantity, 0) AS current_stock
            FROM opening_stock_items osi
            JOIN opening_stock_counts osc ON osi.count_id = osc.id
            JOIN products p ON osi.product_id = p.id
            LEFT JOIN branch_inventory bi ON bi.branch_id = osc.branch_id AND bi.product_id = osi.product_id
            WHERE osi.id = ?
        `).bind(itemId).first();

        if (!row) return errorResponse("Opening Stock မှတ်တမ်း ရှာမတွေ့ပါ", 404);

        const qty = roundQty(row.quantity);
        if (roundQty(row.current_stock) < qty) {
            return errorResponse(
                `"${row.item_name}" သည် ရောင်းချ/လွှဲပြောင်းထားပြီးဖြစ်သဖြင့် လက်ကျန် (${row.current_stock}) မလုံလောက်၍ ဖျက်၍မရပါ။ Stock Adjustment မှ ပြင်ဆင်ပါ။`,
                400
            );
        }

        const otherItems = await env.DB.prepare(
            "SELECT COUNT(id) AS cnt FROM opening_stock_items WHERE count_id = ? AND id != ?"
        ).bind(Number(row.count_id), itemId).first();

        const batch = [
            env.DB.prepare("DELETE FROM opening_stock_items WHERE id = ?").bind(itemId),
            env.DB.prepare(`
                UPDATE branch_inventory
                SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP
                WHERE branch_id = ? AND product_id = ?
            `).bind(qty, Number(row.branch_id), Number(row.product_id)),
            env.DB.prepare(`
                DELETE FROM stock_movements
                WHERE source_table = 'opening_stock_counts' AND source_id = ? AND product_id = ?
            `).bind(Number(row.count_id), Number(row.product_id))
        ];

        if (Number(otherItems?.cnt || 0) === 0) {
            batch.push(
                env.DB.prepare("DELETE FROM opening_stock_counts WHERE id = ?").bind(Number(row.count_id))
            );
        }

        try {
            await env.DB.batch(batch);
        } catch (err) {
            if (String(err.message).includes("CHECK constraint")) {
                return errorResponse("စတော့လက်ကျန် မလုံလောက်တော့သဖြင့် ဖျက်သိမ်း၍ မရနိုင်ပါ", 400);
            }
            throw err;
        }

        await logAudit(env.DB, {
            branchId: row.branch_id,
            userId: currentUserId,
            action: "DELETE_OPENING_STOCK_ITEM",
            tableName: "opening_stock_items",
            recordId: itemId,
            details: { product_id: row.product_id, item_name: row.item_name, reverted_qty: qty }
        });

        return jsonResponse({ message: `Opening Stock မှတ်တမ်း (${row.item_name} • ${qty}) ဖျက်သိမ်းပြီး စတော့ပြန်နုတ်ပြီးပါပြီ` });
    }

    // =========================================================================
    // 7. PHYSICAL STOCK COUNT & ADJUSTMENTS API
    // =========================================================================
    if (path === "/api/adjustments" && method === "GET") {
        requirePermission(auth, "adjustment.view", "Stock Adjustment ကြည့်ရှုခွင့် မရှိပါ");

        const requestedBranch = url.searchParams.get("branch_id");
        const resolvedBranch = resolveBranchId(auth, requestedBranch, { allowAllForAdmin: true });
        const statusFilter = url.searchParams.get("status");

        const whereClauses = [];
        const bindings = [];

        if (resolvedBranch !== "ALL") {
            whereClauses.push("sa.branch_id = ?");
            bindings.push(Number(resolvedBranch));
        }
        if (statusFilter && String(statusFilter).trim() !== "") {
            whereClauses.push("sa.status = ?");
            bindings.push(String(statusFilter).trim().toLowerCase());
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

        const { results } = await env.DB.prepare(`
            SELECT 
                sa.*,
                b.name AS branch_name, b.code AS branch_code,
                cu.full_name AS created_by_name,
                du.full_name AS decided_by_name,
                (SELECT COUNT(id) FROM stock_adjustment_items sai WHERE sai.adjustment_id = sa.id) AS item_count
            FROM stock_adjustments sa
            JOIN branches b ON sa.branch_id = b.id
            LEFT JOIN users cu ON sa.created_by = cu.id
            LEFT JOIN users du ON sa.decided_by = du.id
            ${whereSql}
            ORDER BY sa.id DESC LIMIT 500
        `).bind(...bindings).all();

        return jsonResponse(results || []);
    }

    if (path.startsWith("/api/adjustments/") && path.split("/").filter(Boolean).length === 3 && method === "GET") {
        requirePermission(auth, "adjustment.view");
        const adjId = Number(path.split("/").pop());
        if (!adjId) return errorResponse("ID မမှန်ကန်ပါ", 400);

        const header = await env.DB.prepare(`
            SELECT sa.*, b.name AS branch_name, b.code AS branch_code,
                   cu.full_name AS created_by_name, du.full_name AS decided_by_name
            FROM stock_adjustments sa
            JOIN branches b ON sa.branch_id = b.id
            LEFT JOIN users cu ON sa.created_by = cu.id
            LEFT JOIN users du ON sa.decided_by = du.id
            WHERE sa.id = ?
        `).bind(adjId).first();

        if (!header) return errorResponse("Adjustment စာရွက် ရှာမတွေ့ပါ", 404);
        if ((currentUserRole === "branch_manager" || currentUserRole === "cashier") && Number(header.branch_id) !== userBranchId) {
            return errorResponse("အခြားဆိုင်ခွဲ၏ Adjustment အား ကြည့်ရှုခွင့် မရှိပါ", 403);
        }

        const { results: items } = await env.DB.prepare(`
            SELECT sai.*, p.sku, p.barcode, p.category, p.item_name, p.color, p.size
            FROM stock_adjustment_items sai
            JOIN products p ON sai.product_id = p.id
            WHERE sai.adjustment_id = ?
            ORDER BY p.category ASC, p.item_name ASC
        `).bind(adjId).all();

        return jsonResponse({ ...header, items: items || [] });
    }

    if (path === "/api/adjustments" && method === "POST") {
        requirePermission(auth, "adjustment.create", "Stock Count / Adjustment ဖန်တီးခွင့် မရှိပါ");

        const body = await request.json().catch(() => ({}));
        const branchId = resolveBranchId(auth, body.branch_id ?? body.branchId, { isWrite: true, strictStaffCheck: true });
        const effectiveDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.effective_date ?? body.effectiveDate ?? "").trim())
            ? String(body.effective_date ?? body.effectiveDate).trim()
            : getMyanmarTodayDate();
        const notes = body.notes ? String(body.notes).trim() : null;
        const autoSubmit = Boolean(body.submit || body.status === "submitted");
        const items = Array.isArray(body.items) ? body.items : [];

        if (items.length === 0) {
            return errorResponse("စစ်ဆေးထားသော ပစ္စည်းစာရင်း (items) ထည့်သွင်းပေးပါ", 400);
        }

        const { results: sysRows } = await env.DB.prepare(`
            SELECT p.id, p.item_name, p.cost_price, COALESCE(bi.quantity, 0) AS system_qty
            FROM products p
            LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
            WHERE p.is_active = 1
        `).bind(branchId).all();

        const prodMap = new Map((sysRows || []).map(r => [Number(r.id), r]));
        const validatedItems = [];
        let totalVarianceValue = 0;

        for (const it of items) {
            const pid = Number(it.product_id ?? it.productId);
            const prod = prodMap.get(pid);
            if (!prod) {
                return errorResponse(`ပစ္စည်း (ID: ${pid}) ရှာမတွေ့ပါ`, 404);
            }

            const countedQty = roundQty(it.counted_qty ?? it.countedQty);
            if (countedQty < 0) {
                return errorResponse(`"${prod.item_name}" ရေတွက်အရေအတွက်သည် သုညအောက် မငယ်ရပါ`, 400);
            }

            const systemQty = roundQty(prod.system_qty);
            const diffQty = roundQty(countedQty - systemQty);
            const reason = String(it.reason || "").trim();

            if (diffQty !== 0 && !reason) {
                return errorResponse(`"${prod.item_name}" တွင် ကွဲလွဲမှု (${diffQty}) ရှိနေပါသဖြင့် အကြောင်းရင်း (reason) မဖြစ်မနေ ထည့်သွင်းပေးပါ`, 400);
            }

            const unitCost = roundKyat(prod.cost_price || 0);
            totalVarianceValue += roundKyat(Math.abs(diffQty) * unitCost);

            validatedItems.push({
                product_id: pid,
                system_qty: systemQty,
                counted_qty: countedQty,
                diff_qty: diffQty,
                unit_cost: unitCost,
                reason: reason || "No variance"
            });
        }

        const refNo = await generateUniqueInvoice(env.DB, "ADJ", branchId);
        const initialStatus = autoSubmit ? "submitted" : "draft";

        const insRes = await env.DB.prepare(`
            INSERT INTO stock_adjustments (
                reference_no, branch_id, status, effective_date, total_variance_value, notes, created_by, submitted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ${autoSubmit ? "CURRENT_TIMESTAMP" : "NULL"})
        `).bind(refNo, branchId, initialStatus, effectiveDate, totalVarianceValue, notes, currentUserId).run();

        const adjId = insRes.meta.last_row_id;
        const itemBatch = validatedItems.map(vi =>
            env.DB.prepare(`
                INSERT INTO stock_adjustment_items (
                    adjustment_id, product_id, system_qty, counted_qty, diff_qty, unit_cost, reason
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
            `).bind(adjId, vi.product_id, vi.system_qty, vi.counted_qty, vi.diff_qty, vi.unit_cost, vi.reason)
        );

        await env.DB.batch(itemBatch);

        return jsonResponse({
            id: adjId,
            reference_no: refNo,
            status: initialStatus,
            total_variance_value: totalVarianceValue,
            requires_admin_approval: totalVarianceValue > HIGH_VALUE_ADJUSTMENT_THRESHOLD_KYAT,
            message: autoSubmit
                ? "Stock Count & Adjustment တင်ပြပြီးပါပြီ (Approve စောင့်ဆိုင်းနေပါသည်)"
                : "Stock Count မူကြမ်း (Draft) သိမ်းဆည်းပြီးပါပြီ"
        }, 201);
    }

    if (path.startsWith("/api/adjustments/") && path.endsWith("/submit") && method === "POST") {
        requirePermission(auth, "adjustment.submit");
        const adjId = Number(path.split("/")[3]);
        if (!adjId) return errorResponse("ID မမှန်ကန်ပါ", 400);

        const header = await env.DB.prepare("SELECT * FROM stock_adjustments WHERE id = ?").bind(adjId).first();
        if (!header) return errorResponse("Adjustment စာရွက် ရှာမတွေ့ပါ", 404);
        if ((currentUserRole === "branch_manager" || currentUserRole === "cashier") && Number(header.branch_id) !== userBranchId) {
            return errorResponse("အခြားဆိုင်ခွဲ၏ Adjustment အား Submit လုပ်ခွင့် မရှိပါ", 403);
        }
        if (header.status !== "draft" && header.status !== "rejected") {
            return errorResponse(`လက်ရှိအခြေအနေ (${header.status}) မှ Submit လုပ်၍ မရပါ`, 400);
        }

        await env.DB.prepare(`
            UPDATE stock_adjustments
            SET status = 'submitted', submitted_at = CURRENT_TIMESTAMP, reject_reason = NULL
            WHERE id = ? AND status IN ('draft', 'rejected')
        `).bind(adjId).run();

        return jsonResponse({ id: adjId, status: "submitted", message: "Adjustment အတည်ပြုချက်တောင်းခံရန် ပေးပို့ပြီးပါပြီ" });
    }

    if (path.startsWith("/api/adjustments/") && path.endsWith("/approve") && method === "POST") {
        requirePermission(auth, "adjustment.approve", "Stock Adjustment အတည်ပြုခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const adjId = Number(path.split("/")[3]);
        if (!adjId) return errorResponse("ID မမှန်ကန်ပါ", 400);

        const header = await env.DB.prepare("SELECT * FROM stock_adjustments WHERE id = ?").bind(adjId).first();
        if (!header) return errorResponse("Adjustment စာရွက် ရှာမတွေ့ပါ", 404);
        if (header.status === "approved") {
            return errorResponse("ဤ Adjustment စာရွက်သည် အတည်ပြုပြီးသား ဖြစ်ပါသည်", 409);
        }
        if (header.status !== "submitted") {
            return errorResponse(`Submitted တင်ထားသော စာရွက်ကိုသာ Approve လုပ်နိုင်ပါသည် (လက်ရှိ: ${header.status})`, 400);
        }

        if (Number(header.total_variance_value) > HIGH_VALUE_ADJUSTMENT_THRESHOLD_KYAT) {
            requirePermission(
                auth,
                "adjustment.approve_high_value",
                `ကွဲလွဲမှုတန်ဖိုး (${Number(header.total_variance_value).toLocaleString()} Ks) သည် သတ်မှတ်ပမာဏ (${HIGH_VALUE_ADJUSTMENT_THRESHOLD_KYAT.toLocaleString()} Ks) ထက် ကျော်လွန်နေပါသဖြင့် Admin တစ်ဦးတည်းသာ အတည်ပြုနိုင်ပါသည်`
            );
        }

        const branchId = Number(header.branch_id);
        const [itemsRes, stockRes] = await env.DB.batch([
            env.DB.prepare("SELECT * FROM stock_adjustment_items WHERE adjustment_id = ?").bind(adjId),
            env.DB.prepare("SELECT product_id, quantity FROM branch_inventory WHERE branch_id = ?").bind(branchId)
        ]);

        const items = itemsRes.results || [];
        const stockMap = new Map((stockRes.results || []).map(r => [Number(r.product_id), roundQty(r.quantity)]));

        const batch = [
            env.DB.prepare(`
                UPDATE stock_adjustments
                SET status = 'approved', decided_by = ?, decided_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'submitted'
            `).bind(currentUserId, adjId)
        ];

        for (const it of items) {
            const diffQty = roundQty(it.diff_qty);
            if (diffQty === 0) continue;

            const pid = Number(it.product_id);
            const currentQty = stockMap.get(pid) || 0;
            if (currentQty + diffQty < 0) {
                return errorResponse(`ပစ္စည်း (ID: ${pid}) ၏ လက်ရှိလက်ကျန် (${currentQty}) သည် ပြင်ဆင်မည့်ပမာဏ (${diffQty}) အတွက် မလုံလောက်ပါ`, 400);
            }

            if (diffQty > 0) {
                batch.push(
                    env.DB.prepare(`
                        INSERT INTO branch_inventory (branch_id, product_id, quantity)
                        VALUES (?, ?, ?)
                        ON CONFLICT(branch_id, product_id) DO UPDATE SET
                            quantity = branch_inventory.quantity + excluded.quantity,
                            updated_at = CURRENT_TIMESTAMP
                    `).bind(branchId, pid, diffQty),
                    createStockMovementStmt(env.DB, {
                        branchId,
                        productId: pid,
                        movementType: "ADJUSTMENT_IN",
                        quantity: diffQty,
                        effectiveDate: header.effective_date,
                        sourceTable: "stock_adjustments",
                        sourceId: adjId,
                        reason: it.reason,
                        createdBy: Number(header.created_by),
                        approvedBy: currentUserId
                    })
                );
            } else {
                const absOut = Math.abs(diffQty);
                batch.push(
                    env.DB.prepare(`
                        UPDATE branch_inventory
                        SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP
                        WHERE branch_id = ? AND product_id = ?
                    `).bind(absOut, branchId, pid),
                    createStockMovementStmt(env.DB, {
                        branchId,
                        productId: pid,
                        movementType: "ADJUSTMENT_OUT",
                        quantity: absOut,
                        effectiveDate: header.effective_date,
                        sourceTable: "stock_adjustments",
                        sourceId: adjId,
                        reason: it.reason,
                        createdBy: Number(header.created_by),
                        approvedBy: currentUserId
                    })
                );
            }
        }

        try {
            const batchResults = await env.DB.batch(batch);
            if (!batchResults[0]?.meta?.changes) {
                return errorResponse("Adjustment အခြေအနေ ပြောင်းလဲသွားပြီ ဖြစ်ပါသည်", 409);
            }
        } catch (err) {
            if (String(err.message).includes("CHECK constraint")) {
                return errorResponse("လက်ရှိစတော့လက်ကျန်သည် နှုတ်မည့်ပမာဏအတွက် မလုံလောက်တော့ပါ", 400);
            }
            throw err;
        }

        await logAudit(env.DB, {
            branchId,
            userId: currentUserId,
            action: "APPROVE_STOCK_ADJUSTMENT",
            tableName: "stock_adjustments",
            recordId: adjId,
            details: { reference_no: header.reference_no, total_variance_value: header.total_variance_value }
        });

        return jsonResponse({
            id: adjId,
            status: "approved",
            message: "Stock Adjustment အတည်ပြုပြီး လက်ကျန်စတော့နှင့် Movement Ledger ပြင်ဆင်ပြီးပါပြီ"
        });
    }

    if (path.startsWith("/api/adjustments/") && path.endsWith("/reject") && method === "POST") {
        requirePermission(auth, "adjustment.reject", "Stock Adjustment ငြင်းပယ်ခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်");

        const adjId = Number(path.split("/")[3]);
        const body = await request.json().catch(() => ({}));
        const reason = String(body.reason ?? body.reject_reason ?? "").trim();

        if (!adjId || !reason) {
            return errorResponse("ငြင်းပယ်ရသည့် အကြောင်းပြချက် (reason) မဖြစ်မနေ ရေးသားပေးပါ", 400);
        }

        const adjRes = await env.DB.prepare(`
            UPDATE stock_adjustments
            SET status = 'rejected', decided_by = ?, decided_at = CURRENT_TIMESTAMP, reject_reason = ?
            WHERE id = ? AND status = 'submitted'
        `).bind(currentUserId, reason, adjId).run();

        if (!adjRes.meta.changes) {
            return errorResponse("Submitted အခြေအနေရှိသော Adjustment စာရွက်ကိုသာ Reject လုပ်နိုင်ပါသည်", 400);
        }

        return jsonResponse({ id: adjId, status: "rejected", message: "Stock Adjustment အား Reject ပြုလုပ်ပြီးပါပြီ" });
    }

    // =========================================================================
    // 8. MAIN WAREHOUSE DIRECT STOCK-IN & BULK CSV IMPORT API
    // (Admin, Finance & Warehouse-assigned Branch Manager; Stock + Yarn; No Cashbook)
    // =========================================================================

    // 8.1 POST /api/warehouse/stock-in (Single Add New in Main Warehouse)
    if (path === "/api/warehouse/stock-in" && method === "POST") {
        if (!["admin", "finance", "branch_manager"].includes(currentUserRole)) {
            return errorResponse("Main Warehouse ထဲသို့ စတော့သွင်းခွင့် မရှိပါ", 403);
        }

        const body = await request.json().catch(() => ({}));
        const branchId = resolveBranchId(auth, body.branch_id ?? body.branchId, {
            isWrite: true,
            strictStaffCheck: true
        });

        const branchRow = await env.DB.prepare(
            "SELECT id, code, name, type FROM branches WHERE id = ? AND is_active = 1"
        ).bind(branchId).first();

        if (!branchRow) {
            return errorResponse("ရွေးချယ်ထားသော ဂိုဒေါင် ရှာမတွေ့ပါ", 404);
        }
        if (!isWarehouseRecord(branchRow)) {
            return errorResponse("Main Warehouse (ပင်မ ဂိုဒေါင်) အတွက်သာ တိုက်ရိုက်စတော့သွင်းခွင့် ရှိပါသည်", 403);
        }

        const effectiveDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.effective_date ?? body.effectiveDate ?? body.date ?? "").trim())
            ? String(body.effective_date ?? body.effectiveDate ?? body.date).trim()
            : getMyanmarTodayDate();
        const qty = roundQty(body.quantity ?? body.qty ?? body.stock_in ?? 0);
        const notes = body.notes && String(body.notes).trim() !== "" ? String(body.notes).trim() : null;

        if (qty <= 0) {
            return errorResponse("စတော့အဝင် အရေအတွက်သည် သုညထက် ကြီးရပါမည်", 400);
        }

        let targetProductId = Number(body.product_id ?? body.productId ?? 0);
        let finalSku = body.sku && String(body.sku).trim() !== "" && String(body.sku).trim() !== "-" ? String(body.sku).trim() : null;
        let finalBarcode = body.barcode && String(body.barcode).trim() !== "" && String(body.barcode).trim() !== "-" ? String(body.barcode).trim() : null;
        let shopCategory = normalizeShopCategory(body.shop_category ?? body.shopCategory, body.category);

        const costPrice = Math.max(0, roundKyat(body.cost_price ?? body.costPrice ?? 0));
        const retailPrice = Math.max(0, roundKyat(body.retail_price ?? body.retailPrice ?? 0));
        const wholesalePrice = Math.max(0, roundKyat(body.wholesale_price ?? body.wholesalePrice ?? retailPrice));

        if (targetProductId > 0) {
            const existingProd = await env.DB.prepare(
                "SELECT id, sku, barcode, shop_category, category, cost_price, retail_price, wholesale_price FROM products WHERE id = ? AND is_active = 1"
            ).bind(targetProductId).first();

            if (!existingProd) {
                return errorResponse("ရွေးချယ်ထားသော ပစ္စည်း Master ရှာမတွေ့ပါ", 404);
            }

            finalSku = existingProd.sku;
            finalBarcode = existingProd.barcode;
            shopCategory = normalizeShopCategory(existingProd.shop_category, existingProd.category);

            if (can(auth, "product.update")) {
                const nextCost = body.cost_price !== undefined ? costPrice : roundKyat(existingProd.cost_price || 0);
                const nextRetail = body.retail_price !== undefined ? retailPrice : roundKyat(existingProd.retail_price || 0);
                const nextWholesale = body.wholesale_price !== undefined ? wholesalePrice : roundKyat(existingProd.wholesale_price || 0);

                if (
                    nextCost !== roundKyat(existingProd.cost_price || 0) ||
                    nextRetail !== roundKyat(existingProd.retail_price || 0) ||
                    nextWholesale !== roundKyat(existingProd.wholesale_price || 0)
                ) {
                    await env.DB.prepare(
                        "UPDATE products SET cost_price = ?, retail_price = ?, wholesale_price = ? WHERE id = ?"
                    ).bind(nextCost, nextRetail, nextWholesale, targetProductId).run();
                }
            }
        } else {
            const category = String(body.category || "").trim();
            const itemName = String(body.item_name ?? body.itemName ?? "").trim();
            if (!category || !itemName) {
                return errorResponse("အမျိုးအစား (Category) နှင့် ပစ္စည်းအမည် (Item Name) မဖြစ်မနေ လိုအပ်ပါသည်", 400);
            }

            const pattern = body.pattern && String(body.pattern).trim() !== "" ? String(body.pattern).trim() : null;
            const color = body.color && String(body.color).trim() !== "" ? String(body.color).trim() : null;
            const defaultUnit = shopCategory === "yarn" ? "ပေါင်" : "ထည်";
            const size = body.size && String(body.size).trim() !== "" ? String(body.size).trim() : defaultUnit;
            const alertQuantity = Math.max(0, roundQty(body.alert_quantity ?? body.alertQuantity ?? (shopCategory === "yarn" ? 10 : 5)));

            let matchedProd = null;
            if (finalSku || finalBarcode) {
                matchedProd = await env.DB.prepare(`
                    SELECT id, sku, barcode, shop_category, cost_price, retail_price, wholesale_price, is_active, item_name
                    FROM products
                    WHERE (? IS NOT NULL AND sku = ?) OR (? IS NOT NULL AND barcode = ?)
                    LIMIT 1
                `).bind(finalSku, finalSku, finalBarcode, finalBarcode).first();

                if (matchedProd && Number(matchedProd.is_active) === 0) {
                    return errorResponse(
                        `SKU/Barcode "${finalSku || finalBarcode}" သည် ယခင်ပိတ်သိမ်းထားသော ပစ္စည်း (${matchedProd.item_name}) တွင် ရှိနေပါသည်`,
                        409
                    );
                }
            }

            if (!matchedProd) {
                const { results: sameCatProds } = await env.DB.prepare(`
                    SELECT id, sku, barcode, shop_category, category, item_name, pattern, color, size, cost_price, retail_price, wholesale_price
                    FROM products
                    WHERE is_active = 1 AND LOWER(TRIM(item_name)) = LOWER(?) AND LOWER(TRIM(category)) = LOWER(?)
                `).bind(itemName, category).all();

                const targetSig = buildProductSignature({ shopCategory, category, itemName, pattern, color, size });
                matchedProd = (sameCatProds || []).find(p =>
                    buildProductSignature({
                        shopCategory: p.shop_category,
                        category: p.category,
                        itemName: p.item_name,
                        pattern: p.pattern,
                        color: p.color,
                        size: p.size
                    }) === targetSig
                ) || null;
            }

            if (matchedProd) {
                targetProductId = Number(matchedProd.id);
                finalSku = matchedProd.sku;
                finalBarcode = matchedProd.barcode;
                shopCategory = normalizeShopCategory(matchedProd.shop_category, category);

                const nextCost = Number(matchedProd.cost_price || 0) === 0 && costPrice > 0 ? costPrice : Number(matchedProd.cost_price || 0);
                const nextRetail = Number(matchedProd.retail_price || 0) === 0 && retailPrice > 0 ? retailPrice : Number(matchedProd.retail_price || 0);
                const nextWholesale = Number(matchedProd.wholesale_price || 0) === 0 && wholesalePrice > 0 ? wholesalePrice : Number(matchedProd.wholesale_price || 0);
                if (nextCost !== Number(matchedProd.cost_price || 0) || nextRetail !== Number(matchedProd.retail_price || 0) || nextWholesale !== Number(matchedProd.wholesale_price || 0)) {
                    await env.DB.prepare(
                        "UPDATE products SET cost_price = ?, retail_price = ?, wholesale_price = ? WHERE id = ?"
                    ).bind(nextCost, nextRetail, nextWholesale, targetProductId).run();
                }
            } else {
                const codes = await generateProductCodes(env.DB, category, finalSku, finalBarcode, shopCategory);
                finalSku = codes.sku;
                finalBarcode = codes.barcode;

                const prodIns = await env.DB.prepare(`
                    INSERT INTO products (
                        sku, barcode, shop_category, category, item_name, pattern, size, color,
                        product_type, cost_price, retail_price, wholesale_price, alert_quantity, is_active
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manufactured', ?, ?, ?, ?, 1)
                `).bind(
                    finalSku, finalBarcode, shopCategory, category, itemName, pattern, size, color,
                    costPrice, retailPrice, wholesalePrice, alertQuantity
                ).run();

                targetProductId = Number(prodIns.meta.last_row_id);
            }
        }

        const reasonText = notes ? `Warehouse Stock In: ${notes}` : "Warehouse Direct Stock In";

        await env.DB.batch([
            env.DB.prepare(`
                INSERT INTO branch_inventory (branch_id, product_id, quantity)
                VALUES (?, ?, ?)
                ON CONFLICT(branch_id, product_id) DO UPDATE SET
                    quantity = branch_inventory.quantity + excluded.quantity,
                    updated_at = CURRENT_TIMESTAMP
            `).bind(branchId, targetProductId, qty),
            createStockMovementStmt(env.DB, {
                branchId,
                productId: targetProductId,
                movementType: "PURCHASE_IN",
                quantity: qty,
                effectiveDate,
                sourceTable: "warehouse_stock_in",
                sourceId: null,
                reason: reasonText,
                createdBy: currentUserId,
                approvedBy: currentUserId
            })
        ]);

        await logAudit(env.DB, {
            branchId,
            userId: currentUserId,
            action: "WAREHOUSE_DIRECT_STOCK_IN",
            tableName: "stock_movements",
            recordId: targetProductId,
            details: {
                branch_id: branchId,
                product_id: targetProductId,
                sku: finalSku,
                shop_category: shopCategory,
                quantity: qty,
                effective_date: effectiveDate,
                notes
            }
        });

        return jsonResponse({
            branch_id: branchId,
            product_id: targetProductId,
            sku: finalSku,
            barcode: finalBarcode,
            shop_category: shopCategory,
            quantity: qty,
            message: `${branchRow.name} ထဲသို့ (${finalSku} • +${qty}) စတော့အဝင် သိမ်းဆည်းပြီးပါပြီ`
        }, 201);
    }

    // 8.2 POST /api/warehouse/bulk (CSV Bulk Stock-In into Main Warehouse)
    if (path === "/api/warehouse/bulk" && method === "POST") {
        if (!["admin", "finance", "branch_manager"].includes(currentUserRole)) {
            return errorResponse("Main Warehouse CSV သွင်းခွင့် မရှိပါ", 403);
        }

        const body = await request.json().catch(() => ({}));
        const branchId = resolveBranchId(auth, body.branch_id ?? body.branchId, {
            isWrite: true,
            strictStaffCheck: true
        });

        const branchRow = await env.DB.prepare(
            "SELECT id, code, name, type FROM branches WHERE id = ? AND is_active = 1"
        ).bind(branchId).first();

        if (!branchRow) {
            return errorResponse("ရွေးချယ်ထားသော ဂိုဒေါင် ရှာမတွေ့ပါ", 404);
        }
        if (!isWarehouseRecord(branchRow)) {
            return errorResponse("Main Warehouse (ပင်မ ဂိုဒေါင်) အတွက်သာ CSV စတော့အဝင် သွင်းနိုင်ပါသည်", 403);
        }

        const rawRows = Array.isArray(body.items) ? body.items : [];
        if (rawRows.length === 0) {
            return errorResponse("သွင်းယူမည့် စတော့စာရင်း မပါဝင်ပါ", 400);
        }
        if (rawRows.length > 500) {
            return errorResponse("တစ်ကြိမ်လျှင် အများဆုံး အတန်း ၅၀၀ အထိသာ သွင်းယူနိုင်ပါသည်", 400);
        }

        const defaultDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.effective_date ?? body.effectiveDate ?? body.date ?? "").trim())
            ? String(body.effective_date ?? body.effectiveDate ?? body.date).trim()
            : getMyanmarTodayDate();

        const [allProdsRes, seqRowsRes] = await env.DB.batch([
            env.DB.prepare("SELECT id, sku, barcode, shop_category, category, item_name, pattern, size, color, cost_price, retail_price, wholesale_price, is_active FROM products"),
            env.DB.prepare("SELECT prefix, last_seq FROM product_sequences")
        ]);

        const allProds = allProdsRes.results || [];
        const usedCodes = new Set();
        const inactiveCodes = new Set();
        const prodBySku = new Map();
        const prodByBarcode = new Map();
        const prodBySig = new Map();

        for (const p of allProds) {
            if (p.sku) {
                const sTrim = String(p.sku).trim();
                usedCodes.add(sTrim);
                if (Number(p.is_active) === 1) prodBySku.set(sTrim.toLowerCase(), p);
                else inactiveCodes.add(sTrim.toLowerCase());
            }
            if (p.barcode) {
                const bTrim = String(p.barcode).trim();
                usedCodes.add(bTrim);
                if (Number(p.is_active) === 1) prodByBarcode.set(bTrim.toLowerCase(), p);
                else inactiveCodes.add(bTrim.toLowerCase());
            }
            if (Number(p.is_active) === 1) {
                const sig = buildProductSignature({
                    shopCategory: p.shop_category,
                    category: p.category,
                    itemName: p.item_name,
                    pattern: p.pattern,
                    color: p.color,
                    size: p.size
                });
                if (!prodBySig.has(sig)) {
                    prodBySig.set(sig, p);
                }
            }
        }

        const seqMap = new Map();
        for (const s of (seqRowsRes.results || [])) {
            seqMap.set(String(s.prefix), Number(s.last_seq || 0));
        }

        const touchedPrefixes = new Set();
        const nextAutoSku = (catName, shopCat) => {
            const prefix = getCategoryPrefix(catName, shopCat);
            let seq = seqMap.get(prefix) || 0;
            while (true) {
                seq += 1;
                const candidate = `${prefix}-${String(seq).padStart(4, "0")}`;
                if (!usedCodes.has(candidate)) {
                    seqMap.set(prefix, seq);
                    touchedPrefixes.add(prefix);
                    usedCodes.add(candidate);
                    return candidate;
                }
            }
        };

        const newProductsToInsert = [];
        const pendingEntries = [];
        let skippedZeroQty = 0;

        for (let idx = 0; idx < rawRows.length; idx++) {
            const r = rawRows[idx];
            const qty = roundQty(r.quantity ?? r.qty ?? r.stock_in ?? r.opening_qty ?? r.current_stock ?? 0);
            if (qty <= 0) {
                skippedZeroQty += 1;
                continue;
            }

            const category = String(r.category || "").trim();
            const itemName = String(r.item_name ?? r.itemName ?? "").trim();
            if (!category || !itemName) {
                return errorResponse(`အတန်း (${idx + 1}) တွင် Category နှင့် Item Name လိုအပ်ပါသည်`, 400);
            }

            const shopCategory = normalizeShopCategory(r.shop_category ?? r.shopCategory, category);
            const pattern = r.pattern && String(r.pattern).trim() !== "" ? String(r.pattern).trim() : null;
            const color = r.color && String(r.color).trim() !== "" ? String(r.color).trim() : null;
            const defaultUnit = shopCategory === "yarn" ? "ပေါင်" : "ထည်";
            const size = r.size && String(r.size).trim() !== "" ? String(r.size).trim() : defaultUnit;

            const rawSku = r.sku && String(r.sku).trim() !== "" && String(r.sku).trim() !== "-" ? String(r.sku).trim() : null;
            const rawBarcode = r.barcode && String(r.barcode).trim() !== "" && String(r.barcode).trim() !== "-" ? String(r.barcode).trim() : null;

            const costPrice = Math.max(0, roundKyat(r.cost_price ?? r.costPrice ?? 0));
            const retailPrice = Math.max(0, roundKyat(r.retail_price ?? r.retailPrice ?? 0));
            const wholesalePrice = Math.max(0, roundKyat(r.wholesale_price ?? r.wholesalePrice ?? retailPrice));
            const alertQuantity = Math.max(0, roundQty(r.alert_quantity ?? r.alertQuantity ?? (shopCategory === "yarn" ? 10 : 5)));

            const rowDate = /^\d{4}-\d{2}-\d{2}$/.test(String(r.effective_date ?? r.as_of_date ?? r.date ?? "").trim())
                ? String(r.effective_date ?? r.as_of_date ?? r.date).trim()
                : defaultDate;
            const rowNote = r.notes && String(r.notes).trim() !== "" ? String(r.notes).trim() : null;

            let matched = null;
            if (rawSku && prodBySku.has(rawSku.toLowerCase())) {
                matched = prodBySku.get(rawSku.toLowerCase());
            } else if (rawBarcode && prodByBarcode.has(rawBarcode.toLowerCase())) {
                matched = prodByBarcode.get(rawBarcode.toLowerCase());
            } else {
                if (rawSku && inactiveCodes.has(rawSku.toLowerCase())) {
                    return errorResponse(`အတန်း (${idx + 1}) ရှိ SKU "${rawSku}" သည် ပိတ်သိမ်းထားသော ပစ္စည်းဟောင်းတစ်ခုနှင့် ထပ်နေပါသည်`, 409);
                }
                if (rawBarcode && inactiveCodes.has(rawBarcode.toLowerCase())) {
                    return errorResponse(`အတန်း (${idx + 1}) ရှိ Barcode "${rawBarcode}" သည် ပိတ်သိမ်းထားသော ပစ္စည်းဟောင်းတစ်ခုနှင့် ထပ်နေပါသည်`, 409);
                }
                const sig = buildProductSignature({ shopCategory, category, itemName, pattern, color, size });
                if (prodBySig.has(sig)) {
                    matched = prodBySig.get(sig);
                }
            }

            let resolvedSku = null;
            let resolvedProductId = null;

            if (matched) {
                resolvedProductId = Number(matched.id);
                resolvedSku = matched.sku;
            } else {
                const sku = rawSku || nextAutoSku(category, shopCategory);
                const barcode = rawBarcode || sku;
                usedCodes.add(sku);
                usedCodes.add(barcode);

                const newProdPlaceholder = {
                    id: null,
                    sku,
                    barcode,
                    shop_category: shopCategory,
                    category,
                    item_name: itemName,
                    pattern,
                    size,
                    color,
                    cost_price: costPrice,
                    retail_price: retailPrice,
                    wholesale_price: wholesalePrice,
                    alert_quantity: alertQuantity
                };

                prodBySku.set(sku.toLowerCase(), newProdPlaceholder);
                prodByBarcode.set(barcode.toLowerCase(), newProdPlaceholder);
                const sig = buildProductSignature({ shopCategory, category, itemName, pattern, color, size });
                prodBySig.set(sig, newProdPlaceholder);

                newProductsToInsert.push(newProdPlaceholder);
                resolvedSku = sku;
            }

            pendingEntries.push({
                effectiveDate: rowDate,
                productId: resolvedProductId,
                sku: resolvedSku,
                quantity: qty,
                notes: rowNote
            });
        }

        if (pendingEntries.length === 0) {
            return errorResponse("သွင်းယူရန် အရေအတွက် (> 0) ပါသော အချက်အလက် မတွေ့ရှိပါ", 400);
        }

        if (newProductsToInsert.length > 0) {
            const insertProdStmts = newProductsToInsert.map(np =>
                env.DB.prepare(`
                    INSERT INTO products (
                        sku, barcode, shop_category, category, item_name, pattern, size, color,
                        product_type, cost_price, retail_price, wholesale_price, alert_quantity, is_active
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manufactured', ?, ?, ?, ?, 1)
                `).bind(
                    np.sku, np.barcode, np.shop_category, np.category, np.item_name,
                    np.pattern, np.size, np.color, np.cost_price, np.retail_price, np.wholesale_price, np.alert_quantity
                )
            );

            for (const pfx of touchedPrefixes) {
                insertProdStmts.push(
                    env.DB.prepare(`
                        INSERT INTO product_sequences (prefix, last_seq, updated_at)
                        VALUES (?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(prefix) DO UPDATE SET
                            last_seq = MAX(product_sequences.last_seq, excluded.last_seq),
                            updated_at = CURRENT_TIMESTAMP
                    `).bind(pfx, seqMap.get(pfx))
                );
            }

            for (let i = 0; i < insertProdStmts.length; i += 80) {
                await env.DB.batch(insertProdStmts.slice(i, i + 80));
            }

            const { results: refreshedProds } = await env.DB.prepare(
                "SELECT id, sku FROM products WHERE is_active = 1 AND sku IS NOT NULL"
            ).all();
            const skuToIdMap = new Map((refreshedProds || []).map(r => [String(r.sku).trim().toLowerCase(), Number(r.id)]));

            for (const entry of pendingEntries) {
                if (!entry.productId && entry.sku) {
                    entry.productId = skuToIdMap.get(String(entry.sku).trim().toLowerCase()) || null;
                }
            }
        }

        const mergedEntries = new Map();
        for (const entry of pendingEntries) {
            if (!entry.productId) continue;
            const key = `${entry.productId}|${entry.effectiveDate}`;
            if (!mergedEntries.has(key)) {
                mergedEntries.set(key, {
                    productId: entry.productId,
                    effectiveDate: entry.effectiveDate,
                    quantity: 0,
                    notes: entry.notes
                });
            }
            const agg = mergedEntries.get(key);
            agg.quantity = roundQty(agg.quantity + entry.quantity);
            if (!agg.notes && entry.notes) agg.notes = entry.notes;
        }

        const ledgerStmts = [];
        let totalRowsSaved = 0;

        for (const item of mergedEntries.values()) {
            const reasonText = item.notes
                ? `Warehouse CSV Import: ${item.notes}`
                : "Warehouse CSV Bulk Stock In";

            ledgerStmts.push(
                env.DB.prepare(`
                    INSERT INTO branch_inventory (branch_id, product_id, quantity)
                    VALUES (?, ?, ?)
                    ON CONFLICT(branch_id, product_id) DO UPDATE SET
                        quantity = branch_inventory.quantity + excluded.quantity,
                        updated_at = CURRENT_TIMESTAMP
                `).bind(branchId, item.productId, item.quantity),
                createStockMovementStmt(env.DB, {
                    branchId,
                    productId: item.productId,
                    movementType: "PURCHASE_IN",
                    quantity: item.quantity,
                    effectiveDate: item.effectiveDate,
                    sourceTable: "warehouse_bulk_import",
                    sourceId: null,
                    reason: reasonText,
                    createdBy: currentUserId,
                    approvedBy: currentUserId
                })
            );
            totalRowsSaved += 1;
        }

        for (let i = 0; i < ledgerStmts.length; i += 90) {
            await env.DB.batch(ledgerStmts.slice(i, i + 90));
        }

        await logAudit(env.DB, {
            branchId,
            userId: currentUserId,
            action: "WAREHOUSE_BULK_STOCK_IN",
            tableName: "stock_movements",
            recordId: null,
            details: {
                branch_id: branchId,
                imported_entries: totalRowsSaved,
                new_products: newProductsToInsert.length,
                skipped_zero_qty: skippedZeroQty
            }
        });

        return jsonResponse({
            branch_id: branchId,
            importedCount: totalRowsSaved,
            newProductsCount: newProductsToInsert.length,
            skippedZeroQty,
            message: `${branchRow.name} ထဲသို့ စတော့ (${totalRowsSaved}) မျိုး သွင်းယူပြီးပါပြီ (ပစ္စည်းအသစ် ${newProductsToInsert.length} မျိုး Auto Code-128 ဖန်တီးပြီး)`
        }, 201);
    }

    return null;
}
