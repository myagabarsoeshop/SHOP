// =============================================================================
// FILE: cashbook-frontend/js/modules/stock_report.js
// 12-MONTH LEDGER-RECONSTRUCTED STOCK REPORT (WAREHOUSE/SHOPS, GARMENT/YARN & OPENING)
// Version: 4.2.0 (Adds OPENING Column, Warehouse vs Shops & Garments vs Yarns Filters)
// =============================================================================

import { api } from "../core/api.js";
import { state } from "../core/state.js";
import { ui } from "../core/ui.js";
import { setKPI } from "../app.js";
import { PaginationController } from "../core/pagination.js";

let rawReportData = [];
let currentFilteredReport = [];
let branchesList = [];
let selectedYear = new Date(Date.now() + 390 * 60 * 1000).getUTCFullYear();

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

const pagination = new PaginationController({
    pageSize: 15,
    onPageChange: () => renderTable(currentFilteredReport)
});

export async function initStockReport() {
    setupYearOptions();
    bindEvents();
    await loadBranches();
    await fetchReportData();
}

function setupYearOptions() {
    const yearSelect = document.getElementById("sr-year-select");
    if (!yearSelect) return;
    yearSelect.innerHTML = "";

    const currYear = new Date(Date.now() + 390 * 60 * 1000).getUTCFullYear();
    for (let y = currYear - 2; y <= currYear + 2; y++) {
        const opt = document.createElement("option");
        opt.value = y;
        opt.textContent = `${y} ခုနှစ်`;
        if (y === currYear) opt.selected = true;
        yearSelect.appendChild(opt);
    }
    selectedYear = currYear;
}

function bindEvents() {
    document.getElementById("sr-search")?.addEventListener("input", filterAndRender);
    document.getElementById("sr-category-select")?.addEventListener("change", filterAndRender);

    document.getElementById("sr-branch-select")?.addEventListener("change", () => {
        fetchReportData();
    });

    document.getElementById("sr-group-select")?.addEventListener("change", () => {
        const catSel = document.getElementById("sr-category-select");
        if (catSel) catSel.value = "";
        fetchReportData();
    });

    document.getElementById("sr-year-select")?.addEventListener("change", (e) => {
        selectedYear = parseInt(e.target.value, 10);
        updateTableHeaderYears();
        fetchReportData();
    });

    const refreshBtn = document.getElementById("btn-refresh-sr");
    if (refreshBtn) {
        refreshBtn.addEventListener("click", async () => {
            const icon = refreshBtn.querySelector("i");
            icon?.classList.add("fa-spin");
            await fetchReportData();
            setTimeout(() => icon?.classList.remove("fa-spin"), 400);
            ui.toast.info("အစီရင်ခံစာ အချက်အလက်များ အသစ်ဆွဲယူပြီးပါပြီ");
        });
    }

    document.getElementById("btn-export-sr-csv")?.addEventListener("click", exportStockReportToCSV);
}

async function loadBranches() {
    const select = document.getElementById("sr-branch-select");
    if (!select) return;

    try {
        if (branchesList.length === 0) {
            if (Array.isArray(state.branches) && state.branches.length > 0) {
                branchesList = state.branches;
            } else {
                const res = await api.get("/branches");
                branchesList = res.data || [];
            }
        }

        select.innerHTML = "";
        const globalBranchId = state.getBranchId();

        if (state.canSwitchBranch()) {
            select.innerHTML = `
                <option value="ALL">🏢 ဆိုင်ခွဲနှင့် ဂိုဒေါင်အားလုံး (ALL)</option>
                <option value="WAREHOUSE">🏭 ပင်မ ဂိုဒေါင်သီးသန့် (Warehouse)</option>
                <option value="SHOPS">🏪 ဆိုင်ခွဲ ၅ ဆိုင် စုစုပေါင်း (Retail Shops)</option>
            `;
            branchesList.forEach(b => {
                const selected = String(globalBranchId) === String(b.id) ? "selected" : "";
                const icon = String(b.type || "").toLowerCase() === "warehouse" ? "🏭 " : "";
                select.innerHTML += `<option value="${ui.escapeHtml(b.id)}" ${selected}>${icon}${ui.escapeHtml(b.name)} (${ui.escapeHtml(b.code)})</option>`;
            });
            if (String(globalBranchId).toUpperCase() === "ALL") {
                select.value = "ALL";
            }
            select.disabled = false;
        } else {
            const lockedBranch = branchesList.find(b => Number(b.id) === Number(globalBranchId)) ||
                state.currentBranch ||
                branchesList[0] ||
                { id: 1, name: "Assigned Branch" };
            select.innerHTML = `<option value="${ui.escapeHtml(lockedBranch.id)}" selected>${ui.escapeHtml(lockedBranch.name)}</option>`;
            select.disabled = true;
        }
    } catch (err) {
        console.error("Failed to load branches for report:", err);
    }
}

function updateTableHeaderYears() {
    const theadRow = document.getElementById("sr-table-header");
    if (!theadRow) return;

    const shortYear = String(selectedYear).slice(-2);
    let html = `
        <th class="py-2.5 px-3 w-12 text-center">NO</th>
        <th class="py-2.5 px-3 w-28 text-left">BARCODE</th>
        <th class="py-2.5 px-4 w-32 text-left">CATEGORY</th>
        <th class="py-2.5 px-4 min-w-[180px] text-left">ITEM NAME</th>
        <th class="py-2.5 px-3 w-24 text-right text-cyan-600 dark:text-cyan-400">OPENING</th>
    `;

    MONTH_NAMES.forEach(m => {
        html += `<th class="py-2.5 px-2.5 w-16 text-center">${m} '${shortYear}</th>`;
    });

    html += `
        <th class="py-2.5 px-3.5 w-24 text-right">TOTAL IN</th>
        <th class="py-2.5 px-3.5 w-24 text-right">TOTAL OUT</th>
        <th class="py-2.5 px-3.5 w-28 text-right" title="Stock Adjustment Net Value (Cost × Qty)">ADJ VALUE</th>
        <th class="py-2.5 px-3.5 w-24 text-right">BALANCE</th>
        <th class="py-2.5 px-4 w-36 text-right">STOCK VALUE</th>
    `;
    theadRow.innerHTML = html;
}

async function fetchReportData() {
    const tbody = document.getElementById("sr-table-body");
    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="22" class="p-16 text-center text-slate-400"><i class="fa-solid fa-spinner fa-spin text-emerald-500 text-2xl mb-3"></i><div class="font-bold text-xs">အစီရင်ခံစာ အချက်အလက်များ ဆွဲယူနေပါသည်...</div></td></tr>`;
    }

    const branchVal = document.getElementById("sr-branch-select")?.value || state.getBranchId();
    const itemGroup = document.getElementById("sr-group-select")?.value || "all";

    try {
        updateTableHeaderYears();

        const params = {
            year: selectedYear,
            branch_id: branchVal,
            item_group: itemGroup
        };
        const res = await api.get("/reports/monthly-stock", params);
        rawReportData = res.data || [];

        populateCategoryDropdown(rawReportData);
        filterAndRender();
    } catch (err) {
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="22" class="p-12 text-center text-rose-500 font-bold text-xs">စာရင်းဆွဲယူ၍ မရပါ (${ui.escapeHtml(err.message)})</td></tr>`;
        }
    }
}

function populateCategoryDropdown(data) {
    const select = document.getElementById("sr-category-select");
    if (!select) return;
    const currentVal = select.value;
    const cats = [...new Set(data.map(i => i.category).filter(Boolean))];
    select.innerHTML = `<option value="">အမျိုးအစား အားလုံး (${data.length})</option>`;
    cats.forEach(c => {
        select.innerHTML += `<option value="${ui.escapeHtml(c)}">${ui.escapeHtml(c)}</option>`;
    });
    if (cats.includes(currentVal)) select.value = currentVal;
}

function updateStockReportKPIs(data) {
    const canViewCost = state.canViewCost();
    const totalCurrentStock = data.reduce((sum, item) => sum + Number(item.current_balance || 0), 0);
    const totalStockValue = canViewCost
        ? data.reduce((sum, item) => sum + Math.round(Number(item.current_balance || 0) * Number(item.cost_price || 0)), 0)
        : 0;
    const totalInbound = data.reduce((sum, item) => sum + Number(item.total_in || 0), 0);
    const totalOutbound = data.reduce((sum, item) => sum + Number(item.total_out || 0), 0);

    setKPI(1, "Total Stock", totalCurrentStock, "fa-boxes-stacked", "emerald");
    setKPI(2, "Stock Value", canViewCost ? totalStockValue : "-", "fa-sack-dollar", "blue");
    setKPI(3, "Total In (Purchases/Trf)", totalInbound, "fa-dolly", "purple");
    setKPI(4, "Total Out (Sales/Trf)", totalOutbound, "fa-truck-ramp-box", "amber");
}

function filterAndRender() {
    const kw = (document.getElementById("sr-search")?.value || "").trim().toLowerCase();
    const cat = document.getElementById("sr-category-select")?.value || "";

    currentFilteredReport = rawReportData.filter(item => {
        if (cat && item.category !== cat) return false;
        if (!kw) return true;
        const hay = `${item.sku || ""} ${item.barcode || ""} ${item.item_name || ""} ${item.category || ""}`.toLowerCase();
        return hay.includes(kw);
    });

    updateStockReportKPIs(currentFilteredReport);
    pagination.reset();
    renderTable(currentFilteredReport);
}

function renderTable(list) {
    const tbody = document.getElementById("sr-table-body");
    if (!tbody) return;
    tbody.innerHTML = "";

    const tfoot = document.getElementById("sr-table-foot");
    const canViewCost = state.canViewCost();

    if (list.length === 0) {
        tbody.innerHTML = `<tr><td colspan="22" class="p-16 text-center text-slate-400 font-bold text-xs"><i class="fa-solid fa-chart-column text-3xl mb-3 opacity-30"></i><div>စတော့မှတ်တမ်း မတွေ့ရှိပါ</div></td></tr>`;
        if (tfoot) tfoot.innerHTML = "";
        pagination.renderControls("stock-report-pagination");
        return;
    }

    const monthlyTotals = Array(13).fill(0);
    let sumOpening = 0;
    let sumIn = 0;
    let sumOut = 0;
    let sumAdjVal = 0;
    let sumBal = 0;
    let sumVal = 0;

    list.forEach(item => {
        const openingBal = Number(item.opening_stock ?? item.opening_balance ?? 0);
        const currentBal = Number(item.current_balance || 0);
        const costPrice = canViewCost ? Number(item.cost_price || 0) : 0;
        const valuation = canViewCost ? Math.round(currentBal * costPrice) : 0;
        const totalIn = Number(item.total_in || 0);
        const totalOut = Number(item.total_out || 0);
        const adjVal = canViewCost ? Number(item.adjustment_net_value || 0) : 0;

        sumOpening += openingBal;
        sumIn += totalIn;
        sumOut += totalOut;
        sumAdjVal += adjVal;
        sumBal += currentBal;
        sumVal += valuation;

        for (let m = 1; m <= 12; m++) {
            const mQty = Number(item.monthly_balances?.[m] ?? item[`m${m}`] ?? 0);
            monthlyTotals[m] += mQty;
        }
    });

    const pageItems = pagination.getPageItems(list);
    const startIdx = (pagination.currentPage - 1) * pagination.pageSize;

    pageItems.forEach((item, idx) => {
        const tr = document.createElement("tr");
        tr.className = "hover:bg-slate-50 dark:hover:bg-slate-900/60 transition h-11 whitespace-nowrap";

        const openingBal = Number(item.opening_stock ?? item.opening_balance ?? 0);
        const currentBal = Number(item.current_balance || 0);
        const costPrice = canViewCost ? Number(item.cost_price || 0) : 0;
        const valuation = canViewCost ? Math.round(currentBal * costPrice) : 0;
        const totalIn = Number(item.total_in || 0);
        const totalOut = Number(item.total_out || 0);
        const adjVal = canViewCost ? Number(item.adjustment_net_value || 0) : 0;
        const adjQty = Number(item.adjustment_in_qty || 0) - Number(item.adjustment_out_qty || 0);

        let rowHtml = `
            <td class="py-2 px-3 text-center font-mono text-xs text-slate-400 w-12">${startIdx + idx + 1}</td>
            <td class="py-2 px-3 text-left font-mono text-xs font-semibold text-slate-600 dark:text-slate-400 w-28 truncate" title="${ui.escapeHtml(item.barcode || item.sku || "-")}">${ui.escapeHtml(item.barcode || item.sku || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-bold text-emerald-600 dark:text-emerald-400 w-32 truncate" title="${ui.escapeHtml(item.category || "-")}">${ui.escapeHtml(item.category || "-")}</td>
            <td class="py-2 px-4 text-left text-xs font-extrabold text-slate-900 dark:text-slate-100 min-w-[180px] truncate" title="${ui.escapeHtml(item.item_name || "-")}">${ui.escapeHtml(item.item_name || "-")}</td>
            <td class="py-2 px-3 text-right font-mono font-bold text-xs ${openingBal === 0 ? "text-slate-300 dark:text-slate-600" : "text-cyan-600 dark:text-cyan-400"} w-24">
                ${openingBal === 0 ? "-" : openingBal.toLocaleString()}
            </td>
        `;

        for (let m = 1; m <= 12; m++) {
            const mQty = Number(item.monthly_balances?.[m] ?? item[`m${m}`] ?? 0);
            rowHtml += `
                <td class="py-2 px-2.5 w-16 text-center font-mono text-xs ${mQty === 0 ? "text-slate-300 dark:text-slate-600" : "text-slate-700 dark:text-slate-200 font-bold"}">
                    ${mQty === 0 ? "-" : mQty.toLocaleString()}
                </td>
            `;
        }

        const adjColor = adjVal === 0 ? "text-slate-400" : (adjVal > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400");
        const adjDisplay = !canViewCost ? "-" : (adjVal === 0 ? "-" : `${adjVal > 0 ? "+" : ""}${adjVal.toLocaleString()}`);

        rowHtml += `
            <td class="py-2 px-3.5 text-right font-mono font-bold text-emerald-600 dark:text-emerald-400 text-xs w-24">
                ${totalIn === 0 ? "-" : "+" + totalIn.toLocaleString()}
            </td>
            <td class="py-2 px-3.5 text-right font-mono font-bold text-rose-600 dark:text-rose-400 text-xs w-24">
                ${totalOut === 0 ? "-" : "-" + totalOut.toLocaleString()}
            </td>
            <td class="py-2 px-3.5 text-right font-mono font-bold ${adjColor} text-xs w-28" title="Net Adj Qty: ${adjQty}">
                ${adjDisplay}
            </td>
            <td class="py-2 px-3.5 text-right font-mono font-black text-blue-600 dark:text-blue-400 text-sm w-24">
                ${currentBal.toLocaleString()}
            </td>
            <td class="py-2 px-4 text-right font-mono font-black text-amber-600 dark:text-amber-400 text-sm w-36">
                ${canViewCost ? valuation.toLocaleString() : "-"}
            </td>
        `;

        tr.innerHTML = rowHtml;
        tbody.appendChild(tr);
    });

    if (tfoot) {
        let footHtml = `
            <tr class="h-11">
                <td colspan="4" class="py-2.5 px-4 text-center tracking-wide font-black uppercase text-xs text-slate-500 dark:text-slate-400">
                    Total Summary (${list.length} Items)
                </td>
                <td id="sr-grand-opening" class="py-2.5 px-3 text-right font-mono font-black text-cyan-600 dark:text-cyan-400 text-sm">
                    ${sumOpening.toLocaleString()}
                </td>
        `;

        for (let m = 1; m <= 12; m++) {
            footHtml += `
                <td class="py-2.5 px-2.5 text-center font-mono font-bold text-slate-800 dark:text-slate-200 text-xs">
                    ${monthlyTotals[m] === 0 ? "-" : monthlyTotals[m].toLocaleString()}
                </td>
            `;
        }

        const sumAdjColor = sumAdjVal === 0 ? "text-slate-400" : (sumAdjVal > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400");

        footHtml += `
                <td id="sr-grand-in" class="py-2.5 px-3.5 text-right font-mono font-black text-emerald-600 dark:text-emerald-400 text-sm">
                    +${sumIn.toLocaleString()}
                </td>
                <td id="sr-grand-out" class="py-2.5 px-3.5 text-right font-mono font-black text-rose-600 dark:text-rose-400 text-sm">
                    -${sumOut.toLocaleString()}
                </td>
                <td id="sr-grand-adj" class="py-2.5 px-3.5 text-right font-mono font-black ${sumAdjColor} text-sm">
                    ${!canViewCost ? "-" : (sumAdjVal === 0 ? "0" : (sumAdjVal > 0 ? "+" : "") + sumAdjVal.toLocaleString())}
                </td>
                <td id="sr-grand-stock" class="py-2.5 px-3.5 text-right font-mono font-black text-blue-600 dark:text-blue-400 text-sm">
                    ${sumBal.toLocaleString()}
                </td>
                <td id="sr-grand-value" class="py-2.5 px-4 text-right font-mono font-black text-amber-600 dark:text-amber-400 text-sm">
                    ${canViewCost ? sumVal.toLocaleString() : "-"}
                </td>
            </tr>
        `;
        tfoot.innerHTML = footHtml;
    }

    pagination.renderControls("stock-report-pagination");
}

function exportStockReportToCSV() {
    const dataToExport = currentFilteredReport.length > 0 ? currentFilteredReport : rawReportData;
    if (!dataToExport || dataToExport.length === 0) {
        return ui.toast.warning("ထုတ်ယူရန် အချက်အလက် မရှိသေးပါ။");
    }

    const canViewCost = state.canViewCost();
    const branchVal = document.getElementById("sr-branch-select")?.value || "ALL";
    const groupVal = document.getElementById("sr-group-select")?.value || "all";
    const shortYear = String(selectedYear).slice(-2);

    let csv = `NO,BARCODE,CATEGORY,ITEM NAME,OPENING,`;
    MONTH_NAMES.forEach(m => { csv += `${m} '${shortYear},`; });
    csv += `TOTAL IN,TOTAL OUT,ADJUSTMENT VALUE,BALANCE,COST PRICE,STOCK VALUE\n`;

    dataToExport.forEach((item, idx) => {
        const opening = Number(item.opening_stock ?? item.opening_balance ?? 0);
        const bal = Number(item.current_balance || 0);
        const cost = canViewCost ? Number(item.cost_price || 0) : 0;
        const val = canViewCost ? Math.round(bal * cost) : 0;
        const adjVal = canViewCost ? Number(item.adjustment_net_value || 0) : 0;

        const row = [
            idx + 1,
            ui.escapeCsv(item.barcode || item.sku),
            ui.escapeCsv(item.category),
            ui.escapeCsv(item.item_name),
            opening
        ];

        for (let m = 1; m <= 12; m++) {
            const mQty = Number(item.monthly_balances?.[m] ?? item[`m${m}`] ?? 0);
            row.push(mQty);
        }

        row.push(Number(item.total_in || 0));
        row.push(Number(item.total_out || 0));
        row.push(adjVal);
        row.push(bal);
        row.push(cost);
        row.push(val);

        csv += row.join(",") + "\n";
    });

    const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Stock_Report_${selectedYear}_${branchVal}_${groupVal}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}
