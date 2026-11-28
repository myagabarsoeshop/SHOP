// =============================================================================
// FILE: cashbook-frontend/js/app.js
// MAIN FRONTEND ROUTER, ROLE NAVIGATION GUARD, WAREHOUSE SHORTCUT & GLOBAL KPI
// Version: 4.3.0 (Opening Stock & Management Views Auto-Default to ALL Branches)
// =============================================================================

import { state } from "./core/state.js";
import { api } from "./core/api.js";
import { ui } from "./core/ui.js";

import { initAuth } from "./modules/auth.js";
import { initDashboard } from "./modules/dashboard.js";
import { initPOS } from "./modules/pos.js";
import { initCashbook } from "./modules/cashbook.js";
import { initInventory } from "./modules/inventory.js";
import { initOpeningStock } from "./modules/opening_stock.js";
import { initYarn } from "./modules/yarn.js";
import { initCustomers } from "./modules/customers.js";
import { initPurchases } from "./modules/purchases.js";
import { initMasterProducts } from "./modules/master_products.js";
import { initWaste } from "./modules/waste.js";
import { initTransfers } from "./modules/transfers.js";
import { initStockReport } from "./modules/stock_report.js";
import { initSystemSetting } from "./modules/system_setting.js";

const VIEW_TITLES = {
    dashboard: "Dashboard",
    warehouse: "Main Warehouse (ပင်မ ဂိုဒေါင်)",
    opening_stock: "Opening Stock (ကနဦးစတော့)",
    pos: "Sale Counter (POS)",
    cashbook: "Cash Book",
    inventory: "Stock Balances & Control",
    purchases: "Purchases",
    waste: "Damage & Waste",
    transfers: "Stock Transfers",
    stock_report: "Stock Report",
    master_products: "Product Master",
    yarn: "Yarn Balances",
    customers: "Customers & Suppliers",
    system_setting: "System Setting"
};

/**
 * Role အလိုက် ဝင်ရောက်ခွင့်ရှိသော View များ
 */
const ALLOWED_VIEWS_BY_ROLE = {
    admin: new Set([
        "dashboard", "warehouse", "opening_stock", "pos", "cashbook", "inventory", "purchases",
        "waste", "transfers", "stock_report", "master_products",
        "yarn", "customers", "system_setting"
    ]),
    finance: new Set([
        "dashboard", "warehouse", "opening_stock", "pos", "cashbook", "inventory", "purchases",
        "waste", "transfers", "stock_report", "master_products",
        "yarn", "customers"
    ]),
    branch_manager: new Set([
        "dashboard", "warehouse", "pos", "cashbook", "inventory", "purchases",
        "waste", "transfers", "stock_report", "yarn", "customers"
    ]),
    cashier: new Set([
        "dashboard", "pos", "cashbook", "inventory", "transfers", "customers"
    ])
};

const BRANCH_SCOPED_WRITE_VIEWS = new Set([
    "pos", "cashbook", "inventory", "purchases", "waste", "transfers", "yarn"
]);

const SS_KEY_LAST_SHOP = "erp_last_non_wh_branch";
const SS_KEY_VIA_WH = "erp_via_wh_shortcut";

let currentActiveView = "dashboard";
const viewTemplateCache = new Map();

function normalizeUserRole(rawRole) {
    const r = String(rawRole || "cashier").trim().toLowerCase();
    if (r === "manager") return "branch_manager";
    if (["admin", "finance", "branch_manager", "cashier"].includes(r)) return r;
    return "cashier";
}

function isWarehouseObj(b) {
    if (!b) return false;
    return String(b.type || "").toLowerCase() === "warehouse" ||
        String(b.code || "").toUpperCase() === "WH";
}

function getWarehouseBranch() {
    const branches = Array.isArray(state.branches) ? state.branches : [];
    return branches.find(b => isWarehouseObj(b)) || null;
}

function isCurrentLocationWarehouse() {
    if (String(state.currentBranch?.id || "").toUpperCase() === "ALL") return false;
    if (isWarehouseObj(state.currentBranch)) return true;

    const matched = (state.branches || []).find(
        b => Number(b.id) === Number(state.currentBranch?.id)
    );
    return isWarehouseObj(matched);
}

function rememberNonWarehouseBranch(branchObj) {
    if (!branchObj) return;
    if (isWarehouseObj(branchObj)) return;
    try {
        sessionStorage.setItem(SS_KEY_LAST_SHOP, JSON.stringify(branchObj));
    } catch {
        // Ignore storage error
    }
}

function getRestoreBranch(options = {}) {
    const { forbidAll = false } = options;
    const branches = Array.isArray(state.branches) ? state.branches : [];
    const nonWhBranches = branches.filter(b => !isWarehouseObj(b));

    let saved = null;
    try {
        const raw = sessionStorage.getItem(SS_KEY_LAST_SHOP);
        if (raw) saved = JSON.parse(raw);
    } catch {
        saved = null;
    }

    if (saved) {
        const isAll = String(saved.id || "").toUpperCase() === "ALL";
        if (isAll) {
            if (!forbidAll && state.canSwitchBranch() && branches.length > 1) {
                return saved;
            }
        } else if (!isWarehouseObj(saved)) {
            const matched = nonWhBranches.find(b => Number(b.id) === Number(saved.id));
            if (matched) return matched;
        }
    }

    if (!forbidAll && state.canSwitchBranch() && nonWhBranches.length > 0) {
        return nonWhBranches[0];
    }
    return nonWhBranches[0] || branches[0] || null;
}

function setViaWarehouseShortcut(flag) {
    try {
        if (flag) sessionStorage.setItem(SS_KEY_VIA_WH, "1");
        else sessionStorage.removeItem(SS_KEY_VIA_WH);
    } catch {
        // Ignore
    }
}

function isViaWarehouseShortcut() {
    try {
        return sessionStorage.getItem(SS_KEY_VIA_WH) === "1";
    } catch {
        return false;
    }
}

function applyBranchSelectionToTopbar(branchObj) {
    if (!branchObj) return;
    state.setBranch(branchObj);
    const select = document.getElementById("global-branch-select");
    if (select) {
        select.value = String(branchObj.id);
    }
}

function canAccessView(viewName) {
    const role = normalizeUserRole(state.user?.role);
    const allowedSet = ALLOWED_VIEWS_BY_ROLE[role] || ALLOWED_VIEWS_BY_ROLE.cashier;
    if (!allowedSet.has(viewName)) return false;

    // Warehouse-assigned staff (who cannot switch branches) cannot access POS
    if (viewName === "pos" && isCurrentLocationWarehouse() && !state.canSwitchBranch()) {
        return false;
    }

    // Retail shop branch_manager shouldn't see Warehouse shortcut
    if (viewName === "warehouse" && role === "branch_manager" && !isCurrentLocationWarehouse()) {
        return false;
    }

    return true;
}

function escapeText(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

document.addEventListener("DOMContentLoaded", async () => {
    startClock();
    initTheme();
    setupNavigation();
    setupTopKpiClickEvents();
    setupGlobalKeyboardShortcuts();

    if (!state.isLoggedIn()) {
        await showLoginView();
    } else {
        showAppLayout();
        await loadBranches();
        await navigateTo("dashboard");
    }
});

function setupNavigation() {
    document.getElementById("btn-logout")?.addEventListener("click", async () => {
        const confirmed = await ui.confirm("စနစ်မှ အမှန်တကယ် ထွက်ခွာလိုပါသလား?", "warning");
        if (confirmed) {
            setViaWarehouseShortcut(false);
            state.logout();
        }
    });

    document.querySelectorAll(".nav-item").forEach(btn => {
        btn.addEventListener("click", () => {
            const targetView = btn.dataset.view;

            // 1. Clicking "Main Warehouse" shortcut
            if (targetView === "warehouse") {
                const wh = getWarehouseBranch();
                if (!wh) {
                    ui.toast?.("ပင်မ ဂိုဒေါင် (Main Warehouse) မတွေ့ရှိပါ", "warning");
                    return;
                }
                if (!isCurrentLocationWarehouse() && state.currentBranch) {
                    rememberNonWarehouseBranch(state.currentBranch);
                }
                setViaWarehouseShortcut(true);
                applyBranchSelectionToTopbar(wh);
                navigateTo("inventory", { isWarehouseShortcut: true });
                return;
            }

            // 2. Clicking "Stock Balances" while inside Main Warehouse shortcut -> restore shop/ALL
            if (targetView === "inventory") {
                if (isCurrentLocationWarehouse() && isViaWarehouseShortcut() && state.canSwitchBranch()) {
                    const restoreTarget = getRestoreBranch({ forbidAll: false });
                    if (restoreTarget) {
                        applyBranchSelectionToTopbar(restoreTarget);
                    }
                }
                setViaWarehouseShortcut(false);
                navigateTo("inventory", { isWarehouseShortcut: false });
                return;
            }

            // 3. Opening Stock ကို နှိပ်ပါက Topbar ကို ဆိုင်ခွဲအားလုံး (ALL) သို့ အလိုအလျောက် ပြောင်းပေးခြင်း
            if (targetView === "opening_stock" && state.canSwitchBranch()) {
                setViaWarehouseShortcut(false);
                const allBranchObj = { id: "ALL", code: "ALL", name: "ဆိုင်ခွဲအားလုံး (ALL - Read Only)", type: "all" };
                state.setBranch(allBranchObj);
                const select = document.getElementById("global-branch-select");
                if (select) select.value = "ALL";
            }

            // 4. Clicking "Sale Counter (POS)" while Admin/Finance has Warehouse selected -> auto-switch to retail shop
            if (targetView === "pos" && isCurrentLocationWarehouse()) {
                if (state.canSwitchBranch()) {
                    const shopBranch = getRestoreBranch({ forbidAll: true });
                    if (shopBranch && !isWarehouseObj(shopBranch)) {
                        setViaWarehouseShortcut(false);
                        applyBranchSelectionToTopbar(shopBranch);
                        ui.toast?.info(`Main Warehouse တွင် POS မရှိသဖြင့် ${shopBranch.name} သို့ ပြောင်းလဲပေးထားပါသည်`);
                        navigateTo("pos");
                        return;
                    }
                }
                ui.toast?.("ပင်မ ဂိုဒေါင် (Main Warehouse) တွင် Sale Counter (POS) ရောင်းချခွင့် မရှိပါ", "warning");
                return;
            }

            if (!canAccessView(targetView)) {
                ui.toast?.("ဤစာမျက်နှာသို့ ဝင်ရောက်ခွင့် မရှိပါ", "warning");
                return;
            }

            navigateTo(targetView);
        });
    });
}

function setupGlobalKeyboardShortcuts() {
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            const confirmDialog = document.getElementById("global-confirm-dialog");
            if (confirmDialog && !confirmDialog.classList.contains("hidden")) {
                document.getElementById("btn-confirm-cancel")?.click();
                return;
            }

            const openModals = Array.from(
                document.querySelectorAll("#view-container .fixed.inset-0:not(.hidden)")
            );
            if (openModals.length > 0) {
                const topModal = openModals[openModals.length - 1];
                topModal.classList.add("hidden");
            }
        }
    });
}

function setupTopKpiClickEvents() {
    const kpi3Card = document.getElementById("kpi-3-value")?.closest("div.bg-white") || document.getElementById("kpi-3-value")?.parentElement;
    if (kpi3Card) {
        kpi3Card.classList.add("cursor-pointer", "hover:opacity-90", "transition");
        kpi3Card.title = "ယနေ့အရောင်းစာရင်း အသေးစိတ် ကြည့်ရှုရန် နှိပ်ပါ";
        kpi3Card.addEventListener("click", () => {
            if (currentActiveView === "pos") {
                document.getElementById("btn-open-today-sales")?.click();
            }
        });
    }
}

function setActiveNavButton(viewName, options = {}) {
    const isWarehouseActive = Boolean(options.isWarehouseShortcut) && viewName === "inventory";

    document.querySelectorAll(".nav-item").forEach(b => {
        const btnView = b.dataset.view;
        const allowed = canAccessView(btnView);
        const hideClass = allowed ? "" : "hidden ";

        const isSelected = (isWarehouseActive && btnView === "warehouse") ||
            (!isWarehouseActive && btnView === viewName);

        if (isSelected && allowed) {
            b.className = `${hideClass}nav-item active flex items-center gap-3 w-full px-3.5 py-2 rounded-xl transition bg-emerald-600 text-white shadow-md shadow-emerald-600/20 cursor-pointer`;
        } else {
            b.className = `${hideClass}nav-item flex items-center gap-3 w-full px-3.5 py-2 rounded-xl transition text-slate-400 hover:bg-slate-900 hover:text-white cursor-pointer`;
        }
    });
}

async function fetchViewHtml(viewName) {
    if (viewTemplateCache.has(viewName)) {
        return viewTemplateCache.get(viewName);
    }
    const res = await fetch(`views/${viewName}.html`);
    if (!res.ok) throw new Error("View not found");
    const html = await res.text();
    viewTemplateCache.set(viewName, html);
    return html;
}

async function showLoginView() {
    document.getElementById("app-layout")?.classList.add("hidden");
    const container = document.getElementById("login-container");
    if (!container) return;
    container.classList.remove("hidden");

    const html = await fetchViewHtml("login");
    container.innerHTML = html;
    initAuth();
}

function showAppLayout() {
    document.getElementById("login-container")?.classList.add("hidden");
    document.getElementById("app-layout")?.classList.remove("hidden");

    const user = state.user || {};
    const role = normalizeUserRole(user.role);

    const roleLabelMap = {
        admin: "Admin",
        finance: "Finance",
        branch_manager: "Branch Manager",
        cashier: "Cashier"
    };

    const displayName = role === "admin" ? "Admin" : (user.fullName || user.username || "User");
    const displayRole = roleLabelMap[role] || role;

    const nameEl = document.getElementById("user-name");
    const roleEl = document.getElementById("user-role");
    const initEl = document.getElementById("user-initial");

    if (nameEl) nameEl.textContent = displayName;
    if (roleEl) roleEl.textContent = displayRole;
    if (initEl) initEl.textContent = displayName.charAt(0).toUpperCase();

    setActiveNavButton(currentActiveView);
}

async function loadBranches() {
    const select = document.getElementById("global-branch-select");
    if (!select) return;

    try {
        const res = await api.get("/branches");
        const branches = res.data || [];
        state.branches = branches;
        select.innerHTML = "";

        const role = normalizeUserRole(state.user?.role);
        const canSelectAllBranches = role === "admin" || role === "finance";

        if (canSelectAllBranches && branches.length > 1) {
            const allOpt = document.createElement("option");
            allOpt.value = "ALL";
            allOpt.textContent = "🏢 ဆိုင်ခွဲအားလုံး (ALL - Read Only)";
            select.appendChild(allOpt);
        }

        // Admin နှင့် Finance များ စတင်ဝင်ရောက်ချိန်တွင် ဆိုင်ခွဲအားလုံး (ALL) အဖြစ် Auto သတ်မှတ်ပေးခြင်း
        if (branches.length > 0 && !state.currentBranch) {
            if (canSelectAllBranches) {
                const allBranchObj = { id: "ALL", code: "ALL", name: "ဆိုင်ခွဲအားလုံး (ALL - Read Only)", type: "all" };
                state.setBranch(allBranchObj);
            } else {
                const assignedBranch = branches.find(b => Number(b.id) === Number(state.user?.branchId)) || branches[0];
                state.setBranch(assignedBranch);
            }
        } else if (state.currentBranch && String(state.currentBranch.id).toUpperCase() !== "ALL") {
            const matched = branches.find(b => Number(b.id) === Number(state.currentBranch.id));
            if (matched) state.setBranch(matched);
        }

        if (!canSelectAllBranches && branches.length > 0) {
            const lockedBranch = branches.find(b => Number(b.id) === Number(state.user?.branchId)) || branches[0];
            state.setBranch(lockedBranch);
        }

        if (state.currentBranch && !isWarehouseObj(state.currentBranch)) {
            rememberNonWarehouseBranch(state.currentBranch);
        }

        branches.forEach(b => {
            const opt = document.createElement("option");
            opt.value = String(b.id);
            const prefix = isWarehouseObj(b) ? "🏭 " : "";
            opt.textContent = `${prefix}${b.name} (${b.code})`;
            if (String(state.currentBranch?.id) === String(b.id)) {
                opt.selected = true;
            }
            select.appendChild(opt);
        });

        if (canSelectAllBranches && String(state.currentBranch?.id) === "ALL") {
            select.value = "ALL";
        }

        select.disabled = !canSelectAllBranches;
        setActiveNavButton(currentActiveView);

        select.onchange = (e) => {
            const val = e.target.value;
            setViaWarehouseShortcut(false);

            if (val === "ALL" && canSelectAllBranches) {
                const allObj = { id: "ALL", code: "ALL", name: "ဆိုင်ခွဲအားလုံး (ALL)", type: "all" };
                rememberNonWarehouseBranch(allObj);
                state.setBranch(allObj);
                navigateTo(currentActiveView);
                return;
            }
            const b = branches.find(item => Number(item.id) === parseInt(val, 10));
            if (b) {
                if (!isWarehouseObj(b)) {
                    rememberNonWarehouseBranch(b);
                }
                state.setBranch(b);
                if (isWarehouseObj(b) && currentActiveView === "pos") {
                    ui.toast?.info("ပင်မ ဂိုဒေါင် (Main Warehouse) တွင် POS မရှိသဖြင့် Stock Balances သို့ ပြောင်းလဲပေးထားပါသည်");
                    navigateTo("inventory");
                } else {
                    navigateTo(currentActiveView);
                }
            }
        };
    } catch (err) {
        console.error("Failed to load branches:", err);
    }
}

/**
 * ALL View နှင့် Warehouse Banner Guard
 */
export function applyBranchWriteGuard(viewName = currentActiveView) {
    const container = document.getElementById("view-container");
    if (!container) return;

    document.getElementById("all-branch-readonly-banner")?.remove();
    document.getElementById("warehouse-context-banner")?.remove();

    const isAllView = String(state.currentBranch?.id || "").toUpperCase() === "ALL";
    if (isAllView && BRANCH_SCOPED_WRITE_VIEWS.has(viewName)) {
        const banner = document.createElement("div");
        banner.id = "all-branch-readonly-banner";
        banner.className = "mb-3 px-4 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400 text-xs font-bold flex items-center justify-between gap-2";
        banner.innerHTML = `
            <div class="flex items-center gap-2">
                <i class="fa-solid fa-eye text-sm"></i>
                <span>ဆိုင်ခွဲအားလုံး (ALL View - Read Only) ကြည့်ရှုနေပါသည်။ အသစ်သွင်းရန် သို့မဟုတ် စာရင်းပြင်ဆင်ရန် အပေါ်ညာဘက်မှ ဆိုင်ခွဲ (သို့မဟုတ် ဂိုဒေါင်) တစ်ခုကို တိကျစွာ ရွေးချယ်ပါ။</span>
            </div>
        `;
        container.prepend(banner);

        const writeSelectors = [
            "[data-branch-write]",
            "#btn-add-product",
            "#btn-open-product-modal",
            "#btn-import-csv",
            "#btn-bulk-import",
            "#btn-new-purchase",
            "#btn-add-purchase",
            "#btn-save-purchase",
            "#btn-checkout",
            "#btn-pos-pay",
            "#btn-add-cashbook",
            "#btn-open-add-modal",
            "#btn-new-entry",
            "#btn-add-transfer",
            "#btn-open-create-transfer",
            "#btn-new-transfer",
            "#btn-add-waste",
            "#btn-open-create-waste",
            "#btn-new-waste",
            "#btn-toolbar-issue-yarn",
            "#btn-issue-yarn",
            "#btn-new-adjustment"
        ];

        container.querySelectorAll(writeSelectors.join(",")).forEach(btn => {
            btn.disabled = true;
            btn.classList.add("opacity-50", "cursor-not-allowed", "pointer-events-none");
            btn.title = "ALL View တွင် စာရင်းသွင်း၍ မရပါ။ ဆိုင်ခွဲတစ်ခုကို ရွေးချယ်ပါ။";
        });
        return;
    }

    if (isCurrentLocationWarehouse() && (viewName === "inventory" || viewName === "yarn" || viewName === "transfers")) {
        const whBanner = document.createElement("div");
        whBanner.id = "warehouse-context-banner";
        whBanner.className = "mb-3 px-4 py-2 rounded-xl bg-blue-500/10 border border-blue-500/30 text-blue-600 dark:text-blue-400 text-xs font-bold flex items-center justify-between gap-2";
        whBanner.innerHTML = `
            <div class="flex items-center gap-2">
                <i class="fa-solid fa-warehouse text-sm"></i>
                <span>လက်ရှိ <b>Main Warehouse (ပင်မ ဂိုဒေါင်)</b> စတော့စာရင်းများကို စီမံနေပါသည်။ ချည်နှင့် အထည်များကို Purchases မှ အဝယ်သွင်းပြီး Stock Transfers မှတစ်ဆင့် ဆိုင်ခွဲများသို့ ဖြန့်ဝေနိုင်ပါသည်။</span>
            </div>
        `;
        container.prepend(whBanner);
    }
}

export function getLocalTodayDate() {
    const mmtMs = Date.now() + (390 * 60 * 1000);
    return new Date(mmtMs).toISOString().split("T")[0];
}

export async function refreshGlobalKPIs(viewOverride) {
    const view = viewOverride || currentActiveView;
    const globalKpiBar = document.getElementById("global-kpi-bar");

    if (view === "dashboard" || view === "system_setting") {
        globalKpiBar?.classList.add("hidden");
    } else {
        globalKpiBar?.classList.remove("hidden");
    }
}

export function setKPI(index, label, value, iconClass, colorTheme = "emerald") {
    const lblEl = document.getElementById(`kpi-${index}-label`);
    const valEl = document.getElementById(`kpi-${index}-value`);
    const icoEl = document.getElementById(`kpi-${index}-icon`);

    if (lblEl) lblEl.textContent = label;
    if (valEl) {
        valEl.textContent = Number(value || 0).toLocaleString();
        const colorMap = {
            emerald: "text-lg sm:text-xl md:text-2xl font-black text-emerald-600 dark:text-emerald-400 font-mono tracking-tight truncate",
            teal: "text-lg sm:text-xl md:text-2xl font-black text-teal-600 dark:text-teal-400 font-mono tracking-tight truncate",
            blue: "text-lg sm:text-xl md:text-2xl font-black text-blue-600 dark:text-blue-400 font-mono tracking-tight truncate",
            rose: "text-lg sm:text-xl md:text-2xl font-black text-rose-600 dark:text-rose-400 font-mono tracking-tight truncate",
            amber: "text-lg sm:text-xl md:text-2xl font-black text-amber-600 dark:text-amber-400 font-mono tracking-tight truncate",
            purple: "text-lg sm:text-xl md:text-2xl font-black text-purple-600 dark:text-purple-400 font-mono tracking-tight truncate",
            slate: "text-lg sm:text-xl md:text-2xl font-black text-slate-900 dark:text-white font-mono tracking-tight truncate"
        };
        valEl.className = colorMap[colorTheme] || colorMap.emerald;
    }
    if (icoEl) {
        if (iconClass) icoEl.className = `fa-solid ${iconClass}`;
        const iconWrapper = icoEl.parentElement;
        if (iconWrapper) {
            const bgMap = {
                emerald: "w-11 h-11 rounded-xl bg-emerald-500/10 text-emerald-500 flex items-center justify-center text-lg shrink-0",
                teal: "w-11 h-11 rounded-xl bg-teal-500/10 text-teal-500 flex items-center justify-center text-lg shrink-0",
                blue: "w-11 h-11 rounded-xl bg-blue-500/10 text-blue-500 flex items-center justify-center text-lg shrink-0",
                rose: "w-11 h-11 rounded-xl bg-rose-500/10 text-rose-500 flex items-center justify-center text-lg shrink-0",
                amber: "w-11 h-11 rounded-xl bg-amber-500/10 text-amber-500 flex items-center justify-center text-lg shrink-0",
                purple: "w-11 h-11 rounded-xl bg-purple-500/10 text-purple-500 flex items-center justify-center text-lg shrink-0",
                slate: "w-11 h-11 rounded-xl bg-slate-500/10 text-slate-500 flex items-center justify-center text-lg shrink-0"
            };
            iconWrapper.className = bgMap[colorTheme] || bgMap.emerald;
        }
    }
}

export async function navigateTo(viewName, options = {}) {
    if (viewName === "pos" && isCurrentLocationWarehouse()) {
        viewName = "inventory";
    }
    if (!canAccessView(viewName)) {
        viewName = "dashboard";
    }

    const isWhShortcut = Boolean(options.isWarehouseShortcut) && viewName === "inventory";
    currentActiveView = viewName;
    setActiveNavButton(viewName, { isWarehouseShortcut: isWhShortcut });

    const container = document.getElementById("view-container");
    const titleEl = document.getElementById("topbar-page-title");
    if (titleEl) {
        if (isWhShortcut) {
            titleEl.textContent = VIEW_TITLES.warehouse;
        } else {
            titleEl.textContent = VIEW_TITLES[viewName] || "GARMENT ERP";
        }
    }

    try {
        const html = await fetchViewHtml(viewName);
        container.innerHTML = html;

        await refreshGlobalKPIs(viewName);

        if (viewName === "dashboard") {
            await initDashboard();
        } else if (viewName === "pos") {
            await initPOS();
        } else if (viewName === "cashbook") {
            await initCashbook();
        } else if (viewName === "inventory") {
            await initInventory();
        } else if (viewName === "opening_stock") {
            await initOpeningStock();
        } else if (viewName === "yarn") {
            await initYarn();
        } else if (viewName === "customers") {
            await initCustomers();
        } else if (viewName === "purchases") {
            await initPurchases();
        } else if (viewName === "master_products") {
            await initMasterProducts();
        } else if (viewName === "waste") {
            await initWaste();
        } else if (viewName === "transfers") {
            await initTransfers();
        } else if (viewName === "stock_report") {
            await initStockReport();
        } else if (viewName === "system_setting") {
            await initSystemSetting();
        }

        applyBranchWriteGuard(viewName);
    } catch (err) {
        const safeTitle = escapeText(VIEW_TITLES[viewName] || viewName);
        const safeMsg = escapeText(err?.message || "Unknown Error");
        container.innerHTML = `
            <div class="h-full w-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 flex flex-col items-center justify-center text-slate-400">
                <i class="fa-solid fa-layer-group text-4xl text-emerald-500 mb-3"></i>
                <div class="text-base font-bold text-slate-700 dark:text-slate-200">${safeTitle}</div>
                <div class="text-xs mt-1">ဤမော်ဂျူးကို ဖွင့်လှစ်ရာတွင် အခက်အခဲရှိနေပါသည် (${safeMsg})</div>
            </div>`;
    }
}

function startClock() {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const update = () => {
        const clock = document.getElementById("live-clock");
        if (!clock) return;

        const now = new Date(Date.now() + (390 * 60 * 1000));
        const day = String(now.getUTCDate()).padStart(2, "0");
        const mon = months[now.getUTCMonth()];
        const yr = String(now.getUTCFullYear()).slice(-2);

        let hr = now.getUTCHours();
        const min = String(now.getUTCMinutes()).padStart(2, "0");
        const ampm = hr >= 12 ? "PM" : "AM";
        hr = hr % 12 || 12;

        clock.textContent = `${day} ${mon} ${yr} | ${hr}:${min} ${ampm}`;
    };
    update();
    setInterval(update, 1000);
}

function initTheme() {
    const themeBtn = document.getElementById("theme-toggle");
    const themeIcon = document.getElementById("theme-icon");

    const saved = localStorage.getItem("pos_theme") || "dark";
    if (saved === "dark") {
        document.documentElement.classList.add("dark");
        if (themeIcon) themeIcon.className = "fa-solid fa-sun text-base";
    } else {
        document.documentElement.classList.remove("dark");
        if (themeIcon) themeIcon.className = "fa-solid fa-moon text-base";
    }

    themeBtn?.addEventListener("click", () => {
        const isDark = document.documentElement.classList.toggle("dark");
        if (themeIcon) {
            themeIcon.className = isDark ? "fa-solid fa-sun text-base" : "fa-solid fa-moon text-base";
        }
        localStorage.setItem("pos_theme", isDark ? "dark" : "light");
    });
}
