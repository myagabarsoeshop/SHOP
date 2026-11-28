// =============================================================================
// FILE: cashbook-frontend/js/modules/inventory.js
// GARMENT & WAREHOUSE STOCK BALANCES, CONTROLS (TRANSFER & WASTE),
// STOCK ADJUSTMENT WORKFLOW & MAIN WAREHOUSE DIRECT STOCK-IN / BULK IMPORT
// Version: 4.3.3 (Main Warehouse Stock+Yarn Unified View, Add New & Import CSV)
// =============================================================================

import { api } from "../core/api.js";
import { state } from "../core/state.js";
import { ui } from "../core/ui.js";
import { setKPI, getLocalTodayDate } from "../app.js";
import { PaginationController } from "../core/pagination.js";

let products = [];
let currentFilteredProducts = [];
let branchesList = [];
let activeTab = "balances"; // 'balances' | 'adjustments'
let adjustmentsList = [];
let parsedWhImportRows = [];
let outsideClickBound = false;

const pagination = new PaginationController({
    pageSize: 15,
    onPageChange: () => renderTable()
});

function parseAnyNumber(val, isInteger = true) {
    if (!val && val !== 0) return 0;
    const myanmarDigits = ["၀", "၁", "၂", "၃", "၄", "၅", "၆", "၇", "၈", "၉"];
    let cleanStr = String(val).replace(/,/g, "").trim();
    myanmarDigits.forEach((d, idx) => {
        cleanStr = cleanStr.replaceAll(d, String(idx));
    });
    const num = parseFloat(cleanStr);
    if (isNaN(num)) return 0;
    return isInteger ? Math.round(num) : Math.round(num * 1000) / 1000;
}

function cleanOptionalCode(val) {
    const s = String(val ?? "").trim();
    return (!s || s === "-") ? null : s;
}

function parseCsvLine(line) {
    const result = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === "," && !inQuotes) {
            result.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

function setWhSelectUnitValue(unitVal) {
    const sel = document.getElementById("wh-size");
    if (!sel) return;
    const clean = String(unitVal || "ထည်").trim() || "ထည်";
    if (sel.tagName === "SELECT" && !Array.from(sel.options).some(o => o.value === clean)) {
        sel.add(new Option(clean, clean));
    }
    sel.value = clean;
}

function canUseWarehouseStockIn() {
    return state.isWarehouse() && (state.isAdmin() || state.isBranchManager());
}

export async function initInventory() {
    activeTab = "balances";
    setupWarehouseControls();
    bindEvents();
    await loadBranches();
    await loadInventory();
}

function setupWarehouseControls() {
    const isWh = state.isWarehouse();
    const canWriteWh = canUseWarehouseStockIn();

    const shopCatWrap = document.getElementById("inv-shop-cat-wrap");
    const importBtn = document.getElementById("btn-import-wh-csv");
    const addBtn = document.getElementById("btn-add-wh-stock");
    const divider = document.getElementById("wh-action-divider");
    const hintEl = document.getElementById("inv-tab-status-hint");
    const searchInput = document.getElementById("inv-search");

    if (isWh) {
        shopCatWrap?.classList.remove("hidden");
        if (hintEl) hintEl.innerHTML = `<span class="text-sky-600 dark:text-sky-400 font-bold">Main Warehouse — အထည် (Stock) နှင့် ချည် (Yarn) လက်ကျန်စာရင်းများ</span>`;
        if (searchInput) searchInput.placeholder = "ကုတ် / Barcode / အထည် / ချည်အမည် / အဆင် ရှာဖွေရန်...";
    } else {
        shopCatWrap?.classList.add("hidden");
        if (hintEl) hintEl.innerHTML = `<span>အထည်လက်ကျန် စာရင်းများ</span>`;
        if (searchInput) searchInput.placeholder = "ကုတ် / Barcode / အထည်အမည် / အဆင် ရှာဖွေရန်...";
    }

    if (canWriteWh) {
        importBtn?.classList.remove("hidden");
        addBtn?.classList.remove("hidden");
        divider?.classList.remove("hidden");
    } else {
        importBtn?.classList.add("hidden");
        addBtn?.classList.add("hidden");
        divider?.classList.add("hidden");
    }
}

function bindEvents() {
    document.getElementById("inv-tab-balances")?.addEventListener("click", () => switchInventoryTab("balances"));
    document.getElementById("inv-tab-adjustments")?.addEventListener("click", () => switchInventoryTab("adjustments"));

    document.getElementById("btn-export-csv")?.addEventListener("click", exportToCSV);

    const refreshBtn = document.getElementById("btn-refresh-inventory");
    if (refreshBtn) {
        refreshBtn.addEventListener("click", async () => {
            const icon = refreshBtn.querySelector("i");
            icon?.classList.add("fa-spin");
            await loadInventory();
            setTimeout(() => icon?.classList.remove("fa-spin"), 400);
            ui.toast.info(state.isWarehouse()
                ? "Main Warehouse စတော့စာရင်းများ အသစ်ဆွဲယူပြီးပါပြီ"
                : "အထည်လက်ကျန် စာရင်းများ အသစ်ဆွဲယူပြီးပါပြီ");
        });
    }

    document.getElementById("btn-close-waste-modal")?.addEventListener("click", () => {
        document.getElementById("waste-modal")?.classList.add("hidden");
    });
    document.getElementById("waste-form")?.addEventListener("submit", submitWaste);

    document.getElementById("btn-close-transfer-modal")?.addEventListener("click", () => {
        document.getElementById("transfer-modal")?.classList.add("hidden");
    });
    document.getElementById("transfer-form")?.addEventListener("submit", submitStockTransfer);

    document.getElementById("inv-shop-cat-filter")?.addEventListener("change", () => {
        populateCategoryFilter();
        filterAndRender();
    });
    document.getElementById("inv-category-filter")?.addEventListener("change", filterAndRender);
    document.getElementById("inv-search")?.addEventListener("input", filterAndRender);

    // Main Warehouse: Add New Modal Events
    document.getElementById("btn-add-wh-stock")?.addEventListener("click", openWhStockInModal);
    document.getElementById("btn-close-wh-modal")?.addEventListener("click", closeWhStockInModal);
    document.getElementById("btn-cancel-wh-modal")?.addEventListener("click", closeWhStockInModal);
    document.getElementById("wh-stock-in-form")?.addEventListener("submit", submitWhStockIn);

    const whAutoInput = document.getElementById("wh-prod-autocomplete");
    const whClearAutoBtn = document.getElementById("btn-clear-wh-autocomplete");
    whAutoInput?.addEventListener("input", () => {
        if (!whAutoInput.value.trim() && document.getElementById("wh-product-id")?.value) {
            clearWhAutocompleteSelection();
        }
        renderWhAutocompleteSuggestions();
    });
    whAutoInput?.addEventListener("focus", renderWhAutocompleteSuggestions);
    whAutoInput?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            const kw = whAutoInput.value.trim().toLowerCase();
            if (!kw) return;
            const exact = products.find(p =>
                (p.barcode && String(p.barcode).toLowerCase() === kw) ||
                (p.sku && String(p.sku).toLowerCase() === kw)
            );
            if (exact) {
                e.preventDefault();
                selectWhAutocompleteProduct(exact);
            }
        }
    });
    whClearAutoBtn?.addEventListener("click", clearWhAutocompleteSelection);

    document.getElementById("wh-shop-category")?.addEventListener("change", (e) => {
        const val = e.target.value;
        const sizeEl = document.getElementById("wh-size");
        if (sizeEl && (!sizeEl.value || sizeEl.value === "ထည်" || sizeEl.value === "ပေါင်")) {
            setWhSelectUnitValue(val === "yarn" ? "ပေါင်" : "ထည်");
        }
    });

    // Main Warehouse: Import CSV Modal Events
    document.getElementById("btn-import-wh-csv")?.addEventListener("click", openWhImportModal);
    document.getElementById("btn-close-wh-import-modal")?.addEventListener("click", closeWhImportModal);
    document.getElementById("btn-cancel-wh-import-modal")?.addEventListener("click", closeWhImportModal);
    document.getElementById("btn-download-wh-template")?.addEventListener("click", downloadWhCsvTemplate);
    document.getElementById("btn-start-wh-import-csv")?.addEventListener("click", submitWhBulkImport);

    const whDropZone = document.getElementById("wh-drop-zone");
    const whFileInput = document.getElementById("wh-file-input");

    whDropZone?.addEventListener("click", () => whFileInput?.click());
    whDropZone?.addEventListener("dragover", (e) => {
        e.preventDefault();
        whDropZone.classList.add("border-emerald-500", "bg-emerald-50/20");
    });
    whDropZone?.addEventListener("dragleave", () => {
        whDropZone.classList.remove("border-emerald-500", "bg-emerald-50/20");
    });
    whDropZone?.addEventListener("drop", (e) => {
        e.preventDefault();
        whDropZone.classList.remove("border-emerald-500", "bg-emerald-50/20");
        const file = e.dataTransfer.files[0];
        if (file) processWhCsvFile(file);
    });
    whFileInput?.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (file) processWhCsvFile(file);
    });

    if (!outsideClickBound) {
        document.addEventListener("click", (e) => {
            if (!e.target.closest("#wh-prod-autocomplete-wrap")) {
                document.getElementById("wh-autocomplete-list")?.classList.add("hidden");
            }
        });
        outsideClickBound = true;
    }
}

function switchInventoryTab(tabName) {
    activeTab = tabName;
    const btnBalances = document.getElementById("inv-tab-balances");
    const btnAdjustments = document.getElementById("inv-tab-adjustments");
    const hintEl = document.getElementById("inv-tab-status-hint");
    const toolbarEl = document.getElementById("inv-balances-toolbar");
    const tableWrapper = document.getElementById("inv-balances-table-wrap");
    const paginationEl = document.getElementById("inventory-pagination");
    const workflowPanel = document.getElementById("inv-workflow-panel");

    if (tabName === "balances") {
        if (btnBalances) btnBalances.className = "px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer bg-emerald-600 text-white shadow-xs flex items-center gap-1.5";
        if (btnAdjustments) btnAdjustments.className = "px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white flex items-center gap-1.5";
        if (hintEl) {
            hintEl.innerHTML = state.isWarehouse()
                ? `<span class="text-sky-600 dark:text-sky-400 font-bold">Main Warehouse — အထည် (Stock) နှင့် ချည် (Yarn) လက်ကျန်စာရင်းများ</span>`
                : `<span>အထည်လက်ကျန် စာရင်းများ</span>`;
        }

        toolbarEl?.classList.remove("hidden");
        tableWrapper?.classList.remove("hidden");
        paginationEl?.classList.remove("hidden");
        workflowPanel?.classList.add("hidden");
        loadInventory();
    } else {
        if (btnAdjustments) btnAdjustments.className = "px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer bg-emerald-600 text-white shadow-xs flex items-center gap-1.5";
        if (btnBalances) btnBalances.className = "px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white flex items-center gap-1.5";
        if (hintEl) hintEl.innerHTML = `<span class="text-amber-600 dark:text-amber-400 font-bold">စတော့ရေတွက်ခြင်းနှင့် ကွဲလွဲမှု ပြင်ဆင်ချက်တင်ပြခြင်း</span>`;

        toolbarEl?.classList.add("hidden");
        tableWrapper?.classList.add("hidden");
        paginationEl?.classList.add("hidden");
        workflowPanel?.classList.remove("hidden");
        renderAdjustmentsWorkspace();
    }
}

async function loadBranches() {
    if (Array.isArray(state.branches) && state.branches.length > 0) {
        branchesList = state.branches;
        return;
    }
    try {
        const res = await api.get("/branches");
        branchesList = res.data || [];
    } catch (err) {
        console.error("Branches ရယူ၍မရပါ:", err);
    }
}

async function loadInventory() {
    const tbody = document.getElementById("inv-table-body");
    const isWh = state.isWarehouse();

    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="13" class="p-16 text-center text-slate-400"><i class="fa-solid fa-spinner fa-spin text-emerald-500 text-2xl mb-3"></i><div class="font-bold text-xs">${isWh ? "Main Warehouse စတော့စာရင်းများ" : "အထည်လက်ကျန် စာရင်းများ"} ဆွဲယူနေပါသည်...</div></td></tr>`;
    }

    try {
        const branchId = state.getBranchId();
        const params = isWh ? { branch_id: branchId } : { branch_id: branchId, shop_category: "stock" };
        const res = await api.get("/products", params);

        products = (res.data || []).map(p => {
            const stockVal = Number(p.current_stock ?? p.quantity ?? p.stock ?? 0);
            return {
                ...p,
                shop_category: p.shop_category || (String(p.category || "").includes("ချည်") ? "yarn" : "stock"),
                current_stock: stockVal,
                quantity: stockVal
            };
        });

        populateCategoryFilter();
        populateWhCategorySuggestions();
        updateInventoryKPIs();
        filterAndRender();
    } catch (err) {
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="13" class="p-12 text-center text-rose-500 font-bold text-xs">စာရင်း ရယူ၍မရပါ (${ui.escapeHtml(err.message)})</td></tr>`;
        }
    }
}

function populateCategoryFilter() {
    const select = document.getElementById("inv-category-filter");
    if (!select) return;
    const current = select.value;
    const shopCat = state.isWarehouse()
        ? (document.getElementById("inv-shop-cat-filter")?.value || "")
        : "";

    const scoped = shopCat
        ? products.filter(p => String(p.shop_category || "").toLowerCase() === shopCat.toLowerCase())
        : products;

    const cats = [...new Set(scoped.map(p => p.category).filter(Boolean))];
    select.innerHTML = `<option value="">အမျိုးအစား အားလုံး (${scoped.length})</option>`;
    cats.forEach(c => {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        select.appendChild(opt);
    });
    if (cats.includes(current)) select.value = current;
}

function populateWhCategorySuggestions() {
    const datalist = document.getElementById("wh-category-suggestions");
    if (!datalist) return;
    const defaults = ["ပုဆိုး", "လုံချည်", "အင်္ကျီ", "ပိတ်စ", "ပိုးထည်", "ချည်"];
    const dynamic = products.map(p => (p.category || "").trim()).filter(Boolean);
    const allCats = [...new Set([...defaults, ...dynamic])];
    datalist.innerHTML = allCats.map(c => `<option value="${ui.escapeHtml(c)}">`).join("");
}

function updateInventoryKPIs() {
    const canViewCost = state.canViewCost();
    const isWh = state.isWarehouse();
    const totalTypes = products.length;
    const totalPieces = Math.round(products.reduce((sum, p) => sum + Number(p.current_stock || 0), 0) * 1000) / 1000;
    const totalCostValue = canViewCost
        ? products.reduce((sum, p) => sum + Math.round(Number(p.current_stock || 0) * Number(p.cost_price || 0)), 0)
        : 0;
    const lowStockCount = products.filter(p => {
        const threshold = Number(p.alert_quantity ?? (p.shop_category === "yarn" ? 10 : 5));
        return Number(p.current_stock || 0) <= threshold;
    }).length;

    setKPI(1, isWh ? "Warehouse Items" : "Garment Types", totalTypes, isWh ? "fa-warehouse" : "fa-tags", "blue");
    setKPI(2, "Stock Balances", totalPieces, isWh ? "fa-boxes-stacked" : "fa-shirt", "emerald");
    setKPI(3, "Stock Value", canViewCost ? totalCostValue : "-", "fa-vault", "amber");
    setKPI(4, "Low Stock", lowStockCount, "fa-triangle-exclamation", "rose");
}

function filterAndRender() {
    const shopCat = state.isWarehouse()
        ? (document.getElementById("inv-shop-cat-filter")?.value || "")
        : "";
    const cat = document.getElementById("inv-category-filter")?.value || "";
    const kw = (document.getElementById("inv-search")?.value || "").trim().toLowerCase();

    currentFilteredProducts = products.filter(p => {
        if (shopCat && String(p.shop_category || "").toLowerCase() !== shopCat.toLowerCase()) return false;
        if (cat && p.category !== cat) return false;
        if (!kw) return true;
        const hay = `${p.sku || ""} ${p.barcode || ""} ${p.category || ""} ${p.item_name || ""} ${p.pattern || ""} ${p.color || ""} ${p.size || ""}`.toLowerCase();
        return hay.includes(kw);
    });

    pagination.reset();
    renderTable();
}

function renderTable() {
    const tbody = document.getElementById("inv-table-body");
    if (!tbody) return;
    tbody.innerHTML = "";

    const isWh = state.isWarehouse();

    if (currentFilteredProducts.length === 0) {
        const emptyMsg = isWh
            ? `Main Warehouse စတော့စာရင်း မရှိသေးပါ ("+ Add New" သို့မဟုတ် "Import CSV" ဖြင့် ထည့်သွင်းပါ)`
            : `အထည်လက်ကျန် စာရင်း မရှိသေးပါ (Opening Stock သို့မဟုတ် အဝယ်စာရင်းမှတစ်ဆင့် စတင်ထည့်သွင်းပါ)`;

        tbody.innerHTML = `
            <tr>
                <td colspan="13" class="p-16 text-center text-slate-400 text-xs font-bold">
                    <i class="fa-solid ${isWh ? "fa-warehouse" : "fa-shirt"} text-3xl mb-3 opacity-30"></i>
                    <div>${emptyMsg}</div>
                </td>
            </tr>
        `;
        pagination.renderControls("inventory-pagination");
        return;
    }

    const canViewCost = state.canViewCost();
    const isAllView = state.isAllBranches();
    const canTransfer = !isAllView && state.can("transfer.create");
    const canWaste = !isAllView && state.can("waste.create");

    const pageItems = pagination.getPageItems(currentFilteredProducts);
    const startIdx = (pagination.currentPage - 1) * pagination.pageSize;

    pageItems.forEach((item, idx) => {
        const stock = Number(item.current_stock || 0);
        const isYarn = String(item.shop_category || "").toLowerCase() === "yarn";
        const alertThreshold = Number(item.alert_quantity ?? (isYarn ? 10 : 5));
        const isLow = stock <= alertThreshold;
        const unit = item.size || (isYarn ? "ပေါင်" : "ထည်");
        const costDisplay = canViewCost && item.cost_price !== undefined
            ? Number(item.cost_price || 0).toLocaleString()
            : "-";

        const safeId = ui.escapeHtml(item.id);
        const btnList = [];

        if (item.barcode || item.sku) {
            btnList.push(`
                <button type="button" data-id="${safeId}" title="Code-128 Barcode စတစ်ကာ Print ထုတ်မည်" 
                    class="btn-barcode-prod w-7 h-7 flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-slate-700 text-slate-700 hover:text-white dark:text-slate-300 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-xs active:scale-95">
                    <i class="fa-solid fa-barcode text-xs"></i>
                </button>
            `);
        }

        if (canTransfer) {
            btnList.push(`
                <button type="button" data-id="${safeId}" title="ဆိုင်ခွဲ/ဂိုဒေါင်သို့ ပစ္စည်းလွှဲပြောင်းမည် (Pending)" 
                    class="btn-transfer-prod w-7 h-7 flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-purple-600 text-purple-600 hover:text-white dark:text-purple-400 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-xs active:scale-95">
                    <i class="fa-solid fa-parachute-box text-xs"></i>
                </button>
            `);
        }

        if (canWaste) {
            btnList.push(`
                <button type="button" data-id="${safeId}" title="ပျက်စီး/အလေအလွင့် စာရင်းသွင်းမည်" 
                    class="btn-waste-prod w-7 h-7 flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-amber-500 text-amber-600 hover:text-white dark:text-amber-400 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-xs active:scale-95">
                    <i class="fa-solid fa-box-open text-xs"></i>
                </button>
            `);
        }

        const actionButtons = btnList.length > 0
            ? `<div class="flex items-center justify-center gap-1">${btnList.join("")}</div>`
            : `<span class="text-[10px] text-slate-400 font-bold">View Only</span>`;

        const statusBadge = isLow
            ? `<span class="px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400 font-mono text-[11px] font-bold">စတော့နည်း</span>`
            : `<span class="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-mono text-[11px] font-bold">ပုံမှန်</span>`;

        const catBadgeHtml = isWh
            ? (isYarn
                ? `<span class="inline-flex items-center gap-1"><span class="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[10px] font-extrabold">Yarn</span><span>${ui.escapeHtml(item.category || "-")}</span></span>`
                : `<span class="inline-flex items-center gap-1"><span class="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[10px] font-extrabold">Stock</span><span>${ui.escapeHtml(item.category || "-")}</span></span>`)
            : ui.escapeHtml(item.category || "-");

        const tr = document.createElement("tr");
        tr.className = "hover:bg-slate-50 dark:hover:bg-slate-900/60 transition h-11 whitespace-nowrap";
        tr.innerHTML = `
            <td class="py-2 px-3 text-center font-mono text-xs text-slate-400 w-12">${startIdx + idx + 1}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-semibold text-slate-600 dark:text-slate-400 w-28 truncate" title="${ui.escapeHtml(item.barcode || item.sku || "-")}">${ui.escapeHtml(item.barcode || item.sku || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-bold ${isYarn && isWh ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"} w-32 truncate" title="${ui.escapeHtml(item.category || "-")}">${catBadgeHtml}</td>
            <td class="py-2 px-4 text-left text-xs font-extrabold text-slate-900 dark:text-slate-100 min-w-[180px] truncate" title="${ui.escapeHtml(item.item_name || "-")}">${ui.escapeHtml(item.item_name || "-")}</td>
            <td class="py-2 px-3 text-left text-xs font-semibold text-slate-600 dark:text-slate-400 w-28 truncate" title="${ui.escapeHtml(item.pattern || "-")}">${ui.escapeHtml(item.pattern || "-")}</td>
            <td class="py-2 px-3 text-left text-xs font-semibold text-slate-600 dark:text-slate-400 w-24 truncate" title="${ui.escapeHtml(item.color || "-")}">${ui.escapeHtml(item.color || "-")}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-bold text-slate-600 dark:text-slate-400 w-20">${ui.escapeHtml(unit)}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-slate-700 dark:text-slate-300 w-28">${costDisplay}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-blue-600 dark:text-blue-400 w-28">${Number(item.wholesale_price || 0).toLocaleString()}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400 w-28">${Number(item.retail_price || 0).toLocaleString()}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-black ${isLow ? 'text-rose-600 dark:text-rose-400' : 'text-slate-900 dark:text-white'} w-32">
                ${stock.toLocaleString()}
            </td>
            <td class="py-2 px-3 text-center w-24">${statusBadge}</td>
            <td class="py-2 px-3 text-center sticky right-0 z-10 w-32">${actionButtons}</td>
        `;
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".btn-barcode-prod").forEach(btn => {
        btn.onclick = () => {
            const prod = products.find(p => p.id === Number(btn.dataset.id));
            if (prod) ui.printBarcodeLabel(prod);
        };
    });

    tbody.querySelectorAll(".btn-transfer-prod").forEach(btn => {
        btn.onclick = () => {
            const prod = products.find(p => p.id === Number(btn.dataset.id));
            if (prod) openTransferModal(prod);
        };
    });

    tbody.querySelectorAll(".btn-waste-prod").forEach(btn => {
        btn.onclick = () => {
            const prod = products.find(p => p.id === Number(btn.dataset.id));
            if (prod) openWasteModal(prod);
        };
    });

    pagination.renderControls("inventory-pagination");
}

function safeSetValue(id, value) {
    const el = document.getElementById(id);
    if (el) el.value = value;
}

// =============================================================================
// MAIN WAREHOUSE MODAL 1: ADD NEW STOCK-IN (STOCK + YARN, NO CASHBOOK)
// =============================================================================
function setWhExistingFieldsLocked(isLocked) {
    const canEditMasterPrices = state.canManageCatalog();

    ["wh-sku", "wh-barcode"].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.readOnly = isLocked;
        el.classList.toggle("opacity-60", isLocked);
        el.classList.toggle("cursor-not-allowed", isLocked);
    });

    const shopCatEl = document.getElementById("wh-shop-category");
    if (shopCatEl) {
        shopCatEl.disabled = isLocked;
        shopCatEl.classList.toggle("opacity-60", isLocked);
    }

    ["wh-category", "wh-item-name", "wh-pattern", "wh-color"].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.readOnly = isLocked;
        el.classList.toggle("opacity-75", isLocked);
    });

    const sizeEl = document.getElementById("wh-size");
    if (sizeEl) {
        sizeEl.disabled = isLocked;
        sizeEl.classList.toggle("opacity-75", isLocked);
    }

    const lockPrices = isLocked && !canEditMasterPrices;
    ["wh-cost-price", "wh-wholesale-price", "wh-retail-price"].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.readOnly = lockPrices;
        el.classList.toggle("opacity-60", lockPrices);
        el.classList.toggle("cursor-not-allowed", lockPrices);
    });
}

function openWhStockInModal() {
    if (!canUseWarehouseStockIn()) {
        return ui.toast.error("Main Warehouse ထဲသို့ စတော့သွင်းခွင့် မရှိပါ။");
    }

    const modal = document.getElementById("wh-stock-in-modal");
    const form = document.getElementById("wh-stock-in-form");

    form?.reset();
    clearWhAutocompleteSelection();

    const activeFilterShopCat = document.getElementById("inv-shop-cat-filter")?.value || "stock";
    const initialShopCat = activeFilterShopCat === "yarn" ? "yarn" : "stock";

    safeSetValue("wh-product-id", "");
    safeSetValue("wh-shop-category", initialShopCat);
    safeSetValue("wh-date", getLocalTodayDate());
    setWhSelectUnitValue(initialShopCat === "yarn" ? "ပေါင်" : "ထည်");
    safeSetValue("wh-cost-price", 0);
    safeSetValue("wh-wholesale-price", 0);
    safeSetValue("wh-retail-price", 0);
    safeSetValue("wh-qty", "");
    safeSetValue("wh-sku", "");
    safeSetValue("wh-barcode", "");
    safeSetValue("wh-notes", "");

    setWhExistingFieldsLocked(false);

    modal?.classList.remove("hidden");
    document.getElementById("wh-prod-autocomplete")?.focus();
}

function closeWhStockInModal() {
    document.getElementById("wh-stock-in-modal")?.classList.add("hidden");
    clearWhAutocompleteSelection();
}

function renderWhAutocompleteSuggestions() {
    const input = document.getElementById("wh-prod-autocomplete");
    const list = document.getElementById("wh-autocomplete-list");
    const clearBtn = document.getElementById("btn-clear-wh-autocomplete");
    if (!input || !list) return;

    const kw = input.value.trim().toLowerCase();
    if (kw) clearBtn?.classList.remove("hidden");
    else clearBtn?.classList.add("hidden");

    if (!kw) {
        list.classList.add("hidden");
        return;
    }

    const matches = products.filter(p => {
        const hay = `${p.sku || ""} ${p.barcode || ""} ${p.item_name || ""} ${p.category || ""} ${p.color || ""} ${p.pattern || ""}`.toLowerCase();
        return hay.includes(kw);
    }).slice(0, 15);

    list.innerHTML = "";

    if (matches.length === 0) {
        list.innerHTML = `<div class="p-3 text-center text-xs text-slate-400 font-bold">ရှိပြီးသား ပစ္စည်း မတွေ့ပါ (အောက်တွင် ပစ္စည်းအသစ်အဖြစ် ရိုက်ထည့်နိုင်ပါသည်)</div>`;
    } else {
        matches.forEach(p => {
            const isYarn = String(p.shop_category || "").toLowerCase() === "yarn";
            const unit = p.size || (isYarn ? "ပေါင်" : "ထည်");
            const row = document.createElement("div");
            row.className = "p-2.5 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer flex items-center justify-between text-xs transition";
            row.innerHTML = `
                <div>
                    <div class="font-extrabold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-extrabold ${isYarn ? "bg-amber-500/10 text-amber-600 dark:text-amber-400" : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"}">${isYarn ? "Yarn" : "Stock"}</span>
                        <span>${ui.escapeHtml(p.item_name)}</span>
                    </div>
                    <div class="text-[11px] text-slate-400 font-mono mt-0.5">
                        ${ui.escapeHtml(p.sku || "-")} • <span class="text-teal-500 font-bold">${ui.escapeHtml(p.category)}</span> ${p.color ? `• ${ui.escapeHtml(p.color)}` : ""} (${ui.escapeHtml(unit)})
                    </div>
                </div>
                <div class="text-right font-mono text-[11px]">
                    <div class="text-emerald-500 font-bold">${Number(p.retail_price || 0).toLocaleString()} Ks</div>
                    <div class="text-slate-400">လက်ကျန်: ${Number(p.current_stock || 0).toLocaleString()} ${ui.escapeHtml(unit)}</div>
                </div>
            `;
            row.onclick = () => selectWhAutocompleteProduct(p);
            list.appendChild(row);
        });
    }

    list.classList.remove("hidden");
}

function selectWhAutocompleteProduct(p) {
    const shopCat = p.shop_category || (String(p.category || "").includes("ချည်") ? "yarn" : "stock");

    safeSetValue("wh-product-id", p.id);
    safeSetValue("wh-prod-autocomplete", `${p.item_name} (${p.sku || "-"})`);
    document.getElementById("wh-autocomplete-list")?.classList.add("hidden");
    document.getElementById("btn-clear-wh-autocomplete")?.classList.remove("hidden");

    safeSetValue("wh-shop-category", shopCat);
    safeSetValue("wh-category", p.category || "");
    safeSetValue("wh-item-name", p.item_name || "");
    safeSetValue("wh-pattern", p.pattern || "");
    safeSetValue("wh-color", p.color || "");
    setWhSelectUnitValue(p.size || (shopCat === "yarn" ? "ပေါင်" : "ထည်"));
    safeSetValue("wh-cost-price", p.cost_price || 0);
    safeSetValue("wh-wholesale-price", p.wholesale_price || 0);
    safeSetValue("wh-retail-price", p.retail_price || 0);
    safeSetValue("wh-sku", p.sku || "");
    safeSetValue("wh-barcode", p.barcode || "");

    setWhExistingFieldsLocked(true);
    document.getElementById("wh-qty")?.focus();
}

function clearWhAutocompleteSelection() {
    const autoInp = document.getElementById("wh-prod-autocomplete");
    const pidInp = document.getElementById("wh-product-id");
    const clearBtn = document.getElementById("btn-clear-wh-autocomplete");
    const list = document.getElementById("wh-autocomplete-list");

    const hadSelected = Boolean(pidInp?.value);
    if (autoInp) autoInp.value = "";
    if (pidInp) pidInp.value = "";
    clearBtn?.classList.add("hidden");
    list?.classList.add("hidden");

    if (hadSelected) {
        safeSetValue("wh-sku", "");
        safeSetValue("wh-barcode", "");
        safeSetValue("wh-category", "");
        safeSetValue("wh-item-name", "");
        safeSetValue("wh-pattern", "");
        safeSetValue("wh-color", "");
        safeSetValue("wh-cost-price", 0);
        safeSetValue("wh-wholesale-price", 0);
        safeSetValue("wh-retail-price", 0);
    }

    setWhExistingFieldsLocked(false);
}

async function submitWhStockIn(e) {
    e.preventDefault();
    const btn = document.getElementById("btn-submit-wh-stock-in");

    let branchId;
    try {
        branchId = state.requireWriteBranchId();
    } catch (err) {
        return ui.toast.warning(err.message);
    }

    if (!state.isWarehouse()) {
        return ui.toast.error("Main Warehouse (ပင်မ ဂိုဒေါင်) အတွက်သာ အသုံးပြုနိုင်ပါသည်။");
    }

    const productId = Number(document.getElementById("wh-product-id")?.value || 0);
    const shopCategory = document.getElementById("wh-shop-category")?.value || "stock";
    const effectiveDate = document.getElementById("wh-date")?.value || getLocalTodayDate();
    const category = document.getElementById("wh-category")?.value.trim();
    const itemName = document.getElementById("wh-item-name")?.value.trim();
    const pattern = document.getElementById("wh-pattern")?.value.trim() || null;
    const color = document.getElementById("wh-color")?.value.trim() || null;
    const size = document.getElementById("wh-size")?.value.trim() || (shopCategory === "yarn" ? "ပေါင်" : "ထည်");

    const costPrice = parseAnyNumber(document.getElementById("wh-cost-price")?.value, true);
    const wholesalePrice = parseAnyNumber(document.getElementById("wh-wholesale-price")?.value, true);
    const retailPrice = parseAnyNumber(document.getElementById("wh-retail-price")?.value, true);
    const qty = parseAnyNumber(document.getElementById("wh-qty")?.value, false);

    const sku = cleanOptionalCode(document.getElementById("wh-sku")?.value);
    const barcode = cleanOptionalCode(document.getElementById("wh-barcode")?.value);
    const notes = document.getElementById("wh-notes")?.value.trim() || null;

    if (!category || !itemName || qty <= 0) {
        return ui.toast.warning("အမျိုးအစား၊ ပစ္စည်းအမည်နှင့် ဂိုဒေါင်အဝင် အရေအတွက် (> 0) ပြည့်စုံစွာ ဖြည့်သွင်းပါ။");
    }

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i> သိမ်းဆည်းနေပါသည်...`;
    }

    try {
        const payload = {
            branch_id: branchId,
            effective_date: effectiveDate,
            product_id: productId || null,
            shop_category: shopCategory,
            category,
            item_name: itemName,
            pattern,
            color,
            size,
            quantity: qty,
            sku,
            barcode,
            notes
        };

        if (!productId || state.canManageCatalog()) {
            payload.cost_price = costPrice;
            payload.wholesale_price = wholesalePrice;
            payload.retail_price = retailPrice;
        }

        const res = await api.post("/warehouse/stock-in", payload);
        ui.toast.success(res?.data?.message || "Main Warehouse စတော့အဝင် သိမ်းဆည်းပြီးပါပြီ");

        closeWhStockInModal();
        await loadInventory();
    } catch (err) {
        ui.toast.error("သိမ်းဆည်း၍မရပါ: " + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-check"></i> <span>ဂိုဒေါင်စတော့ သိမ်းဆည်းမည်</span>`;
        }
    }
}

// =============================================================================
// MAIN WAREHOUSE MODAL 2: CSV BULK IMPORT & TEMPLATE
// =============================================================================
function openWhImportModal() {
    if (!canUseWarehouseStockIn()) {
        return ui.toast.error("Main Warehouse CSV သွင်းခွင့် မရှိပါ။");
    }

    parsedWhImportRows = [];
    const fileInput = document.getElementById("wh-file-input");
    if (fileInput) fileInput.value = "";
    const label = document.getElementById("wh-selected-file-label");
    if (label) label.textContent = ".csv format သာ လက်ခံပါသည်";

    document.getElementById("wh-preview-box")?.classList.add("hidden");
    const startBtn = document.getElementById("btn-start-wh-import-csv");
    if (startBtn) startBtn.disabled = true;

    safeSetValue("wh-import-default-date", getLocalTodayDate());
    document.getElementById("wh-import-modal")?.classList.remove("hidden");
}

function closeWhImportModal() {
    document.getElementById("wh-import-modal")?.classList.add("hidden");
    parsedWhImportRows = [];
}

function processWhCsvFile(file) {
    if (!file || !file.name.toLowerCase().endsWith(".csv")) {
        return ui.toast.warning("ကျေးဇူးပြု၍ .csv ဖိုင်ကိုသာ ရွေးချယ်ပေးပါ");
    }

    const labelEl = document.getElementById("wh-selected-file-label");
    if (labelEl) {
        labelEl.textContent = `ရွေးချယ်ထားသော ဖိုင်: ${file.name} (${Math.round(file.size / 1024)} KB)`;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const text = e.target.result;
            const lines = String(text || "").split(/\r?\n/).filter(line => line.trim() !== "");
            if (lines.length <= 1) {
                return ui.toast.warning("CSV ဖိုင်ထဲတွင် အချက်အလက် မရှိပါ");
            }

            const headerCols = parseCsvLine(lines[0]).map(h => h.replace(/^\uFEFF/, "").trim().toUpperCase());
            const isMasterExport = headerCols[0] === "NO" && headerCols[1] === "BARCODE" && headerCols[2] === "SKU";
            const isWarehouseOrOpening15Col = headerCols.includes("SHOP CATEGORY") || headerCols.includes("QTY") || headerCols.includes("OPENING QTY");
            const isInventoryExport = headerCols[0] === "SKU" && headerCols[1] === "BARCODE";

            const rows = [];

            for (let i = 1; i < lines.length; i++) {
                const cols = parseCsvLine(lines[i]);
                if (cols.length < 4) continue;

                let rowObj = null;

                if (isMasterExport && cols.length >= 13) {
                    rowObj = {
                        barcode: cleanOptionalCode(cols[1]),
                        sku: cleanOptionalCode(cols[2]),
                        shop_category: cols[3] || "stock",
                        category: cols[4] || "အထွေထွေ",
                        item_name: cols[5] || "",
                        size: cols[6] || "ထည်",
                        color: cols[7] || null,
                        pattern: cols[8] || null,
                        quantity: parseAnyNumber(cols[9], false),
                        cost_price: parseAnyNumber(cols[10], true),
                        wholesale_price: parseAnyNumber(cols[11], true),
                        retail_price: parseAnyNumber(cols[12] || cols[11], true),
                        notes: null
                    };
                } else if (isWarehouseOrOpening15Col && cols.length >= 14) {
                    rowObj = {
                        effective_date: cols[1] || null,
                        sku: cleanOptionalCode(cols[2]),
                        barcode: cleanOptionalCode(cols[3]),
                        shop_category: cols[4] || "stock",
                        category: cols[5] || "အထွေထွေ",
                        item_name: cols[6] || "",
                        pattern: cols[7] || null,
                        color: cols[8] || null,
                        size: cols[9] || "ထည်",
                        cost_price: parseAnyNumber(cols[10], true),
                        wholesale_price: parseAnyNumber(cols[11], true),
                        retail_price: parseAnyNumber(cols[12], true),
                        quantity: parseAnyNumber(cols[13], false),
                        notes: cols[14] || null
                    };
                } else if (isInventoryExport && cols.length >= 11) {
                    const hasShopCatCol = headerCols.includes("SHOP CATEGORY");
                    if (hasShopCatCol && cols.length >= 12) {
                        rowObj = {
                            sku: cleanOptionalCode(cols[0]),
                            barcode: cleanOptionalCode(cols[1]),
                            shop_category: cols[2] || "stock",
                            category: cols[3] || "အထွေထွေ",
                            item_name: cols[4] || "",
                            pattern: cols[5] || null,
                            color: cols[6] || null,
                            size: cols[7] || "ထည်",
                            cost_price: parseAnyNumber(cols[8], true),
                            retail_price: parseAnyNumber(cols[9], true),
                            wholesale_price: parseAnyNumber(cols[10] || cols[9], true),
                            quantity: parseAnyNumber(cols[11], false)
                        };
                    } else {
                        const cat = cols[2] || "အထွေထွေ";
                        rowObj = {
                            sku: cleanOptionalCode(cols[0]),
                            barcode: cleanOptionalCode(cols[1]),
                            shop_category: cat.includes("ချည်") ? "yarn" : "stock",
                            category: cat,
                            item_name: cols[3] || "",
                            pattern: cols[4] || null,
                            color: cols[5] || null,
                            size: cols[6] || "ထည်",
                            cost_price: parseAnyNumber(cols[7], true),
                            retail_price: parseAnyNumber(cols[8], true),
                            wholesale_price: parseAnyNumber(cols[9] || cols[8], true),
                            quantity: parseAnyNumber(cols[10], false)
                        };
                    }
                } else {
                    const cat = cols[2] || "အထွေထွေ";
                    rowObj = {
                        sku: cleanOptionalCode(cols[0]),
                        barcode: cleanOptionalCode(cols[1]),
                        shop_category: cat.includes("ချည်") ? "yarn" : "stock",
                        category: cat,
                        item_name: cols[3] || "",
                        pattern: cols[4] || null,
                        color: cols[5] || null,
                        size: cols[6] || "ထည်",
                        cost_price: parseAnyNumber(cols[7], true),
                        retail_price: parseAnyNumber(cols[8], true),
                        wholesale_price: parseAnyNumber(cols[9] || cols[8], true),
                        quantity: parseAnyNumber(cols[10] || cols[13] || 1, false),
                        notes: cols[11] || cols[14] || null
                    };
                }

                if (rowObj && rowObj.item_name && rowObj.quantity > 0) {
                    rows.push(rowObj);
                }
            }

            parsedWhImportRows = rows;
            const previewBox = document.getElementById("wh-preview-box");
            const previewCount = document.getElementById("wh-preview-count");
            const startBtn = document.getElementById("btn-start-wh-import-csv");

            if (rows.length > 0) {
                previewBox?.classList.remove("hidden");
                if (previewCount) previewCount.textContent = rows.length;
                if (startBtn) startBtn.disabled = false;
            } else {
                previewBox?.classList.add("hidden");
                if (startBtn) startBtn.disabled = true;
                ui.toast.warning("ဖတ်ရှုနိုင်သော စတော့အဝင် အချက်အလက် မတွေ့ရှိပါ");
            }
        } catch (err) {
            ui.toast.error("CSV ဖိုင် ဖတ်ရှု၍ မရပါ: " + err.message);
        }
    };
    reader.readAsText(file);
}

async function submitWhBulkImport() {
    if (parsedWhImportRows.length === 0) {
        return ui.toast.warning("သွင်းယူရန် အချက်အလက် မရှိပါ");
    }

    let branchId;
    try {
        branchId = state.requireWriteBranchId();
    } catch (err) {
        return ui.toast.warning(err.message);
    }

    const defaultDate = document.getElementById("wh-import-default-date")?.value || getLocalTodayDate();
    const btn = document.getElementById("btn-start-wh-import-csv");

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i> သွင်းယူနေပါသည်...`;
    }

    try {
        const res = await api.post("/warehouse/bulk", {
            branch_id: branchId,
            effective_date: defaultDate,
            items: parsedWhImportRows
        });

        const data = res?.data || res;
        ui.toast.success(data?.message || `Main Warehouse စတော့ (${parsedWhImportRows.length}) မျိုး သွင်းယူပြီးပါပြီ`);

        closeWhImportModal();
        await loadInventory();
    } catch (err) {
        ui.toast.error("CSV သွင်းယူမှု မအောင်မြင်ပါ: " + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-upload"></i> <span>CSV စတင် သွင်းယူမည်</span>`;
        }
    }
}

function downloadWhCsvTemplate() {
    const today = getLocalTodayDate();
    const header = "NO,DATE,SKU,BARCODE,SHOP CATEGORY,CATEGORY,ITEM NAME,PATTERN,COLOR,UNIT,COST PRICE,WHOLESALE,RETAIL,QTY,NOTES\n";
    const sampleRows = [
        `1,${today},,,Stock,ပုဆိုး,မန္တလေးပိုးပုဆိုး,အကွက်,နက်ပြာ,ထည်,25000,32000,35000,20,စက်ရုံထုတ်`,
        `2,${today},,,Stock,ပိုးပိတ်စ,ရွှေချည်ထိုး ပိုးပိတ်စ,ရွှေပန်း,ရွှေဝါ,ကိုက်,35000,45000,50000,60,စက်ရုံထုတ်`,
        `3,${today},,,Stock,ဝမ်းဆက်,မန္တလေးပိုးချိတ် ဝမ်းဆက်,ချိတ်အဆင်,ပန်းရောင်,စုံ,45000,55000,60000,15,ပွဲရုံအဝင်`,
        `4,${today},,,Yarn,ချည်,ပိုးချည် 2/80,,ရွှေဝါ,ပေါင်,21000,25000,28000,40,ကုန်ကြမ်းအဝင်`,
        `5,${today},,,Yarn,ချည်,ရွှေချည်လိပ်,,ရွှေရောင်,လိပ်,8000,10000,12000,50,ကုန်ကြမ်းအဝင်`,
        `6,${today},,,Yarn,ချည်,ဝါချည်ခင်,,အနီ,ခင်,3500,4500,5000,100,ကုန်ကြမ်းအဝင်`
    ].join("\n");

    const content = header + sampleRows + "\n";
    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), content], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Warehouse_Stock_In_Template_${today}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

// =============================================================================
// PHYSICAL STOCK COUNT & ADJUSTMENTS WORKFLOW UI
// =============================================================================
async function renderAdjustmentsWorkspace() {
    const panel = document.getElementById("inv-workflow-panel");
    if (!panel) return;

    panel.innerHTML = `<div class="p-12 text-center text-slate-400 text-xs font-bold"><i class="fa-solid fa-spinner fa-spin text-xl text-emerald-500 mb-2"></i><div>Stock Adjustment စာရင်းများ ဆွဲယူနေပါသည်...</div></div>`;

    try {
        const branchId = state.getBranchId();
        const prodParams = state.isWarehouse()
            ? { branch_id: branchId }
            : { branch_id: branchId, shop_category: "stock" };

        const [adjRes, prodRes] = await Promise.all([
            api.get("/adjustments", { branch_id: branchId }),
            api.get("/products", prodParams)
        ]);

        adjustmentsList = adjRes.data || [];
        if (Array.isArray(prodRes.data)) {
            products = prodRes.data.map(p => ({
                ...p,
                shop_category: p.shop_category || (String(p.category || "").includes("ချည်") ? "yarn" : "stock"),
                current_stock: Number(p.current_stock ?? p.quantity ?? p.stock ?? 0)
            }));
        }

        const isAllView = state.isAllBranches();
        const canApprove = state.can("adjustment.approve");

        let html = `
            <div class="max-w-6xl mx-auto space-y-4">
                <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-wrap items-center justify-between gap-3">
                    <div>
                        <h3 class="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                            <i class="fa-solid fa-scale-balanced text-emerald-500"></i>
                            <span>မြေပြင်စတော့ ရေတွက်ခြင်းနှင့် ကွဲလွဲမှု ပြင်ဆင်ချက် (Stock Count & Adjustment)</span>
                        </h3>
                        <p class="text-xs text-slate-500 mt-0.5">ကွဲလွဲမှုရှိသော ပစ္စည်းတိုင်းအတွက် အကြောင်းရင်း (Reason) မဖြစ်မနေ လိုအပ်ပြီး ကျပ် 50,000 အထက် ကွဲလွဲမှုကို Admin သာ Approve လုပ်နိုင်ပါသည်။</p>
                    </div>
                    ${!isAllView && state.can("adjustment.create") ? `
                        <button type="button" id="btn-open-new-adj-sheet" class="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs rounded-xl shadow-sm transition cursor-pointer flex items-center gap-1.5">
                            <i class="fa-solid fa-plus"></i>
                            <span>Stock Count စာရွက်အသစ် ဖွင့်မည်</span>
                        </button>
                    ` : ""}
                </div>

                <div id="adj-creator-box"></div>

                <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-xs">
                    <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 font-extrabold text-xs text-slate-700 dark:text-slate-200 flex items-center justify-between">
                        <span>Stock Adjustment မှတ်တမ်းများ</span>
                        <span class="text-[11px] text-slate-400">${adjustmentsList.length} စောင်</span>
                    </div>
                    <div class="overflow-x-auto">
                        <table class="w-full text-left border-collapse text-xs">
                            <thead class="bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-black uppercase">
                                <tr class="h-10">
                                    <th class="px-4">Ref No</th>
                                    <th class="px-4">ဆိုင်ခွဲ / ဂိုဒေါင်</th>
                                    <th class="px-4">ရက်စွဲ</th>
                                    <th class="px-4 text-right">ကွဲလွဲမှုတန်ဖိုး (Variance Value)</th>
                                    <th class="px-4 text-center">Status</th>
                                    <th class="px-4">တင်ပြသူ / အတည်ပြုသူ</th>
                                    <th class="px-4 text-center">Action</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-slate-200 dark:divide-slate-800">
                                ${adjustmentsList.length === 0 ? `
                                    <tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">Stock Adjustment မှတ်တမ်း မရှိသေးပါ</td></tr>
                                ` : adjustmentsList.map(adj => `
                                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 h-11">
                                        <td class="px-4 font-mono font-bold text-blue-600 dark:text-blue-400">${ui.escapeHtml(adj.reference_no)}</td>
                                        <td class="px-4 font-bold">${ui.escapeHtml(adj.branch_name || "")}</td>
                                        <td class="px-4 font-mono">${ui.escapeHtml(adj.effective_date)}</td>
                                        <td class="px-4 text-right font-mono font-black ${Number(adj.total_variance_value) > 50000 ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600'}">
                                            ${Number(adj.total_variance_value || 0).toLocaleString()} Ks
                                            ${Number(adj.total_variance_value) > 50000 ? `<span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-rose-500/10 text-rose-500">Admin Only</span>` : ""}
                                        </td>
                                        <td class="px-4 text-center">${ui.statusBadge(adj.status)}</td>
                                        <td class="px-4 text-[11px] text-slate-500">
                                            ${ui.escapeHtml(adj.created_by_name || "-")}${adj.decided_by_name ? ` / <b>${ui.escapeHtml(adj.decided_by_name)}</b>` : ""}
                                            ${adj.reject_reason ? `<div class="text-rose-500 font-bold">Reject: ${ui.escapeHtml(adj.reject_reason)}</div>` : ""}
                                        </td>
                                        <td class="px-4 text-center">
                                            <div class="flex items-center justify-center gap-1.5">
                                                <button type="button" data-id="${adj.id}" class="btn-view-adj px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-blue-600 hover:text-white text-blue-600 dark:text-blue-400 font-bold text-[11px] cursor-pointer transition">
                                                    အသေးစိတ်
                                                </button>
                                                ${canApprove && adj.status === "submitted" ? `
                                                    <button type="button" data-id="${adj.id}" class="btn-approve-adj px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] cursor-pointer transition">
                                                        Approve
                                                    </button>
                                                    <button type="button" data-id="${adj.id}" class="btn-reject-adj px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-[11px] cursor-pointer transition">
                                                        Reject
                                                    </button>
                                                ` : ""}
                                            </div>
                                        </td>
                                    </tr>
                                `).join("")}
                            </tbody>
                        </table>
                    </div>
                </div>
                <div id="adj-detail-box"></div>
            </div>
        `;

        panel.innerHTML = html;

        document.getElementById("btn-open-new-adj-sheet")?.addEventListener("click", renderNewAdjustmentForm);

        panel.querySelectorAll(".btn-view-adj").forEach(btn => {
            btn.addEventListener("click", () => viewAdjustmentDetail(Number(btn.dataset.id)));
        });

        panel.querySelectorAll(".btn-approve-adj").forEach(btn => {
            btn.addEventListener("click", () => approveAdjustment(Number(btn.dataset.id)));
        });

        panel.querySelectorAll(".btn-reject-adj").forEach(btn => {
            btn.addEventListener("click", () => rejectAdjustment(Number(btn.dataset.id)));
        });
    } catch (err) {
        panel.innerHTML = `<div class="p-8 text-center text-rose-500 font-bold text-xs">${ui.escapeHtml(err.message)}</div>`;
    }
}

async function viewAdjustmentDetail(adjId) {
    const box = document.getElementById("adj-detail-box");
    if (!box) return;

    box.innerHTML = `<div class="p-6 text-center text-slate-400 text-xs font-bold"><i class="fa-solid fa-spinner fa-spin mr-2"></i>ဖွင့်လှစ်နေပါသည်...</div>`;

    try {
        const res = await api.get(`/adjustments/${adjId}`);
        const adj = res.data;
        const items = adj.items || [];

        box.innerHTML = `
            <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
                <div class="p-4 bg-slate-950 text-white flex items-center justify-between">
                    <div class="text-xs font-extrabold flex items-center gap-2">
                        <span>${ui.escapeHtml(adj.reference_no)} — ${ui.escapeHtml(adj.branch_name)}</span>
                        ${ui.statusBadge(adj.status)}
                    </div>
                    <button type="button" id="btn-close-adj-detail" class="text-slate-400 hover:text-white text-sm cursor-pointer">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
                <div class="overflow-x-auto">
                    <table class="w-full text-left border-collapse text-xs">
                        <thead class="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-black">
                            <tr class="h-10">
                                <th class="px-4">SKU</th>
                                <th class="px-4">ပစ္စည်းအမည်</th>
                                <th class="px-4 text-right">System</th>
                                <th class="px-4 text-right">Counted</th>
                                <th class="px-4 text-right">Diff</th>
                                <th class="px-4">အကြောင်းရင်း</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-200 dark:divide-slate-800">
                            ${items.map(it => {
                                const diff = Number(it.diff_qty || 0);
                                return `
                                    <tr class="h-10">
                                        <td class="px-4 font-mono text-slate-500">${ui.escapeHtml(it.sku || "-")}</td>
                                        <td class="px-4 font-bold">${ui.escapeHtml(it.item_name)}</td>
                                        <td class="px-4 text-right font-mono">${Number(it.system_qty || 0)}</td>
                                        <td class="px-4 text-right font-mono font-bold">${Number(it.counted_qty || 0)}</td>
                                        <td class="px-4 text-right font-mono font-black ${diff > 0 ? 'text-emerald-600' : 'text-rose-600'}">${diff > 0 ? `+${diff}` : diff}</td>
                                        <td class="px-4">${ui.escapeHtml(it.reason || "-")}</td>
                                    </tr>
                                `;
                            }).join("")}
                        </tbody>
                    </table>
                </div>
            </div>
        `;

        document.getElementById("btn-close-adj-detail")?.addEventListener("click", () => {
            box.innerHTML = "";
        });
    } catch (err) {
        box.innerHTML = `<div class="p-4 text-rose-500 font-bold text-xs">${ui.escapeHtml(err.message)}</div>`;
    }
}

function renderNewAdjustmentForm() {
    const box = document.getElementById("adj-creator-box");
    if (!box) return;

    box.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
            <div class="p-4 bg-slate-950 text-white flex flex-wrap items-center justify-between gap-3">
                <div class="text-xs font-extrabold">မြေပြင်စတော့ ရေတွက်မှု စာရွက်အသစ် (Physical Stock Count)</div>
                <div class="flex items-center gap-2">
                    <input type="text" id="adj-filter-search" placeholder="ပစ္စည်း ရှာရန်..."
                        class="px-3 py-1.5 text-xs font-bold bg-slate-900 border border-slate-700 rounded-xl text-white focus:outline-none">
                    <button type="button" id="btn-submit-new-adj" class="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs cursor-pointer transition">
                        <i class="fa-solid fa-paper-plane mr-1"></i>ကွဲလွဲမှုစာရင်း အတည်ပြုရန် ပေးပို့မည် (Submit)
                    </button>
                </div>
            </div>
            <div class="max-h-[420px] overflow-y-auto">
                <table class="w-full text-left border-collapse text-xs">
                    <thead class="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-black sticky top-0">
                        <tr class="h-10">
                            <th class="px-4">ပစ္စည်းအမည်</th>
                            <th class="px-4 text-right">စနစ်လက်ကျန် (System)</th>
                            <th class="px-4 text-right w-36">ရေတွက်လက်ကျန် (Counted)</th>
                            <th class="px-4 text-right w-28">ကွဲလွဲမှု (Diff)</th>
                            <th class="px-4 min-w-[220px]">ကွဲလွဲရသည့် အကြောင်းရင်း (Reason *)</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-200 dark:divide-slate-800">
                        ${products.map(p => {
                            const sysQty = Number(p.current_stock ?? p.quantity ?? 0);
                            return `
                                <tr class="h-11 hover:bg-slate-50 dark:hover:bg-slate-800/40" data-pid="${p.id}" data-sys="${sysQty}" data-search="${ui.escapeHtml(`${p.sku || ""} ${p.barcode || ""} ${p.category || ""} ${p.item_name || ""}`.toLowerCase())}">
                                    <td class="px-4 font-extrabold text-slate-900 dark:text-white">${ui.escapeHtml(p.item_name)} <span class="text-slate-400 font-mono font-normal">(${ui.escapeHtml(p.sku || "-")})</span></td>
                                    <td class="px-4 text-right font-mono font-bold">${sysQty}</td>
                                    <td class="px-4 text-right">
                                        <input type="number" step="any" min="0" value="${sysQty}"
                                            class="adj-counted-input w-28 px-2.5 py-1 text-right font-mono font-bold bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500">
                                    </td>
                                    <td class="px-4 text-right font-mono font-black adj-diff-cell text-slate-400">0</td>
                                    <td class="px-4">
                                        <input type="text" placeholder="ကွဲလွဲပါက အကြောင်းရင်း ရေးပါ..."
                                            class="adj-reason-input w-full px-2.5 py-1 text-xs font-bold bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500">
                                    </td>
                                </tr>
                            `;
                        }).join("")}
                    </tbody>
                </table>
            </div>
        </div>
    `;

    document.getElementById("adj-filter-search")?.addEventListener("input", (e) => {
        const kw = e.target.value.trim().toLowerCase();
        box.querySelectorAll("tbody tr").forEach(tr => {
            const hay = tr.dataset.search || "";
            tr.classList.toggle("hidden", kw !== "" && !hay.includes(kw));
        });
    });

    box.querySelectorAll(".adj-counted-input").forEach(inp => {
        inp.addEventListener("input", () => {
            const tr = inp.closest("tr");
            const sys = Number(tr.dataset.sys || 0);
            const counted = parseAnyNumber(inp.value, false);
            const diff = Math.round((counted - sys) * 1000) / 1000;
            const diffCell = tr.querySelector(".adj-diff-cell");
            if (diffCell) {
                diffCell.textContent = diff > 0 ? `+${diff}` : String(diff);
                diffCell.className = `px-4 text-right font-mono font-black adj-diff-cell ${diff === 0 ? "text-slate-400" : (diff > 0 ? "text-emerald-600" : "text-rose-600")}`;
            }
        });
    });

    document.getElementById("btn-submit-new-adj")?.addEventListener("click", submitNewAdjustmentSheet);
}

async function submitNewAdjustmentSheet() {
    let branchId;
    try {
        branchId = state.requireWriteBranchId();
    } catch (err) {
        return ui.toast.warning(err.message);
    }

    const rows = Array.from(document.querySelectorAll("#adj-creator-box tbody tr"));
    const items = [];

    for (const tr of rows) {
        const pid = Number(tr.dataset.pid);
        const sys = Number(tr.dataset.sys || 0);
        const counted = parseAnyNumber(tr.querySelector(".adj-counted-input")?.value, false);
        const diff = Math.round((counted - sys) * 1000) / 1000;
        const reason = tr.querySelector(".adj-reason-input")?.value.trim() || "";

        if (diff !== 0) {
            if (!reason) {
                tr.classList.remove("hidden");
                tr.querySelector(".adj-reason-input")?.focus();
                return ui.toast.warning("ကွဲလွဲမှုရှိသော ပစ္စည်းတိုင်းအတွက် အကြောင်းရင်း (Reason) မဖြစ်မနေ ရေးသားပေးပါ");
            }
            items.push({
                product_id: pid,
                counted_qty: counted,
                reason
            });
        }
    }

    if (items.length === 0) {
        return ui.toast.warning("စနစ်လက်ကျန်နှင့် ကွဲလွဲသော ပစ္စည်း မရှိသေးပါ");
    }

    try {
        await api.post("/adjustments", {
            branch_id: branchId,
            effective_date: getLocalTodayDate(),
            submit: true,
            items
        });
        ui.toast.success("Stock Adjustment တင်ပြပြီးပါပြီ (Approve စောင့်ဆိုင်းနေပါသည်)");
        await renderAdjustmentsWorkspace();
    } catch (err) {
        ui.toast.error(err.message);
    }
}

async function approveAdjustment(adjId) {
    const confirmed = await ui.confirm("ဤ Stock Adjustment အား အတည်ပြုပြီး လက်ကျန်စတော့ ပြင်ဆင်မည်မှာ သေချာပါသလား?", "warning");
    if (!confirmed) return;

    try {
        await api.post(`/adjustments/${adjId}/approve`, {});
        ui.toast.success("Stock Adjustment အတည်ပြုပြီးပါပြီ");
        await loadInventory();
        await renderAdjustmentsWorkspace();
    } catch (err) {
        ui.toast.error(err.message);
    }
}

async function rejectAdjustment(adjId) {
    const reason = window.prompt("ငြင်းပယ်ရသည့် အကြောင်းပြချက် (Reject Reason) ရေးသားပေးပါ:");
    if (reason === null) return;
    if (!reason.trim()) {
        return ui.toast.warning("ငြင်းပယ်ရသည့် အကြောင်းပြချက် မဖြစ်မနေ လိုအပ်ပါသည်");
    }

    try {
        await api.post(`/adjustments/${adjId}/reject`, { reason: reason.trim() });
        ui.toast.info("Stock Adjustment အား Reject ပြုလုပ်ပြီးပါပြီ");
        await renderAdjustmentsWorkspace();
    } catch (err) {
        ui.toast.error(err.message);
    }
}

// =============================================================================
// STOCK TRANSFER MODAL (INCLUDES WAREHOUSE #6)
// =============================================================================
function openTransferModal(prod) {
    if (state.isAllBranches()) {
        return ui.toast.warning("ပစ္စည်းလွှဲပြောင်းရန် အပေါ်ဆုံးဘားတွင် မူလပေးပို့မည့် ဆိုင်ခွဲ/ဂိုဒေါင်တစ်ခုကို အရင်ရွေးချယ်ပေးပါ။");
    }

    const currentBranchId = state.getBranchId();
    const modal = document.getElementById("transfer-modal");
    document.getElementById("transfer-form")?.reset();

    const destSelect = document.getElementById("transfer-dest-branch");

    safeSetValue("transfer-prod-id", prod.id);
    safeSetValue("transfer-prod-name", `${prod.item_name} (${prod.sku || "-"})`);
    safeSetValue("transfer-current-stock", `${Number(prod.current_stock || 0).toLocaleString()} ${prod.size || "ထည်"}`);

    const qtyInput = document.getElementById("transfer-qty");
    if (qtyInput) {
        qtyInput.max = prod.current_stock || 0;
        qtyInput.value = 1;
    }

    if (destSelect) {
        destSelect.innerHTML = `<option value="" disabled selected>-- လက်ခံမည့် ဆိုင်ခွဲ/ဂိုဒေါင် ရွေးပါ --</option>`;
        branchesList.forEach(b => {
            if (Number(b.id) !== Number(currentBranchId)) {
                const icon = String(b.type || "").toLowerCase() === "warehouse" ? "🏭 " : "";
                destSelect.innerHTML += `<option value="${ui.escapeHtml(b.id)}">${icon}${ui.escapeHtml(b.name)} (${ui.escapeHtml(b.code || "-")})</option>`;
            }
        });
    }

    modal?.classList.remove("hidden");
    qtyInput?.focus();
    qtyInput?.select();
}

async function submitStockTransfer(e) {
    e.preventDefault();
    const btn = document.getElementById("btn-submit-transfer");

    let fromBranchId;
    try {
        fromBranchId = state.requireWriteBranchId();
    } catch (err) {
        return ui.toast.warning(err.message);
    }

    const prodId = document.getElementById("transfer-prod-id")?.value;
    const toBranchId = document.getElementById("transfer-dest-branch")?.value;
    const qty = parseAnyNumber(document.getElementById("transfer-qty")?.value, false);
    const notes = document.getElementById("transfer-notes")?.value.trim();

    if (!toBranchId) {
        return ui.toast.warning("ကျေးဇူးပြု၍ ပစ္စည်းပို့ဆောင်မည့် ဆိုင်ခွဲ/ဂိုဒေါင်ကို ရွေးချယ်ပေးပါ။");
    }

    if (qty <= 0) {
        return ui.toast.warning("မှန်ကန်သော အရေအတွက် ရိုက်ထည့်ပေးပါ။");
    }

    const prod = products.find(p => p.id === Number(prodId));
    if (prod && qty > Number(prod.current_stock || 0)) {
        return ui.toast.error(`လက်ရှိနေရာတွင် လက်ကျန် (${prod.current_stock}) ထက် ပိုမိုလွှဲပြောင်း၍ မရပါ။`);
    }

    if (btn) btn.disabled = true;

    try {
        await api.post("/transfers", {
            from_branch_id: fromBranchId,
            to_branch_id: Number(toBranchId),
            product_id: Number(prodId),
            quantity: qty,
            notes
        });
        document.getElementById("transfer-modal")?.classList.add("hidden");
        ui.toast.success("လွှဲပြောင်းစာရင်း (Pending) ဖန်တီးပြီးပါပြီ။ Stock Transfers စာမျက်နှာတွင် Dispatch အတည်ပြုပေးပါ။");
        await loadInventory();
    } catch (err) {
        ui.toast.error("လွှဲပြောင်း၍မရပါ: " + err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

// =============================================================================
// WASTE MODAL LOGIC
// =============================================================================
function openWasteModal(prod) {
    if (state.isAllBranches()) {
        return ui.toast.warning("အလေအလွင့်စာရင်း သွင်းရန် အပေါ်ဆုံးဘားတွင် သက်ဆိုင်ရာ ဆိုင်ခွဲ/ဂိုဒေါင်တစ်ခုကို အရင်ရွေးချယ်ပေးပါ။");
    }

    const modal = document.getElementById("waste-modal");
    document.getElementById("waste-form")?.reset();

    safeSetValue("waste-prod-id", prod.id);
    safeSetValue("waste-unit-cost", prod.cost_price || 0);
    safeSetValue("waste-prod-name", `${prod.item_name} (${prod.sku || "-"})`);
    safeSetValue("waste-current-stock", `${Number(prod.current_stock || 0).toLocaleString()} ${prod.size || "ထည်"}`);

    const qtyInput = document.getElementById("waste-qty");
    if (qtyInput) {
        qtyInput.max = prod.current_stock || 0;
    }

    modal?.classList.remove("hidden");
    qtyInput?.focus();
}

async function submitWaste(e) {
    e.preventDefault();
    const btn = document.getElementById("btn-submit-waste");

    let branchId;
    try {
        branchId = state.requireWriteBranchId();
    } catch (err) {
        return ui.toast.warning(err.message);
    }

    const prodId = document.getElementById("waste-prod-id")?.value;
    const qty = parseAnyNumber(document.getElementById("waste-qty")?.value, false);
    const unitCost = parseAnyNumber(document.getElementById("waste-unit-cost")?.value, true);
    const reason = document.getElementById("waste-reason")?.value.trim();

    if (qty <= 0 || !reason) {
        return ui.toast.warning("အလေအလွင့် အရေအတွက်နှင့် အကြောင်းရင်း ထည့်သွင်းပေးပါ။");
    }

    if (btn) btn.disabled = true;

    try {
        await api.post("/waste", {
            branch_id: branchId,
            product_id: parseInt(prodId, 10),
            quantity: qty,
            unit_cost: unitCost,
            reason
        });
        document.getElementById("waste-modal")?.classList.add("hidden");
        ui.toast.success("အလေအလွင့်စာရင်း အောင်မြင်စွာ မှတ်တမ်းတင်ပြီးပါပြီ။");
        await loadInventory();
    } catch (err) {
        ui.toast.error("စာရင်းသွင်း၍မရပါ: " + err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

function exportToCSV() {
    const dataToExport = currentFilteredProducts.length > 0 ? currentFilteredProducts : products;
    if (dataToExport.length === 0) {
        return ui.toast.warning("ထုတ်ယူရန် စာရင်းမရှိပါ။");
    }

    const canViewCost = state.canViewCost();
    const isWh = state.isWarehouse();

    let csvContent = isWh
        ? "SKU,Barcode,Shop Category,Category,Item Name,Pattern,Color,Unit/Size,Cost Price,Retail Price,Wholesale Price,Current Stock\n"
        : "SKU,Barcode,Category,Item Name,Pattern,Color,Unit/Size,Cost Price,Retail Price,Wholesale Price,Current Stock\n";

    dataToExport.forEach(p => {
        const row = isWh
            ? [
                ui.escapeCsv(p.sku),
                ui.escapeCsv(p.barcode),
                ui.escapeCsv(String(p.shop_category || "").toLowerCase() === "yarn" ? "Yarn" : "Stock"),
                ui.escapeCsv(p.category),
                ui.escapeCsv(p.item_name),
                ui.escapeCsv(p.pattern),
                ui.escapeCsv(p.color),
                ui.escapeCsv(p.size || (p.shop_category === "yarn" ? "ပေါင်" : "ထည်")),
                canViewCost ? (p.cost_price || 0) : 0,
                p.retail_price || 0,
                p.wholesale_price || 0,
                p.current_stock || 0
            ]
            : [
                ui.escapeCsv(p.sku),
                ui.escapeCsv(p.barcode),
                ui.escapeCsv(p.category),
                ui.escapeCsv(p.item_name),
                ui.escapeCsv(p.pattern),
                ui.escapeCsv(p.color),
                ui.escapeCsv(p.size || "ထည်"),
                canViewCost ? (p.cost_price || 0) : 0,
                p.retail_price || 0,
                p.wholesale_price || 0,
                p.current_stock || 0
            ];
        csvContent += row.join(",") + "\n";
    });

    const filenamePrefix = isWh ? "Main_Warehouse_Stock" : "Stock_Balances";
    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `${filenamePrefix}_${getLocalTodayDate()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}
