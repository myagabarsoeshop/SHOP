// =============================================================================
// FILE: gsheet-sync/worker.js
// STANDALONE READ-ONLY D1 -> GOOGLE SHEETS SYNC API WORKER
// Version: 1.0.0 (Safe Read-Only, Dynamic Column Inspection & Dashboard Summary)
// =============================================================================

const MMT_OFFSET_MS = 390 * 60 * 1000; // UTC+6:30

const SENSITIVE_COLUMNS = new Set([
    "password_hash",
    "password_vault",
    "token_version",
    "plain_password"
]);

const INTERNAL_SKIP_TABLES = new Set([
    "schema_migrations",
    "invoice_sequences",
    "product_sequences",
    "login_attempts",
    "sqlite_sequence"
]);

const YARN_MATCH_SQL = "(COALESCE(p.shop_category, 'stock') = 'yarn' OR LOWER(COALESCE(p.category, '')) LIKE '%ချည်%' OR LOWER(COALESCE(p.category, '')) LIKE '%yarn%')";

/**
 * Exact table sync rules matching shop-db structure:
 * - mode: "full"   -> Live balances & masters (always updated, never frozen)
 * - mode: "window" -> Dated transactions/ledgers (<= 30 days updated, > 30 days frozen)
 */
const TABLE_SPECS = {
    // --- Group A: Master & Live Balances (Always Full Sync) ---
    branches: { mode: "full", orderBy: "id ASC" },
    users: { mode: "full", orderBy: "id ASC" },
    cash_categories: { mode: "full", orderBy: "id ASC" },
    products: { mode: "full", orderBy: "id ASC" },
    branch_inventory: { mode: "full", orderBy: "branch_id ASC, product_id ASC" },
    customers: { mode: "full", orderBy: "id ASC" },

    // --- Group B: Dated Parent Transactions & Ledgers ---
    sales: {
        mode: "window",
        dateType: "utc",
        dateCols: ["created_at", "cancelled_at"],
        mmtDateExpr: "date(created_at, '+390 minutes')",
        orderBy: "id ASC"
    },
    purchases: {
        mode: "window",
        dateType: "mixed",
        localDateCols: ["purchase_date"],
        utcCols: ["created_at", "cancelled_at"],
        mmtDateExpr: "COALESCE(purchase_date, date(created_at, '+390 minutes'))",
        orderBy: "id ASC"
    },
    cashbook_entries: {
        mode: "window",
        dateType: "mixed",
        localDateCols: ["entry_date"],
        utcCols: ["created_at"],
        mmtDateExpr: "COALESCE(entry_date, date(created_at, '+390 minutes'))",
        orderBy: "id ASC"
    },
    stock_movements: {
        mode: "window",
        dateType: "mixed",
        localDateCols: ["effective_date"],
        utcCols: ["created_at"],
        mmtDateExpr: "COALESCE(effective_date, date(created_at, '+390 minutes'))",
        orderBy: "id ASC"
    },
    opening_stock_counts: {
        mode: "window",
        dateType: "mixed",
        localDateCols: ["as_of_date"],
        utcCols: ["created_at", "decided_at"],
        mmtDateExpr: "COALESCE(as_of_date, date(created_at, '+390 minutes'))",
        orderBy: "id ASC"
    },
    stock_adjustments: {
        mode: "window",
        dateType: "mixed",
        localDateCols: ["effective_date"],
        utcCols: ["created_at", "submitted_at", "decided_at"],
        mmtDateExpr: "COALESCE(effective_date, date(created_at, '+390 minutes'))",
        orderBy: "id ASC"
    },
    stock_transfers: {
        mode: "window",
        dateType: "utc",
        dateCols: ["created_at", "dispatched_at", "received_at", "cancelled_at"],
        mmtDateExpr: "date(created_at, '+390 minutes')",
        orderBy: "id ASC"
    },
    waste_logs: {
        mode: "window",
        dateType: "utc",
        dateCols: ["created_at"],
        mmtDateExpr: "date(created_at, '+390 minutes')",
        orderBy: "id ASC"
    },
    yarn_issues: {
        mode: "window",
        dateType: "mixed",
        localDateCols: ["issue_date"],
        utcCols: ["created_at"],
        mmtDateExpr: "COALESCE(issue_date, date(created_at, '+390 minutes'))",
        orderBy: "id ASC"
    },
    customer_ledger: {
        mode: "window",
        dateType: "utc",
        dateCols: ["created_at"],
        mmtDateExpr: "date(created_at, '+390 minutes')",
        orderBy: "id ASC"
    },
    supplier_ledger: {
        mode: "window",
        dateType: "utc",
        dateCols: ["created_at"],
        mmtDateExpr: "date(created_at, '+390 minutes')",
        orderBy: "id ASC"
    },
    daily_closings: {
        mode: "window",
        dateType: "local",
        localDateCols: ["closing_date"],
        mmtDateExpr: "closing_date",
        orderBy: "id ASC"
    },
    audit_logs: {
        mode: "window",
        dateType: "utc",
        dateCols: ["created_at"],
        mmtDateExpr: "date(created_at, '+390 minutes')",
        orderBy: "id ASC"
    },

    // --- Group C: Child Detail Tables (Joined to Parent Dates) ---
    sale_items: {
        mode: "window",
        parentTable: "sales",
        parentKey: "sale_id",
        orderBy: "c.id ASC"
    },
    purchase_items: {
        mode: "window",
        parentTable: "purchases",
        parentKey: "purchase_id",
        orderBy: "c.id ASC"
    },
    opening_stock_items: {
        mode: "window",
        parentTable: "opening_stock_counts",
        parentKey: "count_id",
        orderBy: "c.id ASC"
    },
    stock_adjustment_items: {
        mode: "window",
        parentTable: "stock_adjustments",
        parentKey: "adjustment_id",
        orderBy: "c.id ASC"
    }
};

const PREFERRED_TABLE_ORDER = [
    "branches",
    "users",
    "cash_categories",
    "products",
    "branch_inventory",
    "customers",
    "sales",
    "sale_items",
    "purchases",
    "purchase_items",
    "cashbook_entries",
    "stock_movements",
    "opening_stock_counts",
    "opening_stock_items",
    "stock_adjustments",
    "stock_adjustment_items",
    "stock_transfers",
    "waste_logs",
    "yarn_issues",
    "customer_ledger",
    "supplier_ledger",
    "daily_closings",
    "audit_logs"
];

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify({ success: true, data }), {
        status,
        headers: {
            "Content-Type": "application/json;charset=UTF-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"
        }
    });
}

function errorResponse(message, status = 400) {
    return new Response(JSON.stringify({ success: false, error: message }), {
        status,
        headers: {
            "Content-Type": "application/json;charset=UTF-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"
        }
    });
}

function timingSafeEqual(a, b) {
    const strA = String(a || "");
    const strB = String(b || "");
    if (strA.length !== strB.length) return false;
    let diff = 0;
    for (let i = 0; i < strA.length; i++) {
        diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
    }
    return diff === 0;
}

function verifySyncAuth(request, env) {
    const expectedSecret = env && env.SYNC_SECRET ? String(env.SYNC_SECRET).trim() : "";
    if (expectedSecret.length < 16) {
        return {
            ok: false,
            status: 500,
            error: "SYNC_SECRET is not configured on shop-sheet-sync worker (min 16 chars)."
        };
    }

    const headerSecret = request.headers.get("X-Sync-Secret") || "";
    const authHeader = request.headers.get("Authorization") || "";
    const bearerSecret = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const provided = (headerSecret || bearerSecret).trim();

    if (!provided || !timingSafeEqual(provided, expectedSecret)) {
        return {
            ok: false,
            status: 401,
            error: "Unauthorized sync request."
        };
    }
    return { ok: true };
}

function getMyanmarTodayDate(offsetMinutes = 390) {
    const now = new Date(Date.now() + Number(offsetMinutes || 390) * 60 * 1000);
    return now.toISOString().split("T")[0];
}

function addDaysIso(isoDate, deltaDays) {
    const ms = Date.parse(`${isoDate}T00:00:00.000Z`) + (deltaDays * 24 * 60 * 60 * 1000);
    return new Date(ms).toISOString().split("T")[0];
}

function getMyanmarDayUtcBounds(mmtDateStr) {
    const startMs = Date.parse(`${mmtDateStr}T00:00:00.000+06:30`);
    const endMs = Date.parse(`${mmtDateStr}T23:59:59.000+06:30`);
    const toSqliteUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
    return {
        startUtc: toSqliteUtc(startMs),
        endUtc: toSqliteUtc(endMs)
    };
}

function getMyanmarYearUtcBounds(year) {
    const y = /^\d{4}$/.test(String(year || "").trim())
        ? String(year).trim()
        : getMyanmarTodayDate().slice(0, 4);
    const { startUtc } = getMyanmarDayUtcBounds(`${y}-01-01`);
    const { endUtc } = getMyanmarDayUtcBounds(`${y}-12-31`);
    return { year: y, startUtc, endUtc, startDate: `${y}-01-01`, endDate: `${y}-12-31` };
}

function roundKyat(val) {
    const n = Number(val);
    return Number.isFinite(n) ? Math.round(n) : 0;
}

function roundQty(val) {
    const n = Number(val);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

function isValidTableIdentifier(name) {
    return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(String(name || ""));
}

async function listDbTables(db) {
    const { results } = await db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
          AND name NOT LIKE '_cf_%'
        ORDER BY name ASC
    `).all();
    return (results || [])
        .map(r => String(r.name))
        .filter(name => !INTERNAL_SKIP_TABLES.has(name));
}

async function getTableColumns(db, tableName) {
    if (!isValidTableIdentifier(tableName)) return [];
    const { results } = await db.prepare(`PRAGMA table_info(${tableName})`).all();
    return (results || [])
        .map(r => String(r.name))
        .filter(col => !SENSITIVE_COLUMNS.has(col.toLowerCase()));
}

function buildWindowWhereClause(spec, colSet, aliasPrefix, cutoffDate, cutoffUtc) {
    const prefix = aliasPrefix ? `${aliasPrefix}.` : "";
    const parts = [];
    const bindings = [];

    if (spec.localDateCols) {
        for (const c of spec.localDateCols) {
            if (colSet.has(c)) {
                parts.push(`${prefix}${c} >= ?`);
                bindings.push(cutoffDate);
            }
        }
    }

    const utcCols = spec.utcCols || spec.dateCols || [];
    for (const c of utcCols) {
        if (colSet.has(c)) {
            parts.push(`${prefix}${c} >= ?`);
            bindings.push(cutoffUtc);
        }
    }

    if (parts.length === 0) {
        return { whereSql: "", bindings: [] };
    }
    return { whereSql: `(${parts.join(" OR ")})`, bindings };
}

function buildYearWhereClause(spec, colSet, aliasPrefix, yearBounds) {
    const prefix = aliasPrefix ? `${aliasPrefix}.` : "";
    const parts = [];
    const bindings = [];

    if (spec.localDateCols && spec.localDateCols.length > 0) {
        for (const c of spec.localDateCols) {
            if (colSet.has(c)) {
                parts.push(`(${prefix}${c} >= ? AND ${prefix}${c} <= ?)`);
                bindings.push(yearBounds.startDate, yearBounds.endDate);
            }
        }
    }

    if (parts.length === 0) {
        const utcCols = spec.utcCols || spec.dateCols || [];
        for (const c of utcCols) {
            if (colSet.has(c)) {
                parts.push(`(${prefix}${c} >= ? AND ${prefix}${c} <= ?)`);
                bindings.push(yearBounds.startUtc, yearBounds.endUtc);
            }
        }
    }

    if (parts.length === 0) {
        return { whereSql: "", bindings: [] };
    }
    return { whereSql: `(${parts.join(" OR ")})`, bindings };
}

function inferSpecForDynamicTable(tableName, colSet) {
    if (TABLE_SPECS[tableName]) return TABLE_SPECS[tableName];

    const hasCreatedAt = colSet.has("created_at");
    const hasEntryDate = colSet.has("entry_date");
    const hasEffDate = colSet.has("effective_date");
    const orderBy = colSet.has("id") ? "id ASC" : "1";

    if (hasEntryDate || hasEffDate || hasCreatedAt) {
        const localDateCols = [];
        if (hasEntryDate) localDateCols.push("entry_date");
        if (hasEffDate) localDateCols.push("effective_date");
        return {
            mode: "window",
            dateType: localDateCols.length > 0 ? "mixed" : "utc",
            localDateCols,
            utcCols: hasCreatedAt ? ["created_at"] : [],
            orderBy
        };
    }
    return { mode: "full", orderBy };
}

async function handleManifest(env) {
    const offsetMin = Number(env.TIMEZONE_OFFSET_MINUTES || 390);
    const todayMmt = getMyanmarTodayDate(offsetMin);
    const cutoffDate = addDaysIso(todayMmt, -30);
    const currentYear = todayMmt.slice(0, 4);

    const existingTables = await listDbTables(env.DB);
    const existingSet = new Set(existingTables);

    const ordered = [
        ...PREFERRED_TABLE_ORDER.filter(t => existingSet.has(t)),
        ...existingTables.filter(t => !PREFERRED_TABLE_ORDER.includes(t))
    ];

    const tablesMeta = [];
    for (const tableName of ordered) {
        const cols = await getTableColumns(env.DB, tableName);
        if (cols.length === 0) continue;
        const spec = inferSpecForDynamicTable(tableName, new Set(cols));
        tablesMeta.push({
            name: tableName,
            mode: spec.mode,
            parent_table: spec.parentTable || null,
            parent_key: spec.parentKey || null,
            columns: cols
        });
    }

    return jsonResponse({
        today_mmt: todayMmt,
        cutoff_date: cutoffDate,
        current_year: currentYear,
        header_row: 5,
        data_start_row: 6,
        freeze_days: 30,
        tables: tablesMeta
    });
}

async function handleSyncTable(env, url) {
    const tableName = String(url.searchParams.get("name") || "").trim();
    if (!tableName || !isValidTableIdentifier(tableName) || INTERNAL_SKIP_TABLES.has(tableName)) {
        return errorResponse("Table name မမှန်ကန်ပါ", 400);
    }

    const existingTables = await listDbTables(env.DB);
    if (!existingTables.includes(tableName)) {
        return jsonResponse({
            table: tableName,
            exists: false,
            columns: [],
            rows: [],
            count: 0,
            has_more: false
        });
    }

    const cols = await getTableColumns(env.DB, tableName);
    const colSet = new Set(cols);
    const spec = inferSpecForDynamicTable(tableName, colSet);

    const offsetMin = Number(env.TIMEZONE_OFFSET_MINUTES || 390);
    const todayMmt = getMyanmarTodayDate(offsetMin);

    const reqCutoff = String(url.searchParams.get("cutoff_date") || "").trim();
    const cutoffDate = /^\d{4}-\d{2}-\d{2}$/.test(reqCutoff)
        ? reqCutoff
        : addDaysIso(todayMmt, -30);
    const cutoffUtc = getMyanmarDayUtcBounds(cutoffDate).startUtc;

    const initialFullYear = url.searchParams.get("initial") === "1";
    const forceFull = url.searchParams.get("full") === "1";
    const targetYear = url.searchParams.get("year") || todayMmt.slice(0, 4);
    const yearBounds = getMyanmarYearUtcBounds(targetYear);

    const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get("limit")) || 500));
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);

    let selectSql = "";
    let bindings = [];
    let activeParentIds = null;

    if (spec.mode === "full" || forceFull) {
        const orderBy = spec.orderBy || (colSet.has("id") ? "id ASC" : "1");
        selectSql = `
            SELECT ${cols.join(", ")}
            FROM ${tableName}
            ORDER BY ${orderBy}
            LIMIT ? OFFSET ?
        `;
        bindings = [limit + 1, offset];
    } else if (spec.parentTable && spec.parentKey && existingTables.includes(spec.parentTable)) {
        const parentCols = await getTableColumns(env.DB, spec.parentTable);
        const parentColSet = new Set(parentCols);
        const parentSpec = inferSpecForDynamicTable(spec.parentTable, parentColSet);

        const cond = initialFullYear
            ? buildYearWhereClause(parentSpec, parentColSet, "p", yearBounds)
            : buildWindowWhereClause(parentSpec, parentColSet, "p", cutoffDate, cutoffUtc);

        const whereClause = cond.whereSql ? `WHERE ${cond.whereSql}` : "";
        const childColsAliased = cols.map(c => `c.${c}`).join(", ");
        const orderBy = spec.orderBy || (colSet.has("id") ? "c.id ASC" : "1");

        selectSql = `
            SELECT ${childColsAliased}
            FROM ${tableName} c
            JOIN ${spec.parentTable} p ON c.${spec.parentKey} = p.id
            ${whereClause}
            ORDER BY ${orderBy}
            LIMIT ? OFFSET ?
        `;
        bindings = [...cond.bindings, limit + 1, offset];

        if (offset === 0 && !initialFullYear) {
            const pWhere = cond.whereSql ? `WHERE ${cond.whereSql}` : "";
            const pRes = await env.DB.prepare(`
                SELECT p.id FROM ${spec.parentTable} p ${pWhere} ORDER BY p.id ASC
            `).bind(...cond.bindings).all();
            activeParentIds = (pRes.results || []).map(r => Number(r.id));
        }
    } else {
        const cond = initialFullYear
            ? buildYearWhereClause(spec, colSet, "", yearBounds)
            : buildWindowWhereClause(spec, colSet, "", cutoffDate, cutoffUtc);

        const whereClause = cond.whereSql ? `WHERE ${cond.whereSql}` : "";
        const orderBy = spec.orderBy || (colSet.has("id") ? "id ASC" : "1");

        selectSql = `
            SELECT ${cols.join(", ")}
            FROM ${tableName}
            ${whereClause}
            ORDER BY ${orderBy}
            LIMIT ? OFFSET ?
        `;
        bindings = [...cond.bindings, limit + 1, offset];
    }

    const { results } = await env.DB.prepare(selectSql).bind(...bindings).all();
    const rawRows = results || [];
    const hasMore = rawRows.length > limit;
    const rows = hasMore ? rawRows.slice(0, limit) : rawRows;

    return jsonResponse({
        table: tableName,
        exists: true,
        mode: spec.mode,
        parent_table: spec.parentTable || null,
        parent_key: spec.parentKey || null,
        active_parent_ids: activeParentIds,
        initial: initialFullYear,
        year: yearBounds.year,
        today_mmt: todayMmt,
        cutoff_date: cutoffDate,
        columns: cols,
        rows,
        count: rows.length,
        limit,
        offset,
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null
    });
}

async function handleDashboardSummary(env, url) {
    const offsetMin = Number(env.TIMEZONE_OFFSET_MINUTES || 390);
    const today = getMyanmarTodayDate(offsetMin);
    const yearBounds = getMyanmarYearUtcBounds(url.searchParams.get("year") || today.slice(0, 4));
    const { startUtc: todayStartUtc, endUtc: todayEndUtc } = getMyanmarDayUtcBounds(today);

    const [
        todaySalesRes,
        todayItemsRes,
        todayBranchSalesRes,
        yearRevCogsRes,
        yearOpexRes,
        debtRes,
        stockTotalRes,
        branchesRes,
        branchCashRes,
        branchStockRes,
        todayCatSalesRes,
        topItemsRes,
        queueRes,
        lowStockRes
    ] = await env.DB.batch([
        env.DB.prepare(`
            SELECT COALESCE(SUM(cash_amount), 0) AS today_cash,
                   COALESCE(SUM(bank_amount), 0) AS today_bank,
                   COALESCE(SUM(final_amount), 0) AS today_total,
                   COUNT(id) AS today_invoices
            FROM sales
            WHERE created_at >= ? AND created_at <= ? AND status = 'completed'
        `).bind(todayStartUtc, todayEndUtc),

        env.DB.prepare(`
            SELECT COALESCE(SUM(si.quantity), 0) AS items_sold
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            WHERE s.created_at >= ? AND s.created_at <= ? AND s.status = 'completed'
        `).bind(todayStartUtc, todayEndUtc),

        env.DB.prepare(`
            SELECT branch_id,
                   COALESCE(SUM(cash_amount), 0) AS today_cash,
                   COALESCE(SUM(bank_amount), 0) AS today_bank,
                   COALESCE(SUM(final_amount), 0) AS today_total,
                   COUNT(id) AS today_invoices
            FROM sales
            WHERE created_at >= ? AND created_at <= ? AND status = 'completed'
            GROUP BY branch_id
        `).bind(todayStartUtc, todayEndUtc),

        env.DB.prepare(`
            SELECT COALESCE(SUM(s.final_amount), 0) AS total_revenue,
                   COALESCE((
                       SELECT SUM(si.quantity * si.cost_price)
                       FROM sale_items si
                       JOIN sales s2 ON si.sale_id = s2.id
                       WHERE s2.created_at >= ? AND s2.created_at <= ? AND s2.status = 'completed'
                   ), 0) AS cogs
            FROM sales s
            WHERE s.created_at >= ? AND s.created_at <= ? AND s.status = 'completed'
        `).bind(yearBounds.startUtc, yearBounds.endUtc, yearBounds.startUtc, yearBounds.endUtc),

        env.DB.prepare(`
            SELECT COALESCE(SUM(ce.amount), 0) AS total_opex
            FROM cashbook_entries ce
            LEFT JOIN cash_categories cc ON ce.category_id = cc.id
            WHERE ce.entry_date >= ? AND ce.entry_date <= ?
              AND ce.entry_type = 'EXPENSE'
              AND COALESCE(ce.status, 'completed') != 'cancelled'
              AND ce.purchase_id IS NULL
              AND ce.supplier_ledger_id IS NULL
              AND COALESCE(cc.is_remittance, 0) = 0
              AND ce.category_id NOT IN (5, 6, 10, 11)
        `).bind(yearBounds.startDate, yearBounds.endDate),

        env.DB.prepare(`
            SELECT COALESCE(SUM(current_debt), 0) AS total_debt,
                   COALESCE(SUM(current_payable), 0) AS total_payable
            FROM customers
            WHERE is_active = 1
        `),

        env.DB.prepare(`
            SELECT COALESCE(SUM(bi.quantity * p.cost_price), 0) AS total_stock_value
            FROM branch_inventory bi
            JOIN products p ON bi.product_id = p.id
            WHERE p.is_active = 1
        `),

        env.DB.prepare("SELECT id, code, name, type FROM branches WHERE is_active = 1 ORDER BY id ASC"),

        env.DB.prepare(`
            SELECT branch_id,
                   COALESCE(SUM(CASE WHEN payment_method = 'cash' AND entry_type = 'INCOME' THEN amount
                                     WHEN payment_method = 'cash' AND entry_type = 'EXPENSE' THEN -amount ELSE 0 END), 0) AS cash_net,
                   COALESCE(SUM(CASE WHEN payment_method = 'bank' AND entry_type = 'INCOME' THEN amount
                                     WHEN payment_method = 'bank' AND entry_type = 'EXPENSE' THEN -amount ELSE 0 END), 0) AS bank_net
            FROM cashbook_entries
            WHERE entry_date <= ? AND COALESCE(status, 'completed') != 'cancelled'
            GROUP BY branch_id
        `).bind(today),

        env.DB.prepare(`
            SELECT bi.branch_id,
                   COALESCE(SUM(bi.quantity * p.cost_price), 0) AS stock_value,
                   COALESCE(SUM(CASE WHEN ${YARN_MATCH_SQL} THEN bi.quantity * p.cost_price ELSE 0 END), 0) AS yarn_stock_value,
                   COALESCE(SUM(CASE WHEN NOT ${YARN_MATCH_SQL} THEN bi.quantity * p.cost_price ELSE 0 END), 0) AS garment_stock_value
            FROM branch_inventory bi
            JOIN products p ON bi.product_id = p.id
            WHERE p.is_active = 1
            GROUP BY bi.branch_id
        `),

        env.DB.prepare(`
            SELECT p.category,
                   COALESCE(SUM(si.quantity), 0) AS quantity,
                   COALESCE(SUM(si.subtotal), 0) AS total_amount
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            JOIN products p ON si.product_id = p.id
            WHERE s.created_at >= ? AND s.created_at <= ? AND s.status = 'completed'
            GROUP BY p.category
            ORDER BY total_amount DESC
            LIMIT 15
        `).bind(todayStartUtc, todayEndUtc),

        env.DB.prepare(`
            SELECT p.sku, p.item_name, p.category,
                   COALESCE(SUM(si.quantity), 0) AS quantity,
                   COALESCE(SUM(si.subtotal), 0) AS total_sales
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            JOIN products p ON si.product_id = p.id
            WHERE s.created_at >= ? AND s.created_at <= ? AND s.status = 'completed'
            GROUP BY p.id
            ORDER BY quantity DESC
            LIMIT 10
        `).bind(yearBounds.startUtc, yearBounds.endUtc),

        env.DB.prepare(`
            SELECT
                (SELECT COUNT(id) FROM stock_adjustments WHERE status = 'submitted') AS pending_adjustments,
                (SELECT COUNT(id) FROM stock_transfers WHERE status = 'pending') AS pending_transfers,
                (SELECT COUNT(id) FROM stock_transfers WHERE status = 'dispatched') AS dispatched_transfers
        `),

        env.DB.prepare(`
            SELECT b.name AS branch_name, p.sku, p.item_name,
                   COALESCE(p.shop_category, 'stock') AS shop_category,
                   COALESCE(bi.quantity, 0) AS current_stock,
                   COALESCE(p.alert_quantity, 5) AS alert_quantity
            FROM products p
            CROSS JOIN branches b
            LEFT JOIN branch_inventory bi ON bi.product_id = p.id AND bi.branch_id = b.id
            WHERE p.is_active = 1 AND b.is_active = 1
              AND COALESCE(bi.quantity, 0) <= COALESCE(p.alert_quantity, 5)
            ORDER BY COALESCE(bi.quantity, 0) ASC, b.id ASC, p.id ASC
            LIMIT 25
        `)
    ]);

    const todaySales = (todaySalesRes.results || [])[0] || {};
    const todayItems = (todayItemsRes.results || [])[0] || {};
    const revCogs = (yearRevCogsRes.results || [])[0] || {};
    const opex = (yearOpexRes.results || [])[0] || {};
    const debt = (debtRes.results || [])[0] || {};
    const stockTotal = (stockTotalRes.results || [])[0] || {};
    const queue = (queueRes.results || [])[0] || {};

    const todayBranchMap = new Map((todayBranchSalesRes.results || []).map(r => [Number(r.branch_id), r]));
    const cashBranchMap = new Map((branchCashRes.results || []).map(r => [Number(r.branch_id), r]));
    const stockBranchMap = new Map((branchStockRes.results || []).map(r => [Number(r.branch_id), r]));

    let whTotal = 0;
    let whGarment = 0;
    let whYarn = 0;
    let shopsTotal = 0;
    let shopsGarment = 0;
    let shopsYarn = 0;

    const branchMetrics = (branchesRes.results || []).map(b => {
        const bId = Number(b.id);
        const tSales = todayBranchMap.get(bId) || {};
        const cRow = cashBranchMap.get(bId) || {};
        const sRow = stockBranchMap.get(bId) || {};

        const stockVal = roundKyat(sRow.stock_value || 0);
        const garmentVal = roundKyat(sRow.garment_stock_value || 0);
        const yarnVal = roundKyat(sRow.yarn_stock_value || 0);
        const isWh = String(b.type || "").toLowerCase() === "warehouse" || String(b.code || "").toUpperCase() === "WH";

        if (isWh) {
            whTotal += stockVal;
            whGarment += garmentVal;
            whYarn += yarnVal;
        } else {
            shopsTotal += stockVal;
            shopsGarment += garmentVal;
            shopsYarn += yarnVal;
        }

        return {
            id: bId,
            code: b.code,
            name: b.name,
            type: b.type || "branch",
            today_cash_sale: roundKyat(tSales.today_cash || 0),
            today_bank_sale: roundKyat(tSales.today_bank || 0),
            today_total_sale: roundKyat(tSales.today_total || 0),
            today_invoices: Number(tSales.today_invoices || 0),
            cash_net: roundKyat(cRow.cash_net || 0),
            bank_net: roundKyat(cRow.bank_net || 0),
            garment_stock_value: garmentVal,
            yarn_stock_value: yarnVal,
            stock_value: stockVal
        };
    });

    const totalRevenue = roundKyat(revCogs.total_revenue || 0);
    const cogs = roundKyat(revCogs.cogs || 0);
    const totalExpenses = roundKyat(opex.total_opex || 0);
    const grossProfit = totalRevenue - cogs;
    const netProfit = grossProfit - totalExpenses;

    return jsonResponse({
        generated_at_mmt: new Date(Date.now() + offsetMin * 60 * 1000).toISOString().replace("T", " ").slice(0, 19),
        today_date: today,
        target_year: yearBounds.year,
        overview: {
            today_cash_sale: roundKyat(todaySales.today_cash || 0),
            today_bank_sale: roundKyat(todaySales.today_bank || 0),
            today_total_sale: roundKyat(todaySales.today_total || 0),
            today_invoices: Number(todaySales.today_invoices || 0),
            today_items_sold: roundQty(todayItems.items_sold || 0),
            year_revenue: totalRevenue,
            year_cogs: cogs,
            year_gross_profit: grossProfit,
            year_operating_expenses: totalExpenses,
            year_net_profit: netProfit,
            total_stock_value: roundKyat(stockTotal.total_stock_value || 0),
            warehouse_stock_total: whTotal,
            warehouse_garment_value: whGarment,
            warehouse_yarn_value: whYarn,
            shops_stock_total: shopsTotal,
            shops_garment_value: shopsGarment,
            shops_yarn_value: shopsYarn,
            total_customer_debt: roundKyat(debt.total_debt || 0),
            total_supplier_payable: roundKyat(debt.total_payable || 0),
            pending_adjustments: Number(queue.pending_adjustments || 0),
            pending_transfers: Number(queue.pending_transfers || 0),
            dispatched_transfers: Number(queue.dispatched_transfers || 0)
        },
        branch_metrics: branchMetrics,
        today_category_sales: todayCatSalesRes.results || [],
        top_selling_items: topItemsRes.results || [],
        low_stock_alerts: lowStockRes.results || []
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method.toUpperCase();

        if (method !== "GET") {
            return errorResponse("Read-Only Worker: Only GET method is allowed.", 405);
        }

        if (path === "/" || path === "/health" || path === "/api/health") {
            return jsonResponse({
                status: "online",
                service: "shop-sheet-sync",
                version: env.SYNC_VERSION || "1.0.0",
                today_mmt: getMyanmarTodayDate(Number(env.TIMEZONE_OFFSET_MINUTES || 390))
            });
        }

        const auth = verifySyncAuth(request, env);
        if (!auth.ok) {
            return errorResponse(auth.error, auth.status);
        }

        try {
            if (path === "/sync/manifest") {
                return await handleManifest(env);
            }
            if (path === "/sync/table") {
                return await handleSyncTable(env, url);
            }
            if (path === "/sync/dashboard") {
                return await handleDashboardSummary(env, url);
            }
            return errorResponse(`Route not found: ${path}`, 404);
        } catch (err) {
            console.error("[gsheet-sync Error]:", err.message, err.stack);
            return errorResponse(`Sync Worker Error: ${err.message}`, 500);
        }
    }
};
