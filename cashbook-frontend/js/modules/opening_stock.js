// =============================================================================
// FILE: cashbook-frontend/js/modules/opening_stock.js
// DEDICATED OPENING STOCK MODULE (ADDITIVE MULTI-BATCH, AUTO SKU & SHOP MAPPING)
// Version: 4.3.2 (Safe Unit Select Dropdown Helper + Decimal Qty + ALL-Branch Filter)
// =============================================================================

import { api } from "../core/api.js";
import { state } from "../core/state.js";
import { ui } from "../core/ui.js";
import { setKPI, getLocalTodayDate } from "../app.js";
import { PaginationController } from "../core/pagination.js";

let openingItems = [];
let currentFilteredItems = [];
let branchesList = [];
let existingProductsCatalog = [];
let parsedImportRows = [];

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

function isWarehouseObj(b) {
    if (!b) return false;
    return String(b.type || "").toLowerCase() === "warehouse" ||
        String(b.code || "").toUpperCase() === "WH";
}

function setSelectUnitValue(unitVal) {
    const sel = document.getElementById("oe-size");
    if (!sel) return;
    const clean = String(unitVal || "ထည်").trim() || "ထည်";
    if (sel.tagName === "SELECT" && !Array.from(sel.options).some(o => o.value === clean)) {
        sel.add(new Option(clean, clean));
    }
    sel.value = clean;
}

export async function initOpeningStock() {
    if (!state.isAdmin()) {
        ui.toast.error("Opening Stock စာရင်းကို Admin နှင့် Finance သာ အသုံးပြုခွင့်ရှိပါသည်");
        return;
    }

    bindEvents();
    await loadBranches();
    await loadExistingCatalog();
    await loadOpeningStockList();
}

function bindEvents() {
    document.getElementById("os-branch-filter")?.addEventListener("change", filterAndRender);
    document.getElementById("os-shop-cat-filter")?.addEventListener("change", filterAndRender);
    document.getElementById("os-category-filter")?.addEventListener("change", filterAndRender);
    document.getElementById("os-search")?.addEventListener("input", filterAndRender);

    const refreshBtn = document.getElementById("btn-refresh-opening");
    if (refreshBtn) {
        refreshBtn.addEventListener("click", async () => {
            const icon = refreshBtn.querySelector("i");
            icon?.classList.add("fa-spin");
            await loadExistingCatalog();
            await loadOpeningStockList();
            setTimeout(() => icon?.classList.remove("fa-spin"), 400);
            ui.toast.info("Opening Stock စာရင်းများ အသစ်ပြန်လည်ဆွဲယူပြီးပါပြီ");
        });
    }

    document.getElementById("btn-export-opening-csv")?.addEventListener("click", exportOpeningCsv);
    document.getElementById("btn-import-opening-csv")?.addEventListener("click", openImportModal);
    document.getElementById("btn-add-opening-entry")?.addEventListener("click", () => openEntryModal(null));

    // Modal 1: Add / Edit Entry
    document.getElementById("btn-close-entry-modal")?.addEventListener("click", closeEntryModal);
    document.getElementById("btn-cancel-entry-modal")?.addEventListener("click", closeEntryModal);
    document.getElementById("opening-entry-form")?.addEventListener("submit", submitEntryForm);

    // Modal 1 Autocomplete
    const autocompleteInput = document.getElementById("oe-prod-autocomplete");
    const clearAutoBtn = document.getElementById("btn-clear-oe-autocomplete");
    autocompleteInput?.addEventListener("input", renderAutocompleteSuggestions);
    autocompleteInput?.addEventListener("focus", renderAutocompleteSuggestions);
    clearAutoBtn?.addEventListener("click", clearAutocompleteSelection);

    // Smart Unit Preset toggle on Shop Category change
    document.getElementById("oe-shop-category")?.addEventListener("change", (e) => {
        const val = e.target.value;
        const sizeEl = document.getElementById("oe-size");
        if (sizeEl && (!sizeEl.value || sizeEl.value === "ထည်" || sizeEl.value === "ပေါင်")) {
            setSelectUnitValue(val === "yarn" ? "ပေါင်" : "ထည်");
        }
    });

    // Modal 2: CSV Bulk Import
    document.getElementById("btn-close-import-modal")?.addEventListener("click", closeImportModal);
    document.getElementById("btn-cancel-import-modal")?.addEventListener("click", closeImportModal);
    document.getElementById("btn-download-os-template")?.addEventListener("click", downloadCsvTemplate);
    document.getElementById("btn-start-import-csv")?.addEventListener("click", submitBulkImport);

    const dropZone = document.getElementById("os-drop-zone");
    const fileInput = document.getElementById("os-file-input");

    dropZone?.addEventListener("click", () => fileInput?.click());
    dropZone?.addEventListener("dragover", (e) => {
        e.preventDefault();
        dropZone.classList.add("border-teal-500", "bg-teal-50/20");
    });
    dropZone?.addEventListener("dragleave", () => {
        dropZone.classList.remove("border-teal-500", "bg-teal-50/20");
    });
    dropZone?.addEventListener("drop", (e) => {
        e.preventDefault();
        dropZone.classList.remove("border-teal-500", "bg-teal-50/20");
        const file = e.dataTransfer.files[0];
        if (file) processSelectedCsvFile(file);
    });
    fileInput?.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (file) processSelectedCsvFile(file);
    });

    document.addEventListener("click", (e) => {
        if (!e.target.closest("#oe-existing-prod-wrap")) {
            document.getElementById("oe-autocomplete-list")?.classList.add("hidden");
        }
    });
}

async function loadBranches() {
    if (Array.isArray(state.branches) && state.branches.length > 0) {
        branchesList = state.branches;
    } else {
        try {
            const res = await api.get("/branches");
            branchesList = res.data || [];
        } catch {
            branchesList = [];
        }
    }

    const filterSelect = document.getElementById("os-branch-filter");
    const entryBranchSelect = document.getElementById("oe-branch-id");
    const importBranchSelect = document.getElementById("os-import-default-branch");

    if (filterSelect) {
        filterSelect.innerHTML = `<option value="ALL" selected>🏢 ဆိုင်ခွဲနှင့် ဂိုဒေါင်အားလုံး (ALL)</option>`;
        branchesList.forEach(b => {
            const icon = isWarehouseObj(b) ? "🏭 " : "";
            filterSelect.innerHTML += `<option value="${ui.escapeHtml(b.id)}">${icon}${ui.escapeHtml(b.name)} (${ui.escapeHtml(b.code || "-")})</option>`;
        });
        filterSelect.value = "ALL";
    }

    const populateSelection = (sel) => {
        if (!sel) return;
        sel.innerHTML = "";
        branchesList.forEach(b => {
            const icon = isWarehouseObj(b) ? "🏭 " : "";
            sel.innerHTML += `<option value="${ui.escapeHtml(b.id)}">${icon}${ui.escapeHtml(b.name)} (${ui.escapeHtml(b.code || "-")})</option>`;
        });
    };

    populateSelection(entryBranchSelect);
    populateSelection(importBranchSelect);

    const defaultTarget = state.getBranchId();
    if (defaultTarget !== "ALL") {
        if (entryBranchSelect) entryBranchSelect.value = String(defaultTarget);
        if (importBranchSelect) importBranchSelect.value = String(defaultTarget);
    } else if (branchesList.length > 0) {
        if (entryBranchSelect) entryBranchSelect.value = String(branchesList[0].id);
        if (importBranchSelect) importBranchSelect.value = String(branchesList[0].id);
    }
}

async function loadExistingCatalog() {
    try {
        const res = await api.get("/products", { branch_id: "ALL" });
        existingProductsCatalog = res.data || [];
    } catch {
        existingProductsCatalog = [];
    }
}

async function loadOpeningStockList() {
    const tbody = document.getElementById("os-table-body");
    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="16" class="p-16 text-center text-slate-400"><i class="fa-solid fa-spinner fa-spin text-2xl mb-3 text-teal-500"></i><div class="font-bold text-xs">Opening Stock စာရင်းများ ဆွဲယူနေပါသည်...</div></td></tr>`;
    }

    try {
        const res = await api.get("/opening-stock", { branch_id: "ALL" });
        openingItems = res.data || [];
        populateCategoryFilter();
        filterAndRender();
    } catch (err) {
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="16" class="p-12 text-center text-rose-500 font-bold text-xs">စာရင်း ရယူ၍မရပါ (${ui.escapeHtml(err.message)})</td></tr>`;
        }
    }
}

function populateCategoryFilter() {
    const select = document.getElementById("os-category-filter");
    if (!select) return;
    const current = select.value;
    const cats = [...new Set(openingItems.map(p => (p.category || "").trim()).filter(Boolean))];

    select.innerHTML = `<option value="">အမျိုးအစား အားလုံး (${cats.length})</option>`;
    cats.forEach(c => {
        select.innerHTML += `<option value="${ui.escapeHtml(c)}">${ui.escapeHtml(c)}</option>`;
    });
    if (cats.includes(current)) select.value = current;
}

function updateKPIs(data) {
    const totalTypes = data.length;
    const totalStock = data.reduce((sum, item) => sum + Number(item.opening_qty || 0), 0);
    const totalValuation = state.canViewCost()
        ? data.reduce((sum, item) => sum + Math.round(Number(item.opening_qty || 0) * Number(item.cost_price || 0)), 0)
        : 0;
    const uniqueLocations = new Set(data.map(item => item.branch_id)).size;

    setKPI(1, "Opening Types", totalTypes, "fa-clipboard-check", "teal");
    setKPI(2, "Opening Balances", Math.round(totalStock * 1000) / 1000, "fa-boxes-stacked", "emerald");
    setKPI(3, "Opening Value", state.canViewCost() ? totalValuation : "-", "fa-vault", "amber");
    setKPI(4, "Active Locations", uniqueLocations, "fa-store", "blue");
}

function filterAndRender() {
    const branchFilter = document.getElementById("os-branch-filter")?.value || "ALL";
    const shopCatFilter = document.getElementById("os-shop-cat-filter")?.value || "";
    const categoryFilter = document.getElementById("os-category-filter")?.value || "";
    const kw = (document.getElementById("os-search")?.value || "").trim().toLowerCase();

    currentFilteredItems = openingItems.filter(item => {
        if (branchFilter !== "ALL" && String(item.branch_id) !== String(branchFilter)) {
            return false;
        }
        if (shopCatFilter && String(item.shop_category || "").toLowerCase() !== shopCatFilter.toLowerCase()) {
            return false;
        }
        if (categoryFilter && String(item.category || "").trim() !== categoryFilter) {
            return false;
        }
        if (!kw) return true;

        const hay = [
            item.sku,
            item.barcode,
            item.item_name,
            item.category,
            item.pattern,
            item.color,
            item.size,
            item.branch_name,
            item.branch_code
        ].filter(Boolean).join(" ").toLowerCase();

        return hay.includes(kw);
    });

    updateKPIs(currentFilteredItems);
    pagination.reset();
    renderTable();
}

function renderTable() {
    const tbody = document.getElementById("os-table-body");
    if (!tbody) return;
    tbody.innerHTML = "";

    if (currentFilteredItems.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="16" class="p-16 text-center text-slate-400 text-xs font-bold">
                    <i class="fa-solid fa-clipboard-check text-3xl mb-3 opacity-30"></i>
                    <div>Opening Stock စာရင်း မရှိသေးပါ ("+ Add Opening Stock" သို့မဟုတ် "Import CSV" ဖြင့် ထည့်သွင်းပါ)</div>
                </td>
            </tr>
        `;
        pagination.renderControls("opening-stock-pagination");
        return;
    }

    const canViewCost = state.canViewCost();
    const pageItems = pagination.getPageItems(currentFilteredItems);
    const startIdx = (pagination.currentPage - 1) * pagination.pageSize;

    pageItems.forEach((item, idx) => {
        const tr = document.createElement("tr");
        tr.className = "hover:bg-slate-50 dark:hover:bg-slate-900/60 transition h-11 whitespace-nowrap";

        const isWh = isWarehouseObj(item);
        const shopLabel = `${isWh ? "🏭 " : ""}${item.branch_name || "Main Shop"}`;
        const shopCatBadge = item.shop_category === "yarn"
            ? `<span class="px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400 font-extrabold text-[11px]">ချည် (Yarn)</span>`
            : `<span class="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-extrabold text-[11px]">အထည် (Stock)</span>`;

        const costDisplay = canViewCost ? Number(item.cost_price || 0).toLocaleString() : "-";
        const hasCode = Boolean(item.barcode || item.sku);

        const btnList = [];

        if (hasCode) {
            btnList.push(`
                <button type="button" data-id="${item.item_id}" title="Code-128 Barcode စတစ်ကာ Print ထုတ်မည်" 
                    class="btn-barcode-os w-7 h-7 flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-slate-700 text-slate-700 hover:text-white dark:text-slate-300 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-xs active:scale-95">
                    <i class="fa-solid fa-barcode text-xs"></i>
                </button>
            `);
        }

        btnList.push(`
            <button type="button" data-id="${item.item_id}" title="Opening အချက်အလက် ပြင်ဆင်မည်" 
                class="btn-edit-os w-7 h-7 flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-blue-600 text-blue-600 hover:text-white dark:text-blue-400 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-xs active:scale-95">
                <i class="fa-solid fa-pen-to-square text-xs"></i>
            </button>
            <button type="button" data-id="${item.item_id}" title="Opening မှတ်တမ်း ဖျက်သိမ်းမည် (စတော့ပြန်နုတ်မည်)" 
                class="btn-delete-os w-7 h-7 flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-rose-600 text-rose-500 hover:text-white dark:text-rose-400 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-xs active:scale-95">
                <i class="fa-solid fa-trash-can text-xs"></i>
            </button>
        `);

        tr.innerHTML = `
            <td class="py-2 px-3 text-center font-mono text-xs text-slate-400 w-12">${startIdx + idx + 1}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-semibold text-slate-600 dark:text-slate-400 w-28">${ui.escapeHtml(item.as_of_date || "-")}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-bold text-teal-600 dark:text-teal-400 w-28 truncate" title="${ui.escapeHtml(item.sku || "-")}">${ui.escapeHtml(item.sku || "-")}</td>
            <td class="py-2 px-3 text-left font-mono text-xs text-slate-500 w-28 truncate" title="${ui.escapeHtml(item.barcode || item.sku || "-")}">${ui.escapeHtml(item.barcode || item.sku || "-")}</td>
            <td class="py-2 px-3 text-center w-28">${shopCatBadge}</td>
            <td class="py-2 px-4 text-left text-xs font-bold text-slate-700 dark:text-slate-300 w-32 truncate" title="${ui.escapeHtml(item.category || "-")}">${ui.escapeHtml(item.category || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-extrabold text-slate-900 dark:text-white min-w-[180px] truncate" title="${ui.escapeHtml(item.item_name || "-")}">${ui.escapeHtml(item.item_name || "-")}</td>
            <td class="py-2 px-3 text-left text-xs font-semibold text-slate-600 dark:text-slate-400 w-24 truncate" title="${ui.escapeHtml(item.pattern || "-")}">${ui.escapeHtml(item.pattern || "-")}</td>
            <td class="py-2 px-3 text-left text-xs font-semibold text-slate-600 dark:text-slate-400 w-24 truncate" title="${ui.escapeHtml(item.color || "-")}">${ui.escapeHtml(item.color || "-")}</td>
            <td class="py-2 px-3 text-center font-mono text-xs font-bold text-slate-600 dark:text-slate-300 w-20">${ui.escapeHtml(item.size || "ထည်")}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-slate-700 dark:text-slate-300 w-28">${costDisplay}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-blue-600 dark:text-blue-400 w-28">${Number(item.wholesale_price || 0).toLocaleString()}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400 w-28">${Number(item.retail_price || 0).toLocaleString()}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-black text-emerald-600 dark:text-emerald-400 w-32">
                ${Number(item.opening_qty || 0).toLocaleString()}
            </td>
            <td class="py-2 px-4 text-left text-xs font-bold ${isWh ? "text-sky-600 dark:text-sky-400" : "text-slate-800 dark:text-slate-200"} w-40 truncate" title="${ui.escapeHtml(shopLabel)}">
                ${ui.escapeHtml(shopLabel)}
            </td>
            <td class="py-2 px-3 text-center sticky right-0 z-10 w-32">
                <div class="flex items-center justify-center gap-1">${btnList.join("")}</div>
            </td>
        `;

        tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".btn-barcode-os").forEach(btn => {
        btn.onclick = () => {
            const item = openingItems.find(i => Number(i.item_id) === Number(btn.dataset.id));
            if (item) ui.printBarcodeLabel(item);
        };
    });

    tbody.querySelectorAll(".btn-edit-os").forEach(btn => {
        btn.onclick = () => {
            const item = openingItems.find(i => Number(i.item_id) === Number(btn.dataset.id));
            if (item) openEntryModal(item);
        };
    });

    tbody.querySelectorAll(".btn-delete-os").forEach(btn => {
        btn.onclick = () => deleteOpeningItem(Number(btn.dataset.id));
    });

    pagination.renderControls("opening-stock-pagination");
}

// =============================================================================
// MODAL 1: ADD / EDIT OPENING STOCK ENTRY
// =============================================================================
function openEntryModal(itemToEdit = null) {
    const modal = document.getElementById("opening-entry-modal");
    const title = document.getElementById("opening-modal-title");
    const form = document.getElementById("opening-entry-form");
    const autoWrap = document.getElementById("oe-existing-prod-wrap");

    form?.reset();
    clearAutocompleteSelection();

    const isEdit = Boolean(itemToEdit);

    if (isEdit) {
        if (title) title.innerHTML = `<span>Opening Stock အချက်အလက် ပြင်ဆင်မည် (Item #${itemToEdit.item_id})</span>`;
        autoWrap?.classList.add("hidden");

        document.getElementById("oe-item-id").value = itemToEdit.item_id;
        document.getElementById("oe-product-id").value = itemToEdit.product_id;
        document.getElementById("oe-branch-id").value = itemToEdit.branch_id;
        document.getElementById("oe-branch-id").disabled = true;
        document.getElementById("oe-shop-category").value = itemToEdit.shop_category || "stock";
        document.getElementById("oe-date").value = itemToEdit.as_of_date || getLocalTodayDate();

        document.getElementById("oe-category").value = itemToEdit.category || "";
        document.getElementById("oe-item-name").value = itemToEdit.item_name || "";
        document.getElementById("oe-pattern").value = itemToEdit.pattern || "";
        document.getElementById("oe-color").value = itemToEdit.color || "";
        setSelectUnitValue(itemToEdit.size || (itemToEdit.shop_category === "yarn" ? "ပေါင်" : "ထည်"));
        document.getElementById("oe-cost-price").value = itemToEdit.cost_price || 0;
        document.getElementById("oe-wholesale-price").value = itemToEdit.wholesale_price || 0;
        document.getElementById("oe-retail-price").value = itemToEdit.retail_price || 0;
        document.getElementById("oe-opening-qty").value = itemToEdit.opening_qty || 1;

        const skuInput = document.getElementById("oe-sku");
        const barcodeInput = document.getElementById("oe-barcode");
        if (skuInput) {
            skuInput.value = itemToEdit.sku || "";
            skuInput.readOnly = true;
            skuInput.classList.add("opacity-60", "cursor-not-allowed");
        }
        if (barcodeInput) {
            barcodeInput.value = itemToEdit.barcode || "";
            barcodeInput.readOnly = true;
            barcodeInput.classList.add("opacity-60", "cursor-not-allowed");
        }
    } else {
        if (title) title.innerHTML = `<span>ကနဦးစတော့ စာရင်းသွင်းမည် (Add Opening Stock)</span>`;
        autoWrap?.classList.remove("hidden");

        document.getElementById("oe-item-id").value = "";
        document.getElementById("oe-product-id").value = "";
        document.getElementById("oe-branch-id").disabled = false;

        const activeBranch = state.getBranchId();
        if (activeBranch !== "ALL") {
            document.getElementById("oe-branch-id").value = String(activeBranch);
        }

        const defaultShopCat = "stock";
        document.getElementById("oe-shop-category").value = defaultShopCat;
        document.getElementById("oe-date").value = getLocalTodayDate();
        setSelectUnitValue(defaultShopCat === "yarn" ? "ပေါင်" : "ထည်");
        document.getElementById("oe-cost-price").value = 0;
        document.getElementById("oe-wholesale-price").value = 0;
        document.getElementById("oe-retail-price").value = 0;
        document.getElementById("oe-opening-qty").value = "";

        const skuInput = document.getElementById("oe-sku");
        const barcodeInput = document.getElementById("oe-barcode");
        if (skuInput) {
            skuInput.value = "";
            skuInput.readOnly = false;
            skuInput.classList.remove("opacity-60", "cursor-not-allowed");
        }
        if (barcodeInput) {
            barcodeInput.value = "";
            barcodeInput.readOnly = false;
            barcodeInput.classList.remove("opacity-60", "cursor-not-allowed");
        }
    }

    modal?.classList.remove("hidden");
    if (!isEdit) {
        document.getElementById("oe-prod-autocomplete")?.focus();
    } else {
        document.getElementById("oe-opening-qty")?.focus();
    }
}

function closeEntryModal() {
    document.getElementById("opening-entry-modal")?.classList.add("hidden");
    clearAutocompleteSelection();
}

function renderAutocompleteSuggestions() {
    const input = document.getElementById("oe-prod-autocomplete");
    const list = document.getElementById("oe-autocomplete-list");
    const clearBtn = document.getElementById("btn-clear-oe-autocomplete");
    if (!input || !list) return;

    const kw = input.value.trim().toLowerCase();
    if (kw) clearBtn?.classList.remove("hidden");
    else clearBtn?.classList.add("hidden");

    if (!kw) {
        list.classList.add("hidden");
        return;
    }

    const matches = existingProductsCatalog.filter(p => {
        const hay = `${p.sku || ""} ${p.barcode || ""} ${p.item_name || ""} ${p.category || ""} ${p.color || ""}`.toLowerCase();
        return hay.includes(kw);
    }).slice(0, 15);

    list.innerHTML = "";

    if (matches.length === 0) {
        list.innerHTML = `<div class="p-3 text-center text-xs text-slate-400 font-bold">ရှိပြီးသား ပစ္စည်း မတွေ့ပါ (အောက်တွင် ပစ္စည်းအသစ်အဖြစ် ရိုက်ထည့်နိုင်ပါသည်)</div>`;
    } else {
        matches.forEach(p => {
            const row = document.createElement("div");
            row.className = "p-2.5 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer flex items-center justify-between text-xs transition";
            row.innerHTML = `
                <div>
                    <div class="font-extrabold text-slate-900 dark:text-white">${ui.escapeHtml(p.item_name)}</div>
                    <div class="text-[11px] text-slate-400 font-mono">
                        ${ui.escapeHtml(p.sku || "-")} • <span class="text-teal-500 font-bold">${ui.escapeHtml(p.category)}</span> ${p.color ? `• ${ui.escapeHtml(p.color)}` : ""} (${ui.escapeHtml(p.size || "ထည်")})
                    </div>
                </div>
                <div class="text-right font-mono text-[11px]">
                    <span class="text-emerald-500 font-bold">${Number(p.retail_price || 0).toLocaleString()} Ks</span>
                </div>
            `;
            row.onclick = () => selectAutocompleteProduct(p);
            list.appendChild(row);
        });
    }

    list.classList.remove("hidden");
}

function selectAutocompleteProduct(p) {
    document.getElementById("oe-product-id").value = p.id;
    document.getElementById("oe-prod-autocomplete").value = `${p.item_name} (${p.sku || "-"})`;
    document.getElementById("oe-autocomplete-list")?.classList.add("hidden");
    document.getElementById("btn-clear-oe-autocomplete")?.classList.remove("hidden");

    const shopCat = p.shop_category || (String(p.category || "").includes("ချည်") ? "yarn" : "stock");
    document.getElementById("oe-shop-category").value = shopCat;
    document.getElementById("oe-category").value = p.category || "";
    document.getElementById("oe-item-name").value = p.item_name || "";
    document.getElementById("oe-pattern").value = p.pattern || "";
    document.getElementById("oe-color").value = p.color || "";
    setSelectUnitValue(p.size || (shopCat === "yarn" ? "ပေါင်" : "ထည်"));
    document.getElementById("oe-cost-price").value = p.cost_price || 0;
    document.getElementById("oe-wholesale-price").value = p.wholesale_price || 0;
    document.getElementById("oe-retail-price").value = p.retail_price || 0;
    document.getElementById("oe-sku").value = p.sku || "";
    document.getElementById("oe-barcode").value = p.barcode || "";

    document.getElementById("oe-opening-qty")?.focus();
}

function clearAutocompleteSelection() {
    const autoInp = document.getElementById("oe-prod-autocomplete");
    const pidInp = document.getElementById("oe-product-id");
    const clearBtn = document.getElementById("btn-clear-oe-autocomplete");
    const list = document.getElementById("oe-autocomplete-list");

    if (autoInp) autoInp.value = "";
    if (pidInp) pidInp.value = "";
    clearBtn?.classList.add("hidden");
    list?.classList.add("hidden");
}

async function submitEntryForm(e) {
    e.preventDefault();
    const btn = document.getElementById("btn-submit-opening-entry");

    const itemId = document.getElementById("oe-item-id")?.value;
    const branchId = Number(document.getElementById("oe-branch-id")?.value);
    const shopCategory = document.getElementById("oe-shop-category")?.value || "stock";
    const asOfDate = document.getElementById("oe-date")?.value || getLocalTodayDate();

    const productId = Number(document.getElementById("oe-product-id")?.value || 0);
    const category = document.getElementById("oe-category")?.value.trim();
    const itemName = document.getElementById("oe-item-name")?.value.trim();
    const pattern = document.getElementById("oe-pattern")?.value.trim() || null;
    const color = document.getElementById("oe-color")?.value.trim() || null;
    const size = document.getElementById("oe-size")?.value.trim() || (shopCategory === "yarn" ? "ပေါင်" : "ထည်");

    const costPrice = parseAnyNumber(document.getElementById("oe-cost-price")?.value, true);
    const wholesalePrice = parseAnyNumber(document.getElementById("oe-wholesale-price")?.value, true);
    const retailPrice = parseAnyNumber(document.getElementById("oe-retail-price")?.value, true);
    const openingQty = parseAnyNumber(document.getElementById("oe-opening-qty")?.value, false);

    const sku = document.getElementById("oe-sku")?.value.trim() || null;
    const barcode = document.getElementById("oe-barcode")?.value.trim() || null;

    if (!branchId || !category || !itemName || openingQty <= 0) {
        return ui.toast.warning("ဆိုင်ခွဲ၊ ပစ္စည်းအမျိုးအစား၊ အမည်နှင့် ကနဦးအရေအတွက် (> 0) ပြည့်စုံစွာ ဖြည့်သွင်းပါ");
    }

    if (btn) btn.disabled = true;

    try {
        if (itemId) {
            await api.put(`/opening-stock/item/${itemId}`, {
                opening_qty: openingQty,
                as_of_date: asOfDate,
                shop_category: shopCategory,
                category,
                item_name: itemName,
                pattern,
                color,
                size,
                cost_price: costPrice,
                wholesale_price: wholesalePrice,
                retail_price: retailPrice
            });
            ui.toast.success("Opening Stock မှတ်တမ်း ပြင်ဆင်ပြီးပါပြီ");
        } else {
            await api.post("/opening-stock/entry", {
                branch_id: branchId,
                as_of_date: asOfDate,
                product_id: productId || null,
                shop_category: shopCategory,
                category,
                item_name: itemName,
                pattern,
                color,
                size,
                cost_price: costPrice,
                wholesale_price: wholesalePrice,
                retail_price: retailPrice,
                opening_qty: openingQty,
                sku,
                barcode
            });
            ui.toast.success("ကနဦးစတော့ အောင်မြင်စွာ ပေါင်းထည့်သိမ်းဆည်းပြီးပါပြီ");
        }

        closeEntryModal();
        await loadExistingCatalog();
        await loadOpeningStockList();
    } catch (err) {
        ui.toast.error("သိမ်းဆည်း၍မရပါ: " + err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function deleteOpeningItem(itemId) {
    const item = openingItems.find(i => Number(i.item_id) === itemId);
    const nameStr = item ? `"${item.item_name}" (${item.opening_qty} ${item.size || "ထည်"})` : `#${itemId}`;

    const confirmed = await ui.confirm(
        `Opening Stock မှတ်တမ်း ${nameStr} အား အမှန်တကယ် ဖျက်သိမ်းမည်မှာ သေချာပါသလား?\n(စတော့လက်ကျန်နှင့် Movement Ledger မှ ချက်ချင်း ပြန်လည်နုတ်ယူပါမည်)`,
        "error"
    );
    if (!confirmed) return;

    try {
        const res = await api.delete(`/opening-stock/item/${itemId}`);
        ui.toast.success(res?.data?.message || "Opening Stock မှတ်တမ်း ဖျက်သိမ်းပြီးပါပြီ");
        await loadExistingCatalog();
        await loadOpeningStockList();
    } catch (err) {
        ui.toast.error("ဖျက်၍မရပါ: " + err.message);
    }
}

// =============================================================================
// MODAL 2: CSV BULK IMPORT & TEMPLATE DOWNLOAD
// =============================================================================
function openImportModal() {
    parsedImportRows = [];
    document.getElementById("os-file-input").value = "";
    document.getElementById("os-selected-file-label").textContent = ".csv format သာ လက်ခံပါသည်";
    document.getElementById("os-preview-box")?.classList.add("hidden");
    document.getElementById("btn-start-import-csv").disabled = true;

    document.getElementById("os-import-default-date").value = getLocalTodayDate();
    const activeBranch = state.getBranchId();
    if (activeBranch !== "ALL") {
        document.getElementById("os-import-default-branch").value = String(activeBranch);
    }

    document.getElementById("opening-import-modal")?.classList.remove("hidden");
}

function closeImportModal() {
    document.getElementById("opening-import-modal")?.classList.add("hidden");
    parsedImportRows = [];
}

function processSelectedCsvFile(file) {
    if (!file || !file.name.toLowerCase().endsWith(".csv")) {
        return ui.toast.warning("ကျေးဇူးပြု၍ .csv ဖိုင်ကိုသာ ရွေးချယ်ပေးပါ");
    }

    document.getElementById("os-selected-file-label").textContent = `ရွေးချယ်ထားသော ဖိုင်: ${file.name} (${Math.round(file.size / 1024)} KB)`;

    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const text = e.target.result;
            const lines = String(text || "").split(/\r?\n/).filter(line => line.trim() !== "");
            if (lines.length <= 1) {
                return ui.toast.warning("CSV ဖိုင်ထဲတွင် အချက်အလက် မရှိပါ");
            }

            const headerCols = parseCsvLine(lines[0]).map(h => h.toUpperCase());
            const rows = [];

            for (let i = 1; i < lines.length; i++) {
                const cols = parseCsvLine(lines[i]);
                if (cols.length < 4) continue;

                const is16Col = headerCols.includes("SHOP CATEGORY") || headerCols.includes("CURRENT STOCK") || headerCols.includes("OPENING QTY");

                if (is16Col) {
                    const rowObj = {
                        as_of_date: cols[1] || null,
                        sku: cols[2] || null,
                        barcode: cols[3] || null,
                        shop_category: cols[4] || "stock",
                        category: cols[5] || "အထွေထွေ",
                        item_name: cols[6] || "",
                        pattern: cols[7] || null,
                        color: cols[8] || null,
                        size: cols[9] || "ထည်",
                        cost_price: parseAnyNumber(cols[10], true),
                        wholesale_price: parseAnyNumber(cols[11], true),
                        retail_price: parseAnyNumber(cols[12], true),
                        opening_qty: parseAnyNumber(cols[13], false),
                        shop_name: cols[14] || null
                    };
                    if (rowObj.item_name && rowObj.opening_qty > 0) rows.push(rowObj);
                } else {
                    const rowObj = {
                        sku: cols[0] || null,
                        barcode: cols[1] || null,
                        category: cols[2] || "အထွေထွေ",
                        item_name: cols[3] || "",
                        pattern: cols[4] || null,
                        color: cols[5] || null,
                        size: cols[6] || "ထည်",
                        cost_price: parseAnyNumber(cols[7], true),
                        retail_price: parseAnyNumber(cols[8], true),
                        wholesale_price: parseAnyNumber(cols[9] || cols[8], true),
                        opening_qty: parseAnyNumber(cols[10] || cols[13] || 1, false),
                        shop_name: cols[11] || cols[14] || null
                    };
                    if (rowObj.item_name && rowObj.opening_qty > 0) rows.push(rowObj);
                }
            }

            parsedImportRows = rows;
            const previewBox = document.getElementById("os-preview-box");
            const previewCount = document.getElementById("os-preview-count");
            const startBtn = document.getElementById("btn-start-import-csv");

            if (rows.length > 0) {
                previewBox?.classList.remove("hidden");
                if (previewCount) previewCount.textContent = rows.length;
                if (startBtn) startBtn.disabled = false;
            } else {
                previewBox?.classList.add("hidden");
                if (startBtn) startBtn.disabled = true;
                ui.toast.warning("ဖတ်ရှုနိုင်သော Opening Stock အချက်အလက် မတွေ့ရှိပါ");
            }
        } catch (err) {
            ui.toast.error("CSV ဖိုင် ဖတ်ရှု၍ မရပါ: " + err.message);
        }
    };
    reader.readAsText(file);
}

async function submitBulkImport() {
    if (parsedImportRows.length === 0) {
        return ui.toast.warning("သွင်းယူရန် အချက်အလက် မရှိပါ");
    }

    const defaultBranchId = Number(document.getElementById("os-import-default-branch")?.value || 1);
    const defaultDate = document.getElementById("os-import-default-date")?.value || getLocalTodayDate();
    const btn = document.getElementById("btn-start-import-csv");

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i> သွင်းယူနေပါသည်...`;
    }

    try {
        const res = await api.post("/opening-stock/bulk", {
            items: parsedImportRows,
            default_branch_id: defaultBranchId,
            as_of_date: defaultDate
        });

        const data = res?.data || res;
        ui.toast.success(data?.message || `Opening Stock (${parsedImportRows.length}) မျိုး အောင်မြင်စွာ သွင်းယူပြီးပါပြီ`);

        closeImportModal();
        await loadExistingCatalog();
        await loadOpeningStockList();
    } catch (err) {
        ui.toast.error("CSV သွင်းယူမှု မအောင်မြင်ပါ: " + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-upload"></i> <span>CSV စတင် သွင်းယူမည်</span>`;
        }
    }
}

function downloadCsvTemplate() {
    const header = "NO,DATE,SKU,BARCODE,SHOP CATEGORY,CATEGORY,ITEM NAME,PATTERN,COLOR,UNIT,COST PRICE,WHOLESALE,RETAIL,OPENING QTY,SHOP NAME\n";
    const sampleRows = [
        "1,2026-11-28,,,Stock,ပုဆိုး,မန္တလေးပိုးပုဆိုး,အကွက်,နက်ပြာ,ထည်,25000,32000,35000,20,Main Warehouse",
        "2,2026-11-28,,,Stock,ပိုးပိတ်စ,ရွှေချည်ထိုး ပိုးပိတ်စ,ရွှေပန်း,ရွှေဝါ,ကိုက်,35000,45000,50000,60,Main Warehouse",
        "3,2026-11-28,,,Stock,ဝမ်းဆက်,မန္တလေးပိုးချိတ် ဝမ်းဆက်,ချိတ်အဆင်,ပန်းရောင်,စုံ,45000,55000,60000,15,Shop 1",
        "4,2026-11-28,,,Stock,အင်္ကျီ,ပိုးအင်္ကျီ ရင်ဖုံး,,အဖြူ,ခု,18000,22000,25000,30,Shop 2",
        "5,2026-11-28,,,Yarn,ချည်,ပိုးချည် 2/80,,ရွှေဝါ,ပေါင်,21000,25000,28000,40,Main Warehouse",
        "6,2026-11-28,,,Yarn,ချည်,ရွှေချည်လိပ်,,ရွှေရောင်,လိပ်,8000,10000,12000,50,Main Warehouse",
        "7,2026-11-28,,,Yarn,ချည်,ငွေချည်နု,,ငွေရောင်,အောင်စ,4500,6000,7000,80,Main Warehouse",
        "8,2026-11-28,,,Yarn,ချည်,ဝါချည်ခင်,,အနီ,ခင်,3500,4500,5000,100,Main Warehouse"
    ].join("\n");

    const content = header + sampleRows + "\n";
    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), content], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Opening_Stock_Template_${getLocalTodayDate()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

function exportOpeningCsv() {
    const list = currentFilteredItems.length > 0 ? currentFilteredItems : openingItems;
    if (list.length === 0) {
        return ui.toast.warning("ထုတ်ယူရန် Opening Stock စာရင်း မရှိပါ");
    }

    const canViewCost = state.canViewCost();
    let csv = "NO,DATE,SKU,BARCODE,SHOP CATEGORY,CATEGORY,ITEM NAME,PATTERN,COLOR,UNIT,COST PRICE,WHOLESALE,RETAIL,OPENING QTY,SHOP NAME\n";

    list.forEach((item, idx) => {
        const row = [
            idx + 1,
            ui.escapeCsv(item.as_of_date),
            ui.escapeCsv(item.sku),
            ui.escapeCsv(item.barcode),
            ui.escapeCsv(item.shop_category === "yarn" ? "Yarn" : "Stock"),
            ui.escapeCsv(item.category),
            ui.escapeCsv(item.item_name),
            ui.escapeCsv(item.pattern),
            ui.escapeCsv(item.color),
            ui.escapeCsv(item.size || "ထည်"),
            canViewCost ? (item.cost_price || 0) : 0,
            item.wholesale_price || 0,
            item.retail_price || 0,
            item.opening_qty || 0,
            ui.escapeCsv(item.branch_name)
        ];
        csv += row.join(",") + "\n";
    });

    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Opening_Stock_Export_${getLocalTodayDate()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}
