// =============================================================================
// FILE: cashbook-frontend/js/modules/master_products.js
// CENTRAL PRODUCT MASTER CATALOG MODULE (GLOBAL ACROSS ALL BRANCHES)
// Version: 4.2.0 (Auto Code-128 SKU/Barcode, Print Sticker & Optional Opening Stock)
// =============================================================================

import { api } from "../core/api.js";
import { state } from "../core/state.js";
import { ui } from "../core/ui.js";
import { PaginationController } from "../core/pagination.js";
import { setKPI, getLocalTodayDate } from "../app.js";

let masterProducts = [];
let currentFilteredMaster = [];
let branchesList = [];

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
    await loadBranchesList();
    await loadMasterProducts();
}

async function loadBranchesList() {
    if (Array.isArray(state.branches) && state.branches.length > 0) {
        branchesList = state.branches;
        return;
    }
    try {
        const res = await api.get("/branches");
        branchesList = res.data || [];
    } catch {
        branchesList = [];
    }
}

function bindEvents() {
    document.getElementById("master-search")?.addEventListener("input", filterAndRenderMaster);
    document.getElementById("master-category-filter")?.addEventListener("change", filterAndRenderMaster);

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
}

async function loadMasterProducts() {
    const tbody = document.getElementById("master-table-body");
    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="11" class="p-16 text-center text-slate-400"><i class="fa-solid fa-boxes-packing fa-spin text-2xl mb-3 text-blue-500"></i><div class="font-bold text-xs">ဗဟိုကုန်ပစ္စည်းစာရင်း ဆွဲယူနေပါသည်...</div></td></tr>`;
    }

    try {
        const res = await api.get("/products", { branch_id: "ALL" });
        masterProducts = (res.data || []).map(p => {
            const stockVal = Number(p.current_stock ?? p.quantity ?? p.stock ?? 0);
            return {
                ...p,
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
            tbody.innerHTML = `<tr><td colspan="11" class="p-12 text-center text-rose-500 font-bold text-xs">ဗဟိုစာရင်း ရယူ၍မရပါ (${ui.escapeHtml(err.message)})</td></tr>`;
        }
    }
}

function updateMasterKPIs() {
    const totalItems = masterProducts.length;
    const uniqueCats = new Set(masterProducts.map(p => p.category).filter(Boolean)).size;
    const totalAllStock = masterProducts.reduce((sum, p) => sum + Number(p.current_stock || p.quantity || 0), 0);
    const totalValuation = masterProducts.reduce((sum, p) => {
        return sum + Math.round(Number(p.current_stock || p.quantity || 0) * Number(p.cost_price || 0));
    }, 0);

    setKPI(1, "Master Items", totalItems, "fa-boxes-packing", "blue");
    setKPI(2, "Categories", uniqueCats, "fa-layer-group", "purple");
    setKPI(3, "All-Branch Stock", totalAllStock, "fa-cubes", "emerald");
    setKPI(4, "Total Valuation", totalValuation, "fa-vault", "amber");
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

    currentFilteredMaster = masterProducts.filter(p => {
        if (cat && p.category !== cat) return false;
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
                <td colspan="11" class="p-16 text-center text-slate-400 text-xs font-bold">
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

        tr.innerHTML = `
            <td class="py-2 px-3 text-center font-mono text-xs text-slate-400 w-12">${startIdx + idx + 1}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-semibold text-slate-600 dark:text-slate-400 w-28 truncate" title="${ui.escapeHtml(item.barcode || item.sku || "-")}">${ui.escapeHtml(item.barcode || item.sku || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-bold text-emerald-600 dark:text-emerald-400 w-32 truncate" title="${ui.escapeHtml(item.category || "-")}">${ui.escapeHtml(item.category || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-extrabold text-slate-900 dark:text-slate-100 min-w-[180px] truncate" title="${ui.escapeHtml(item.item_name || "-")}">${ui.escapeHtml(item.item_name || "-")}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-bold text-slate-600 dark:text-slate-400 w-20">${ui.escapeHtml(unit)}</td>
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

function populateOpeningBranchSelect() {
    const select = document.getElementById("master-prod-opening-branch");
    if (!select) return;

    select.innerHTML = `<option value="">-- မထည့်ပါ --</option>`;
    const currentBranch = state.getBranchId();

    branchesList.forEach(b => {
        const icon = String(b.type || "").toLowerCase() === "warehouse" ? "🏭 " : "";
        const selected = currentBranch !== "ALL" && Number(currentBranch) === Number(b.id) ? "selected" : "";
        select.innerHTML += `<option value="${ui.escapeHtml(b.id)}" ${selected}>${icon}${ui.escapeHtml(b.name)} (${ui.escapeHtml(b.code || "-")})</option>`;
    });

    if (currentBranch === "ALL") {
        const wh = branchesList.find(b => String(b.type || "").toLowerCase() === "warehouse");
        if (wh) select.value = String(wh.id);
    }
}

function openMasterModal(prod = null) {
    const modal = document.getElementById("master-product-modal");
    const title = document.getElementById("master-modal-title");
    const btnText = document.getElementById("master-modal-btn-text");
    const openingInput = document.getElementById("master-prod-opening-stock");
    const openingLabel = document.getElementById("lbl-master-opening-stock");
    const branchWrap = document.getElementById("master-opening-branch-wrap");
    const hintEl = document.getElementById("master-prod-hint");

    document.getElementById("master-product-form")?.reset();
    populateOpeningBranchSelect();

    if (prod) {
        if (title) title.textContent = "ဗဟိုကုန်ပစ္စည်း Master အချက်အလက်နှင့် ဈေးနှုန်း ပြင်ဆင်မည်";
        if (btnText) btnText.textContent = "ပြင်ဆင်ချက် သိမ်းဆည်းမည်";
        if (openingLabel) openingLabel.textContent = "စုစုပေါင်းလက်ကျန် (View-Only)";
        if (openingInput) {
            openingInput.disabled = true;
            openingInput.readOnly = true;
            openingInput.classList.add("opacity-50", "cursor-not-allowed");
        }
        branchWrap?.classList.add("hidden");
        if (hintEl) {
            hintEl.innerHTML = `<i class="fa-solid fa-lock mr-1"></i> ပြင်ဆင်ချိန်တွင် စတော့လက်ကျန်ကို ဤနေရာမှ ပြောင်းလဲခွင့် မရှိပါ (Stock Adjustment မှသာ ပြင်ဆင်ပါ)။ ဈေးနှုန်းပြင်ဆင်ပါက ဆိုင်ခွဲအားလုံး၌ သက်ရောက်ပါမည်။`;
        }

        safeSetValue("master-prod-id", prod.id);
        safeSetValue("master-prod-sku", prod.sku || "");
        safeSetValue("master-prod-barcode", prod.barcode || "");
        safeSetValue("master-prod-category", prod.category || "");
        safeSetValue("master-prod-name", prod.item_name || "");
        safeSetValue("master-prod-pattern", prod.pattern || "");
        safeSetValue("master-prod-color", prod.color || "");
        safeSetValue("master-prod-size", prod.size || "ထည်");
        safeSetValue("master-prod-cost", prod.cost_price || 0);
        safeSetValue("master-prod-retail", prod.retail_price || 0);
        safeSetValue("master-prod-wholesale", prod.wholesale_price || 0);
        safeSetValue("master-prod-alert-qty", prod.alert_quantity ?? 5);
        safeSetValue("master-prod-opening-stock", prod.current_stock ?? 0);
    } else {
        if (title) title.textContent = "ဗဟိုကုန်ပစ္စည်း Master အသစ် ဖန်တီးမည်";
        if (btnText) btnText.textContent = "ဗဟိုစာရင်းသို့ သိမ်းဆည်းမည်";
        if (openingLabel) openingLabel.textContent = "ကနဦးလက်ကျန် (Optional)";
        if (openingInput) {
            openingInput.disabled = false;
            openingInput.readOnly = false;
            openingInput.classList.remove("opacity-50", "cursor-not-allowed");
        }
        branchWrap?.classList.remove("hidden");
        if (hintEl) {
            hintEl.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles mr-1"></i> SKU / Barcode အလွတ်ထားပါက Auto (<b>SLK-0001</b> Code-128) ထုတ်ပေးပါမည်။ ကနဦးလက်ကျန် (&gt; 0) ထည့်ပါက ရွေးချယ်ထားသော ဆိုင်/ဂိုဒေါင်ထဲသို့ တစ်ခါတည်း ထည့်သွင်းပေးပါမည်။`;
        }

        safeSetValue("master-prod-id", "");
        safeSetValue("master-prod-size", "ထည်");
        safeSetValue("master-prod-cost", 0);
        safeSetValue("master-prod-retail", 0);
        safeSetValue("master-prod-wholesale", 0);
        safeSetValue("master-prod-alert-qty", 5);
        safeSetValue("master-prod-opening-stock", 0);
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
        sku: cleanOptionalCode(document.getElementById("master-prod-sku")?.value),
        barcode: cleanOptionalCode(document.getElementById("master-prod-barcode")?.value),
        category: document.getElementById("master-prod-category")?.value.trim(),
        item_name: document.getElementById("master-prod-name")?.value.trim(),
        pattern: document.getElementById("master-prod-pattern")?.value.trim() || null,
        color: document.getElementById("master-prod-color")?.value.trim() || null,
        size: document.getElementById("master-prod-size")?.value.trim() || "ထည်",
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
            const openingStock = parseAnyNumber(document.getElementById("master-prod-opening-stock")?.value, false);
            const targetBranchId = Number(document.getElementById("master-prod-opening-branch")?.value || 0);

            if (openingStock > 0) {
                if (!targetBranchId) {
                    if (btn) btn.disabled = false;
                    return ui.toast.warning("ကနဦးလက်ကျန် ထည့်သွင်းမည့် ဆိုင်ခွဲ (သို့မဟုတ် ဂိုဒေါင်) ကို ရွေးချယ်ပေးပါ။");
                }
                payload.opening_stock = openingStock;
                payload.branch_id = targetBranchId;
            }

            const res = await api.post("/products", payload);
            ui.toast.success(res.data?.message || "ဗဟိုအထည် Master အသစ် မှတ်ပုံတင်ပြီးပါပြီ။");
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

    let csvContent = "NO,BARCODE,CATEGORY,ITEM NAME,UNIT,COLOR,PATTERN,TOTAL QTY,PURCHASE,WHOLESALE,RETAIL\n";

    dataToExport.forEach((p, idx) => {
        const no = idx + 1;
        const row = [
            no,
            ui.escapeCsv(p.barcode || p.sku),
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
    link.download = `Master_Products_List_${getLocalTodayDate()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

function triggerImportMaster() {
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
    const isStockBalancesFormat = headerCols[0] === "SKU" && headerCols[1] === "BARCODE";

    const bulkItems = [];
    let hasPositiveStock = false;

    for (let i = 1; i < lines.length; i++) {
        const row = parseCsvLine(lines[i]);
        if (row.length < 4) continue;

        if (isStockBalancesFormat) {
            const itemName = row[3] || "";
            if (!itemName) continue;
            const qty = row[10] !== undefined && row[10] !== "" ? parseAnyNumber(row[10], false) : 0;
            if (qty > 0) hasPositiveStock = true;

            bulkItems.push({
                sku: cleanOptionalCode(row[0]),
                barcode: cleanOptionalCode(row[1]),
                category: row[2] || "အထည်",
                item_name: itemName,
                pattern: row[4] || null,
                color: row[5] || null,
                size: row[6] || "ထည်",
                cost_price: parseAnyNumber(row[7], true),
                retail_price: parseAnyNumber(row[8], true),
                wholesale_price: parseAnyNumber(row[9] || row[8], true),
                quantity: qty
            });
        } else {
            const itemName = row[3] || "";
            if (!itemName) continue;
            const code = cleanOptionalCode(row[1]);
            const qty = row[7] !== undefined && row[7] !== "" ? parseAnyNumber(row[7], false) : 0;
            if (qty > 0) hasPositiveStock = true;

            bulkItems.push({
                sku: code,
                barcode: code,
                category: row[2] || "အထည်",
                item_name: itemName,
                size: row[4] || "ထည်",
                color: row[5] || null,
                pattern: row[6] || null,
                cost_price: parseAnyNumber(row[8], true),
                wholesale_price: parseAnyNumber(row[9], true),
                retail_price: parseAnyNumber(row[10] || row[9], true),
                quantity: qty
            });
        }
    }

    if (bulkItems.length === 0) {
        return ui.toast.warning("သွင်းယူနိုင်သော ပစ္စည်းအချက်အလက် မတွေ့ပါ။");
    }

    const payload = { items: bulkItems };
    if (!state.isAllBranches() && hasPositiveStock) {
        const branchName = state.currentBranch?.name || "လက်ရှိဆိုင်/ဂိုဒေါင်";
        const includeOpening = await ui.confirm(
            `CSV ဖိုင်ထဲတွင် လက်ကျန်အရေအတွက် (> 0) ပါဝင်နေပါသည်။ "${branchName}" ထဲသို့ ကနဦးစတော့ (Opening Stock) ပါ တစ်ခါတည်း ထည့်သွင်းလိုပါသလား?`,
            "warning"
        );
        if (includeOpening) {
            payload.branch_id = state.requireWriteBranchId();
        }
    }

    try {
        ui.toast.info(`ပစ္စည်း Master (${bulkItems.length}) မျိုး ဗဟိုစာရင်းသို့ သွင်းယူနေပါသည်...`);
        const res = await api.post("/products/bulk", payload);
        const data = res?.data || res;
        const msg = data?.message || `ပစ္စည်းအသစ် (${data?.importedCount ?? bulkItems.length}) မျိုး အောင်မြင်စွာ မှတ်ပုံတင်ပြီးပါပြီ။`;
        ui.toast.success(msg);
        await loadMasterProducts();
    } catch (err) {
        ui.toast.error("CSV သွင်းယူမှု မအောင်မြင်ပါ: " + err.message);
    }
}
