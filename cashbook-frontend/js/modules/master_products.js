// =============================================================================
// FILE: cashbook-frontend/js/modules/master_products.js
// CENTRAL PRODUCT MASTER CATALOG MODULE (GLOBAL ACROSS ALL BRANCHES)
// Version: 4.3.0 (Shop Category Stock/Yarn Split, Auto Code-128 & Barcode Print)
// =============================================================================

import { api } from "../core/api.js";
import { state } from "../core/state.js";
import { ui } from "../core/ui.js";
import { PaginationController } from "../core/pagination.js";
import { setKPI, getLocalTodayDate } from "../app.js";

let masterProducts = [];
let currentFilteredMaster = [];

const pagination = new PaginationController({
    pageSize: 15,
    onPageChange: () => renderMasterTable()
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

export async function initMasterProducts() {
    if (!state.canManageCatalog()) {
        ui.toast.error("ဤစာမျက်နှာကို Admin နှင့် Finance သာ အသုံးပြုခွင့်ရှိပါသည်။");
        return;
    }
    bindEvents();
    await loadMasterProducts();
}

function bindEvents() {
    document.getElementById("master-search")?.addEventListener("input", filterAndRenderMaster);
    document.getElementById("master-category-filter")?.addEventListener("change", filterAndRenderMaster);
    document.getElementById("master-shop-cat-filter")?.addEventListener("change", filterAndRenderMaster);

    document.getElementById("btn-export-master-csv")?.addEventListener("click", exportMasterProductsToCSV);
    document.getElementById("btn-import-master-csv")?.addEventListener("click", triggerImportMaster);

    const refreshBtn = document.getElementById("btn-refresh-master");
    if (refreshBtn) {
        refreshBtn.addEventListener("click", async () => {
            const icon = refreshBtn.querySelector("i");
            icon?.classList.add("fa-spin");
            await loadMasterProducts();
            setTimeout(() => icon?.classList.remove("fa-spin"), 400);
            ui.toast.info("ဗဟိုစာရင်းများ အသစ်ပြန်လည်ဆွဲယူပြီးပါပြီ");
        });
    }

    document.getElementById("btn-add-master-product")?.addEventListener("click", () => openMasterModal(null));
    document.getElementById("btn-close-master-modal")?.addEventListener("click", () => {
        document.getElementById("master-product-modal")?.classList.add("hidden");
    });
    document.getElementById("master-product-form")?.addEventListener("submit", submitMasterProduct);

    document.getElementById("master-prod-shop-category")?.addEventListener("change", (e) => {
        const val = e.target.value;
        const sizeInput = document.getElementById("master-prod-size");
        if (sizeInput && (!sizeInput.value || sizeInput.value === "ထည်" || sizeInput.value === "ပေါင်")) {
            sizeInput.value = val === "yarn" ? "ပေါင်" : "ထည်";
        }
    });
}

async function loadMasterProducts() {
    const tbody = document.getElementById("master-table-body");
    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="12" class="p-16 text-center text-slate-400"><i class="fa-solid fa-boxes-packing fa-spin text-2xl mb-3 text-blue-500"></i><div class="font-bold text-xs">ဗဟိုကုန်ပစ္စည်းစာရင်း ဆွဲယူနေပါသည်...</div></td></tr>`;
    }

    try {
        const res = await api.get("/products", { branch_id: "ALL" });
        masterProducts = (res.data || []).map(p => {
            const stockVal = Number(p.current_stock ?? p.quantity ?? p.stock ?? 0);
            return {
                ...p,
                shop_category: p.shop_category || (String(p.category || "").includes("ချည်") ? "yarn" : "stock"),
                current_stock: stockVal,
                quantity: stockVal
            };
        });
        currentFilteredMaster = [...masterProducts];

        populateCategoryFilter();
        updateMasterKPIs();
        filterAndRenderMaster();
    } catch (err) {
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="12" class="p-12 text-center text-rose-500 font-bold text-xs">ဗဟိုစာရင်း ရယူ၍မရပါ (${ui.escapeHtml(err.message)})</td></tr>`;
        }
    }
}

function updateMasterKPIs() {
    const totalItems = masterProducts.length;
    const uniqueCats = new Set(masterProducts.map(p => p.category).filter(Boolean)).size;
    const totalAllStock = masterProducts.reduce((sum, p) => sum + Number(p.current_stock || p.quantity || 0), 0);
    const totalValuation = state.canViewCost()
        ? masterProducts.reduce((sum, p) => sum + Math.round(Number(p.current_stock || p.quantity || 0) * Number(p.cost_price || 0)), 0)
        : 0;

    setKPI(1, "Master Items", totalItems, "fa-boxes-packing", "blue");
    setKPI(2, "Categories", uniqueCats, "fa-layer-group", "purple");
    setKPI(3, "All-Branch Stock", totalAllStock, "fa-cubes", "emerald");
    setKPI(4, "Total Valuation", state.canViewCost() ? totalValuation : "-", "fa-vault", "amber");
}

function populateCategoryFilter() {
    const select = document.getElementById("master-category-filter");
    if (!select) return;
    const currentVal = select.value;
    const cats = [...new Set(masterProducts.map(p => p.category).filter(Boolean))];

    select.innerHTML = `<option value="">အမျိုးအစား အားလုံး (${masterProducts.length})</option>`;
    cats.forEach(c => {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        select.appendChild(opt);
    });
    if (cats.includes(currentVal)) select.value = currentVal;
}

function filterAndRenderMaster() {
    const kw = (document.getElementById("master-search")?.value || "").trim().toLowerCase();
    const cat = document.getElementById("master-category-filter")?.value || "";
    const shopCat = document.getElementById("master-shop-cat-filter")?.value || "";

    currentFilteredMaster = masterProducts.filter(p => {
        if (cat && p.category !== cat) return false;
        if (shopCat && String(p.shop_category || "").toLowerCase() !== shopCat.toLowerCase()) return false;
        if (!kw) return true;
        const hay = `${p.sku || ""} ${p.barcode || ""} ${p.category || ""} ${p.item_name || ""} ${p.pattern || ""} ${p.color || ""}`.toLowerCase();
        return hay.includes(kw);
    });

    pagination.reset();
    renderMasterTable();
}

function renderMasterTable() {
    const tbody = document.getElementById("master-table-body");
    if (!tbody) return;
    tbody.innerHTML = "";

    if (currentFilteredMaster.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="12" class="p-16 text-center text-slate-400 text-xs font-bold">
                    <i class="fa-solid fa-boxes-packing text-3xl mb-3 opacity-30"></i>
                    <div>ဗဟိုကုန်ပစ္စည်းစာရင်း မတွေ့ရှိပါ</div>
                </td>
            </tr>
        `;
        pagination.renderControls("master-products-pagination");
        return;
    }

    const pageItems = pagination.getPageItems(currentFilteredMaster);
    const startIdx = (pagination.currentPage - 1) * pagination.pageSize;

    pageItems.forEach((item, idx) => {
        const tr = document.createElement("tr");
        tr.className = "hover:bg-slate-50 dark:hover:bg-slate-900/60 transition h-11 whitespace-nowrap";

        const stock = Number(item.current_stock || item.quantity || 0);
        const unit = item.size || "ထည်";
        const safeId = ui.escapeHtml(item.id);
        const hasCode = Boolean(item.barcode || item.sku);

        const shopCatBadge = item.shop_category === "yarn"
            ? `<span class="px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400 font-extrabold text-[11px]">ချည် (Yarn)</span>`
            : `<span class="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-extrabold text-[11px]">အထည် (Stock)</span>`;

        tr.innerHTML = `
            <td class="py-2 px-3 text-center font-mono text-xs text-slate-400 w-12">${startIdx + idx + 1}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-semibold text-slate-600 dark:text-slate-400 w-28 truncate" title="${ui.escapeHtml(item.barcode || item.sku || "-")}">${ui.escapeHtml(item.barcode || item.sku || "-")}</td>
            <td class="py-2 px-3 text-center w-28">${shopCatBadge}</td>
            <td class="py-2 px-4 text-left text-xs font-bold text-slate-700 dark:text-slate-300 w-32 truncate" title="${ui.escapeHtml(item.category || "-")}">${ui.escapeHtml(item.category || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-extrabold text-slate-900 dark:text-slate-100 min-w-[180px] truncate" title="${ui.escapeHtml(item.item_name || "-")}">${ui.escapeHtml(item.item_name || "-")}</td>
            <td class="py-2 px-3 text-center font-mono text-xs font-bold text-slate-600 dark:text-slate-400 w-20">${ui.escapeHtml(unit)}</td>
            <td class="py-2 px-3 text-left text-xs font-semibold text-slate-600 dark:text-slate-400 w-24 truncate" title="${ui.escapeHtml(item.color || "-")}">${ui.escapeHtml(item.color || "-")}</td>
            <td class="py-2 px-4 text-center font-mono font-black text-sm text-blue-600 dark:text-blue-400 w-28">
                ${stock.toLocaleString()}
            </td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-slate-700 dark:text-slate-300 w-28">${Number(item.cost_price || 0).toLocaleString()}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-blue-600 dark:text-blue-400 w-28">${Number(item.wholesale_price || 0).toLocaleString()}</td>
            <td class="py-2 px-4 text-right font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400 w-28">${Number(item.retail_price || 0).toLocaleString()}</td>
            <td class="py-2 px-3 text-center sticky right-0 z-10 w-32">
                <div class="flex items-center justify-center gap-1">
                    ${hasCode ? `
                        <button type="button" data-id="${safeId}" title="Code-128 Barcode စတစ်ကာ Print ထုတ်မည်" class="btn-barcode-master w-7 h-7 inline-flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-slate-700 text-slate-700 hover:text-white dark:text-slate-300 rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-sm active:scale-95">
                            <i class="fa-solid fa-barcode text-xs"></i>
                        </button>
                    ` : ""}
                    <button type="button" data-id="${safeId}" title="ပြင်ဆင်မည်" class="btn-edit-master w-7 h-7 inline-flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-blue-600 dark:hover:bg-blue-600 text-blue-600 hover:text-white dark:text-blue-400 dark:hover:text-white rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-sm active:scale-95">
                        <i class="fa-solid fa-pen-to-square text-xs"></i>
                    </button>
                    <button type="button" data-id="${safeId}" title="စာရင်းမှ ပိတ်သိမ်းမည် (Soft Delete)" class="btn-delete-master w-7 h-7 inline-flex items-center justify-center bg-slate-100 dark:bg-slate-800 hover:bg-rose-600 dark:hover:bg-rose-600 text-rose-500 hover:text-white dark:text-rose-400 dark:hover:text-white rounded-lg border border-slate-200 dark:border-slate-700/80 transition cursor-pointer shadow-sm active:scale-95">
                        <i class="fa-solid fa-trash-can text-xs"></i>
                    </button>
                </div>
            </td>
        `;
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".btn-barcode-master").forEach(btn => {
        btn.onclick = () => {
            const prod = masterProducts.find(p => p.id === Number(btn.dataset.id));
            if (prod) ui.printBarcodeLabel(prod);
        };
    });

    tbody.querySelectorAll(".btn-edit-master").forEach(btn => {
        btn.onclick = () => {
            const prod = masterProducts.find(p => p.id === Number(btn.dataset.id));
            if (prod) openMasterModal(prod);
        };
    });

    tbody.querySelectorAll(".btn-delete-master").forEach(btn => {
        btn.onclick = () => {
            deleteMasterProduct(Number(btn.dataset.id));
        };
    });

    pagination.renderControls("master-products-pagination");
}

function safeSetValue(id, value) {
    const el = document.getElementById(id);
    if (el) el.value = value;
}

function openMasterModal(prod = null) {
    const modal = document.getElementById("master-product-modal");
    const title = document.getElementById("master-modal-title");
    const btnText = document.getElementById("master-modal-btn-text");

    document.getElementById("master-product-form")?.reset();

    if (prod) {
        if (title) title.textContent = "ဗဟိုကုန်ပစ္စည်း Master အချက်အလက်နှင့် ဈေးနှုန်း ပြင်ဆင်မည်";
        if (btnText) btnText.textContent = "ပြင်ဆင်ချက် သိမ်းဆည်းမည်";

        safeSetValue("master-prod-id", prod.id);
        safeSetValue("master-prod-shop-category", prod.shop_category || "stock");
        safeSetValue("master-prod-sku", prod.sku || "");
        safeSetValue("master-prod-barcode", prod.barcode || "");
        safeSetValue("master-prod-category", prod.category || "");
        safeSetValue("master-prod-name", prod.item_name || "");
        safeSetValue("master-prod-pattern", prod.pattern || "");
        safeSetValue("master-prod-color", prod.color || "");
        const unitVal = prod.size || (prod.shop_category === "yarn" ? "ပေါင်" : "ထည်");
        const sizeSel = document.getElementById("master-prod-size");
        if (sizeSel && sizeSel.tagName === "SELECT" && !Array.from(sizeSel.options).some(o => o.value === unitVal)) {
            sizeSel.add(new Option(unitVal, unitVal));
        }
        safeSetValue("master-prod-size", unitVal);
        safeSetValue("master-prod-cost", prod.cost_price || 0);
        safeSetValue("master-prod-retail", prod.retail_price || 0);
        safeSetValue("master-prod-wholesale", prod.wholesale_price || 0);
        safeSetValue("master-prod-alert-qty", prod.alert_quantity ?? 5);
    } else {
        if (title) title.textContent = "ဗဟိုကုန်ပစ္စည်း Master အသစ် ဖန်တီးမည်";
        if (btnText) btnText.textContent = "ဗဟိုစာရင်းသို့ သိမ်းဆည်းမည်";

        safeSetValue("master-prod-id", "");
        safeSetValue("master-prod-shop-category", "stock");
        safeSetValue("master-prod-size", "ထည်");
        safeSetValue("master-prod-cost", 0);
        safeSetValue("master-prod-retail", 0);
        safeSetValue("master-prod-wholesale", 0);
        safeSetValue("master-prod-alert-qty", 5);
    }

    modal?.classList.remove("hidden");
    document.getElementById("master-prod-name")?.focus();
}

async function submitMasterProduct(e) {
    e.preventDefault();
    const btn = document.getElementById("btn-submit-master-product");
    if (btn) btn.disabled = true;

    const prodId = document.getElementById("master-prod-id")?.value;
    const alertQty = parseAnyNumber(document.getElementById("master-prod-alert-qty")?.value, false);

    const payload = {
        shop_category: document.getElementById("master-prod-shop-category")?.value || "stock",
        sku: cleanOptionalCode(document.getElementById("master-prod-sku")?.value),
        barcode: cleanOptionalCode(document.getElementById("master-prod-barcode")?.value),
        category: document.getElementById("master-prod-category")?.value.trim(),
        item_name: document.getElementById("master-prod-name")?.value.trim(),
        pattern: document.getElementById("master-prod-pattern")?.value.trim() || null,
        color: document.getElementById("master-prod-color")?.value.trim() || null,
        size: document.getElementById("master-prod-size")?.value.trim() || (document.getElementById("master-prod-shop-category")?.value === "yarn" ? "ပေါင်" : "ထည်"),
        cost_price: parseAnyNumber(document.getElementById("master-prod-cost")?.value, true),
        retail_price: parseAnyNumber(document.getElementById("master-prod-retail")?.value, true),
        wholesale_price: parseAnyNumber(document.getElementById("master-prod-wholesale")?.value, true),
        alert_quantity: alertQty
    };

    try {
        if (prodId) {
            const res = await api.put(`/products/${prodId}`, payload);
            ui.toast.success(res.data?.message || "အချက်အလက် ပြင်ဆင်ပြီးပါပြီ။ ဆိုင်ခွဲအားလုံးတွင် သက်ရောက်မည်ဖြစ်ပါသည်။");
        } else {
            const res = await api.post("/products", payload);
            ui.toast.success(res.data?.message || "ဗဟိုကုန်ပစ္စည်း Master အသစ် မှတ်ပုံတင်ပြီးပါပြီ။");
        }
        document.getElementById("master-product-modal")?.classList.add("hidden");
        await loadMasterProducts();
    } catch (err) {
        ui.toast.error("သိမ်းဆည်း၍မရပါ: " + err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function deleteMasterProduct(id) {
    const confirmed = await ui.confirm("ဤပစ္စည်းကို ဗဟိုကုန်ပစ္စည်းစာရင်းမှ ပိတ်သိမ်း (Soft Delete) လိုပါသလား?", "error");
    if (!confirmed) return;

    try {
        await api.delete(`/products/${id}`);
        ui.toast.success("ဗဟိုစာရင်းမှ ပိတ်သိမ်းပြီးပါပြီ။");
        await loadMasterProducts();
    } catch (err) {
        ui.toast.error("ဖျက်၍မရပါ: " + err.message);
    }
}

function exportMasterProductsToCSV() {
    const dataToExport = currentFilteredMaster.length > 0 ? currentFilteredMaster : masterProducts;
    if (dataToExport.length === 0) {
        return ui.toast.warning("ထုတ်ယူရန် စာရင်း မရှိပါ။");
    }

    let csvContent = "NO,BARCODE,SKU,SHOP CATEGORY,CATEGORY,ITEM NAME,UNIT,COLOR,PATTERN,TOTAL QTY,PURCHASE,WHOLESALE,RETAIL\n";

    dataToExport.forEach((p, idx) => {
        const no = idx + 1;
        const row = [
            no,
            ui.escapeCsv(p.barcode || p.sku),
            ui.escapeCsv(p.sku),
            ui.escapeCsv(p.shop_category === "yarn" ? "Yarn" : "Stock"),
            ui.escapeCsv(p.category),
            ui.escapeCsv(p.item_name),
            ui.escapeCsv(p.size || "ထည်"),
            ui.escapeCsv(p.color),
            ui.escapeCsv(p.pattern),
            p.current_stock || 0,
            p.cost_price || 0,
            p.wholesale_price || 0,
            p.retail_price || 0
        ];
        csvContent += row.join(",") + "\n";
    });

    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Master_Products_Catalog_${getLocalTodayDate()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

function triggerImportMaster() {
    if (!state.canManageCatalog()) {
        return ui.toast.error("CSV သွင်းယူခွင့်ကို Admin နှင့် Finance သာ ခွင့်ပြုပါသည်။");
    }

    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv";
    input.onchange = async e => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (event) => {
            const text = event.target.result;
            await processMasterImport(text);
        };
        reader.readAsText(file);
    };
    input.click();
}

async function processMasterImport(csvText) {
    const lines = String(csvText || "").split(/\r?\n/).filter(line => line.trim() !== "");
    if (lines.length <= 1) {
        return ui.toast.warning("CSV ဖိုင်ထဲတွင် အချက်အလက် မရှိပါ။");
    }

    const headerCols = parseCsvLine(lines[0]).map(h => h.toUpperCase());
    const isExportedFormat = headerCols.includes("SHOP CATEGORY") || headerCols.includes("TOTAL QTY");

    const bulkItems = [];
    for (let i = 1; i < lines.length; i++) {
        const row = parseCsvLine(lines[i]);
        if (row.length < 4) continue;

        if (isExportedFormat) {
            const itemName = row[5] || "";
            if (!itemName) continue;

            bulkItems.push({
                barcode: cleanOptionalCode(row[1]),
                sku: cleanOptionalCode(row[2]),
                shop_category: String(row[3] || "stock").toLowerCase().includes("yarn") ? "yarn" : "stock",
                category: row[4] || "အထွေထွေ",
                item_name: itemName,
                size: row[6] || "ထည်",
                color: row[7] || null,
                pattern: row[8] || null,
                cost_price: parseAnyNumber(row[10], true),
                wholesale_price: parseAnyNumber(row[11], true),
                retail_price: parseAnyNumber(row[12] || row[11], true)
            });
        } else {
            const itemName = row[3] || "";
            if (!itemName) continue;

            const category = row[2] || "အထွေထွေ";
            const shopCategory = category.includes("ချည်") ? "yarn" : "stock";

            bulkItems.push({
                sku: cleanOptionalCode(row[0]),
                barcode: cleanOptionalCode(row[1]),
                shop_category: shopCategory,
                category,
                item_name: itemName,
                pattern: row[4] || null,
                color: row[5] || null,
                size: row[6] || "ထည်",
                cost_price: parseAnyNumber(row[7], true),
                retail_price: parseAnyNumber(row[8], true),
                wholesale_price: parseAnyNumber(row[9] || row[8], true)
            });
        }
    }

    if (bulkItems.length === 0) {
        return ui.toast.warning("သွင်းယူနိုင်သော ပစ္စည်းအချက်အလက် မတွေ့ပါ။");
    }

    try {
        ui.toast.info(`ပစ္စည်း Master (${bulkItems.length}) မျိုး ဗဟိုစာရင်းသို့ သွင်းယူနေပါသည်...`);
        const res = await api.post("/products/bulk", { items: bulkItems });
        const payload = res?.data || res;
        const msg = payload?.message || `ပစ္စည်း Master (${payload?.importedCount ?? bulkItems.length}) မျိုး အောင်မြင်စွာ မှတ်ပုံတင်ပြီးပါပြီ။`;
        ui.toast.success(msg);
        await loadMasterProducts();
    } catch (err) {
        ui.toast.error("CSV သွင်းယူမှု မအောင်မြင်ပါ: " + err.message);
    }
}
