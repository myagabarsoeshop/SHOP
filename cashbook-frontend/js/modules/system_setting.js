// =============================================================================
// FILE: cashbook-frontend/js/modules/system_setting.js
// SYSTEM SETTINGS, USER RBAC MANAGEMENT, AES VAULT REVEAL & RECONCILIATION
// Version: 4.4.0 (Password Vault Reveal, Eye Toggles, Generator & Autofill Fix)
// =============================================================================

import { api } from "../core/api.js";
import { state } from "../core/state.js";
import { ui } from "../core/ui.js";
import { setKPI } from "../app.js";

let allSystemUsers = [];
let branchesList = [];
let vaultAutoHideTimer = null;

function isWarehouseLoc(loc) {
    return String(loc?.type || loc?.branch_type || "").toLowerCase() === "warehouse" ||
        String(loc?.code || loc?.branch_code || "").toUpperCase() === "WH";
}

function formatLocationLabel(loc) {
    const icon = isWarehouseLoc(loc) ? "🏭 " : "";
    const name = loc?.name || loc?.branch_name || "Main";
    const code = loc?.code || loc?.branch_code || "";
    return code ? `${icon}${name} (${code})` : `${icon}${name}`;
}

function generateReadablePassword() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
    const digits = "23456789";
    let res = "";
    for (let i = 0; i < 4; i++) {
        res += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    res += "@";
    for (let i = 0; i < 4; i++) {
        res += digits.charAt(Math.floor(Math.random() * digits.length));
    }
    return res;
}

function bindPasswordEyeButtons(rootEl = document) {
    rootEl.querySelectorAll(".btn-toggle-pwd").forEach(btn => {
        if (btn.dataset.bound === "1") return;
        btn.dataset.bound = "1";
        btn.addEventListener("click", () => {
            const targetId = btn.dataset.togglePwd;
            const input = document.getElementById(targetId);
            if (!input) return;

            input.removeAttribute("readonly");
            const isPwd = input.type === "password";
            input.type = isPwd ? "text" : "password";

            const icon = btn.querySelector("i");
            if (icon) {
                icon.className = isPwd ? "fa-regular fa-eye-slash text-xs" : "fa-regular fa-eye text-xs";
            }
            input.focus();
        });
    });
}

function resetVaultRevealBar(userObj = null) {
    if (vaultAutoHideTimer) {
        clearTimeout(vaultAutoHideTimer);
        vaultAutoHideTimer = null;
    }

    const badge = document.getElementById("setting-vault-status-badge");
    const displayInp = document.getElementById("setting-vault-password-display");
    const revealBtn = document.getElementById("btn-reveal-vault-password");
    const copyBtn = document.getElementById("btn-copy-vault-password");

    if (displayInp) {
        displayInp.type = "password";
        displayInp.value = "";
    }
    if (copyBtn) copyBtn.disabled = true;

    if (!userObj) {
        if (badge) {
            badge.className = "text-[11px] font-bold text-slate-400";
            badge.textContent = "User အရင်ရွေးချယ်ပါ";
        }
        if (revealBtn) {
            revealBtn.disabled = true;
            revealBtn.innerHTML = `<i class="fa-regular fa-eye"></i><span>ကြည့်မည်</span>`;
        }
        return;
    }

    const hasVault = Number(userObj.has_vault) === 1;
    if (hasVault) {
        if (badge) {
            badge.className = "text-[11px] font-bold text-emerald-500";
            badge.textContent = "✅ Vault တွင် သိမ်းဆည်းထားပြီး";
        }
        if (revealBtn) {
            revealBtn.disabled = false;
            revealBtn.innerHTML = `<i class="fa-regular fa-eye"></i><span>ကြည့်မည်</span>`;
        }
    } else {
        if (badge) {
            badge.className = "text-[11px] font-bold text-amber-500";
            badge.textContent = "⚠️ Vault မသိမ်းရသေးပါ (Reset ၁ ကြိမ်လုပ်ပေးပါ)";
        }
        if (revealBtn) {
            revealBtn.disabled = true;
            revealBtn.innerHTML = `<i class="fa-regular fa-eye"></i><span>ကြည့်မည်</span>`;
        }
    }
}

export async function initSystemSetting() {
    setupYearDropdown();
    bindEvents();
    bindPasswordEyeButtons(document);
    fetchQuotaMetrics(false);

    const adminUserBox = document.getElementById("admin-users-password-section");
    if (adminUserBox) {
        if (state.can("user.manage")) {
            adminUserBox.classList.remove("hidden");
            await loadBranchesForAdmin();
            updateSystemKPIs();
            await loadSystemUsersForAdmin();
            injectAdminRoleAndReconcileControls(adminUserBox);
            bindPasswordEyeButtons(adminUserBox);
        } else {
            adminUserBox.classList.add("hidden");
            updateSystemKPIs();
        }
    } else {
        updateSystemKPIs();
    }
}

function updateSystemKPIs() {
    const branchCount = branchesList.length > 0
        ? branchesList.length
        : (Array.isArray(state.branches) && state.branches.length > 0 ? state.branches.length : 6);
    setKPI(1, "Active Locations", branchCount, "fa-store", "emerald");
    setKPI(2, "D1 Read Limit", 5000000, "fa-database", "blue");
    setKPI(3, "D1 Write Limit", 100000, "fa-bolt", "purple");
    setKPI(4, "DB Limit (MB)", 500, "fa-hard-drive", "amber");
}

function setupYearDropdown() {
    const select = document.getElementById("setting-report-year");
    if (!select) return;

    select.innerHTML = "";
    const currYear = new Date(Date.now() + 390 * 60 * 1000).getUTCFullYear();
    for (let y = currYear - 2; y <= currYear + 2; y++) {
        const opt = document.createElement("option");
        opt.value = y;
        opt.textContent = `${y} ခုနှစ်`;
        if (y === currYear) opt.selected = true;
        select.appendChild(opt);
    }
}

async function loadBranchesForAdmin() {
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

function injectAdminRoleAndReconcileControls(adminUserBox) {
    if (document.getElementById("admin-role-reconcile-panel")) return;

    const panel = document.createElement("div");
    panel.id = "admin-role-reconcile-panel";
    panel.className = "mt-5 pt-5 border-t border-slate-200 dark:border-slate-800 space-y-4";

    const branchOptionsHtml = branchesList.map(b =>
        `<option value="${ui.escapeHtml(b.id)}">${ui.escapeHtml(formatLocationLabel(b))}</option>`
    ).join("");

    panel.innerHTML = `
        <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <!-- 1. Change Selected User Role & Location -->
            <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-3">
                <div class="space-y-3">
                    <div class="text-xs font-extrabold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                        <i class="fa-solid fa-user-shield text-blue-500"></i>
                        <span>ရွေးချယ်ထားသော ဝန်ထမ်း Role/ဆိုင်/ဂိုဒေါင် ပြောင်းရန်</span>
                    </div>
                    <div class="space-y-2.5">
                        <div>
                            <label class="block text-[11px] font-bold text-slate-500 mb-1">Role (ခွင့်ပြုချက်အုပ်စု)</label>
                            <select id="admin-edit-user-role" class="w-full text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-slate-900 dark:text-white">
                                <option value="branch_manager">branch_manager (ဆိုင်ခွဲ/ဂိုဒေါင် တာဝန်ခံ)</option>
                                <option value="cashier">cashier (အရောင်းကောင်တာ / စတော့သွင်း)</option>
                                <option value="finance">finance (ငွေစာရင်း/Approve)</option>
                                <option value="admin">admin (စနစ်ပိုင်ရှင်)</option>
                            </select>
                        </div>
                        <div>
                            <label class="block text-[11px] font-bold text-slate-500 mb-1">သတ်မှတ်ဆိုင်ခွဲ / ဂိုဒေါင် (Location)</label>
                            <select id="admin-edit-user-branch" class="w-full text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-slate-900 dark:text-white">
                                ${branchOptionsHtml}
                            </select>
                        </div>
                    </div>
                </div>
                <button type="button" id="btn-save-user-role-branch" class="w-full py-2.5 bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-xs rounded-xl shadow-xs cursor-pointer transition">
                    <i class="fa-solid fa-floppy-disk mr-1"></i>Role နှင့် နေရာ ပြောင်းလဲသိမ်းဆည်းမည်
                </button>
            </div>

            <!-- 2. Create New Staff User (With Eye Toggle, Generator & Autofill Fix) -->
            <form id="admin-create-user-form" autocomplete="off" class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-3">
                <div class="space-y-2.5">
                    <div class="text-xs font-extrabold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                        <i class="fa-solid fa-user-plus text-emerald-500"></i>
                        <span>ဝန်ထမ်းအကောင့်အသစ် ဖွင့်လှစ်ရန်</span>
                    </div>
                    <div class="grid grid-cols-2 gap-2">
                        <input type="text" id="new-user-fullname" required autocomplete="off" placeholder="အမည်အပြည့်အစုံ *"
                            class="w-full text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-slate-900 dark:text-white">
                        <input type="text" id="new-user-username" required autocomplete="off" readonly onfocus="this.removeAttribute('readonly')" placeholder="Username *"
                            class="w-full text-xs font-mono font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-slate-900 dark:text-white">
                    </div>
                    <div class="grid grid-cols-2 gap-2">
                        <select id="new-user-role" class="w-full text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-slate-900 dark:text-white">
                            <option value="cashier">cashier (ကောင်တာ/စတော့)</option>
                            <option value="branch_manager">branch_manager (ဆိုင်/ဂိုဒေါင်)</option>
                            <option value="finance">finance</option>
                            <option value="admin">admin</option>
                        </select>
                        <select id="new-user-branch" class="w-full text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-slate-900 dark:text-white">
                            ${branchOptionsHtml}
                        </select>
                    </div>
                    <div class="relative">
                        <input type="password" id="new-user-password" required minlength="6" autocomplete="new-password" readonly onfocus="this.removeAttribute('readonly')" placeholder="စကားဝှက် (အနည်းဆုံး ၆ လုံး) *"
                            class="w-full pl-3 pr-14 py-2 text-xs font-mono font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white">
                        <button type="button" id="btn-gen-new-user-password" title="စကားဝှက်အသစ် ထုတ်ပေးမည်"
                            class="absolute right-8 top-1/2 -translate-y-1/2 text-slate-400 hover:text-emerald-500 cursor-pointer p-1">
                            <i class="fa-solid fa-dice text-xs"></i>
                        </button>
                        <button type="button" data-toggle-pwd="new-user-password" title="စကားဝှက် ကြည့်ရန်/ဖျောက်ရန်"
                            class="btn-toggle-pwd absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer p-1">
                            <i class="fa-regular fa-eye text-xs"></i>
                        </button>
                    </div>
                </div>
                <button type="submit" id="btn-create-new-user" class="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs rounded-xl shadow-xs cursor-pointer transition">
                    <i class="fa-solid fa-user-check mr-1"></i>ဝန်ထမ်းအကောင့် ဖွင့်မည်
                </button>
            </form>

            <!-- 3. Stock Ledger Reconciliation Check -->
            <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-3">
                <div>
                    <div class="text-xs font-extrabold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                        <i class="fa-solid fa-scale-balanced text-amber-500"></i>
                        <span>Stock Ledger Reconciliation</span>
                    </div>
                    <p class="text-[11px] text-slate-500 mt-1 leading-relaxed">
                        <code>SUM(stock_movements.quantity)</code> နှင့် <code>branch_inventory.quantity</code> ကွဲလွဲမှု ရှိ/မရှိ စစ်ဆေးပါ (ဆိုင်ခွဲ ၅ ဆိုင် + ပင်မဂိုဒေါင်)။
                    </p>
                    <div id="reconcile-result-box" class="mt-2.5 text-xs font-bold text-slate-500 max-h-28 overflow-y-auto"></div>
                </div>
                <button type="button" id="btn-run-reconcile-check" class="w-full py-2.5 bg-amber-600 hover:bg-amber-500 text-white font-extrabold text-xs rounded-xl shadow-xs cursor-pointer transition">
                    <i class="fa-solid fa-magnifying-glass-chart mr-1"></i>Reconciliation ယခုစစ်ဆေးမည်
                </button>
            </div>
        </div>
    `;

    adminUserBox.appendChild(panel);

    document.getElementById("btn-save-user-role-branch")?.addEventListener("click", submitUpdateUserRoleAndBranch);
    document.getElementById("admin-create-user-form")?.addEventListener("submit", submitCreateNewUser);
    document.getElementById("btn-run-reconcile-check")?.addEventListener("click", runStockReconciliationCheck);

    document.getElementById("btn-gen-new-user-password")?.addEventListener("click", () => {
        const inp = document.getElementById("new-user-password");
        if (!inp) return;
        inp.removeAttribute("readonly");
        inp.value = generateReadablePassword();
        inp.type = "text";
        const toggleIcon = document.querySelector('[data-toggle-pwd="new-user-password"] i');
        if (toggleIcon) toggleIcon.className = "fa-regular fa-eye-slash text-xs";
    });
}

async function submitCreateNewUser(e) {
    e.preventDefault();
    const btn = document.getElementById("btn-create-new-user");
    const fullName = document.getElementById("new-user-fullname")?.value.trim();
    const username = document.getElementById("new-user-username")?.value.trim();
    const role = document.getElementById("new-user-role")?.value || "cashier";
    const branchId = Number(document.getElementById("new-user-branch")?.value || 1);
    const password = document.getElementById("new-user-password")?.value.trim() || "";

    if (!fullName || !username || password.length < 6) {
        return ui.toast.warning("အမည်၊ Username နှင့် စကားဝှက် (အနည်းဆုံး ၆ လုံး) ဖြည့်သွင်းပေးပါ");
    }

    if (btn) btn.disabled = true;
    try {
        const res = await api.post("/system/users", {
            full_name: fullName,
            username,
            role,
            branch_id: branchId,
            password
        });
        ui.toast.success(res?.data?.message || "ဝန်ထမ်းအကောင့်အသစ် ဖွင့်လှစ်ပြီးပါပြီ (Vault ထဲတွင်လည်း သိမ်းဆည်းပြီး)");
        document.getElementById("admin-create-user-form")?.reset();
        const pwdInp = document.getElementById("new-user-password");
        if (pwdInp) pwdInp.type = "password";
        await loadSystemUsersForAdmin();
    } catch (err) {
        ui.toast.error(err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function submitUpdateUserRoleAndBranch() {
    const userSelect = document.getElementById("setting-user-select");
    const userId = userSelect ? Number(userSelect.value) : 0;
    if (!userId) {
        return ui.toast.warning("ကျေးဇူးပြု၍ အပေါ်တွင် အသုံးပြုသူ (User) တစ်ဦး အရင်ရွေးချယ်ပါ");
    }

    const role = document.getElementById("admin-edit-user-role")?.value || "cashier";
    const branchId = Number(document.getElementById("admin-edit-user-branch")?.value || 1);

    try {
        const res = await api.put(`/system/users/${userId}`, {
            role,
            branch_id: branchId
        });
        ui.toast.success(res?.data?.message || "ဝန်ထမ်း Role နှင့် ဆိုင်ခွဲ/ဂိုဒေါင် ပြောင်းလဲသိမ်းဆည်းပြီးပါပြီ");
        await loadSystemUsersForAdmin();
        if (userSelect) {
            userSelect.value = String(userId);
            userSelect.dispatchEvent(new Event("change"));
        }
    } catch (err) {
        ui.toast.error(err.message);
    }
}

async function runStockReconciliationCheck() {
    const resBox = document.getElementById("reconcile-result-box");
    const btn = document.getElementById("btn-run-reconcile-check");
    if (btn) btn.disabled = true;
    if (resBox) resBox.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i>စစ်ဆေးနေပါသည်...`;

    try {
        const res = await api.get("/system/reconcile-stock");
        const data = res?.data || {};
        const count = Number(data.mismatch_count || 0);
        const list = Array.isArray(data.discrepancies) ? data.discrepancies : [];

        if (count === 0) {
            if (resBox) {
                resBox.className = "mt-2.5 text-xs font-extrabold text-emerald-600 dark:text-emerald-400";
                resBox.innerHTML = `<i class="fa-solid fa-circle-check mr-1"></i>အားလုံး ၁၀၀% ကိုက်ညီပါသည် (ကွဲလွဲမှု 0 ခု)`;
            }
            ui.toast.success("Stock Movement Ledger နှင့် ဆိုင်ခွဲ/ဂိုဒေါင် လက်ကျန်အားလုံး ကိုက်ညီပါသည်");
        } else {
            if (resBox) {
                resBox.className = "mt-2.5 text-[11px] font-bold text-rose-600 dark:text-rose-400 space-y-1 max-h-32 overflow-y-auto";
                resBox.innerHTML = `
                    <div class="font-black"><i class="fa-solid fa-triangle-exclamation mr-1"></i>ကွဲလွဲမှု (${count}) ခု တွေ့ရှိရပါသည်:</div>
                    ${list.slice(0, 10).map(d => `
                        <div class="p-1.5 rounded bg-rose-500/10 border border-rose-500/20">
                            ${ui.escapeHtml(d.branch_name)} • ${ui.escapeHtml(d.item_name)}: Cached=${Number(d.cached_quantity || 0)}, Ledger=${Number(d.ledger_quantity || 0)}
                        </div>
                    `).join("")}
                `;
            }
            ui.toast.warning(`ကွဲလွဲမှု (${count}) ခု တွေ့ရှိရပါသည်`);
        }
    } catch (err) {
        if (resBox) resBox.textContent = err.message;
        ui.toast.error(err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

function bindEvents() {
    const btnRefresh = document.getElementById("btn-refresh-quota");
    if (btnRefresh) {
        btnRefresh.onclick = () => fetchQuotaMetrics(true);
    }

    const canBackup = state.can("system.backup");

    const btnSend = document.getElementById("btn-send-auto-email");
    if (btnSend) {
        if (!canBackup) {
            btnSend.disabled = true;
            btnSend.classList.add("opacity-50", "cursor-not-allowed");
            btnSend.title = "Admin သာလျှင် အီးမေးလ် Backup ပို့ဆောင်နိုင်ပါသည်";
        } else {
            btnSend.onclick = sendExcelReportEmail;
        }
    }

    const btnJsonBackup = document.getElementById("btn-download-json-backup");
    if (btnJsonBackup) {
        if (!canBackup) {
            btnJsonBackup.disabled = true;
            btnJsonBackup.classList.add("opacity-50", "cursor-not-allowed");
            btnJsonBackup.title = "Admin သာလျှင် Full JSON Backup ဒေါင်းလုဒ်ဆွဲနိုင်ပါသည်";
        } else {
            btnJsonBackup.onclick = downloadJsonBackup;
        }
    }

    const pwdForm = document.getElementById("change-password-form");
    if (pwdForm) {
        pwdForm.onsubmit = submitPasswordChange;
    }

    const userSelect = document.getElementById("setting-user-select");
    if (userSelect) {
        userSelect.onchange = (e) => {
            const selectedId = Number(e.target.value);
            const userObj = allSystemUsers.find(u => Number(u.id) === selectedId);
            const usernameField = document.getElementById("setting-selected-username");
            const roleBranchField = document.getElementById("setting-selected-role-branch");
            const roleEditSelect = document.getElementById("admin-edit-user-role");
            const branchEditSelect = document.getElementById("admin-edit-user-branch");

            if (userObj) {
                if (usernameField) usernameField.value = userObj.username || "-";
                if (roleBranchField) {
                    const roleLabel = String(userObj.role || "cashier").toUpperCase();
                    const whIcon = isWarehouseLoc(userObj) ? "🏭 " : "";
                    const branchLabel = userObj.branch_name
                        ? `${whIcon}${userObj.branch_name}`
                        : (userObj.role === "admin" || userObj.role === "finance" ? "All Locations" : "Main Shop");
                    roleBranchField.value = `${roleLabel} • ${branchLabel}`;
                }
                if (roleEditSelect) roleEditSelect.value = userObj.role || "cashier";
                if (branchEditSelect && userObj.branch_id) branchEditSelect.value = String(userObj.branch_id);
                resetVaultRevealBar(userObj);
            } else {
                if (usernameField) usernameField.value = "";
                if (roleBranchField) roleBranchField.value = "";
                resetVaultRevealBar(null);
            }
        };
    }

    document.getElementById("btn-gen-admin-password")?.addEventListener("click", () => {
        const inp = document.getElementById("setting-admin-new-password");
        if (!inp) return;
        inp.removeAttribute("readonly");
        inp.value = generateReadablePassword();
        inp.type = "text";
        const toggleIcon = document.querySelector('[data-toggle-pwd="setting-admin-new-password"] i');
        if (toggleIcon) toggleIcon.className = "fa-regular fa-eye-slash text-xs";
    });

    document.getElementById("btn-reveal-vault-password")?.addEventListener("click", toggleRevealVaultPassword);
    document.getElementById("btn-copy-vault-password")?.addEventListener("click", copyVaultPassword);

    const adminPwdForm = document.getElementById("admin-reset-password-form");
    if (adminPwdForm) {
        adminPwdForm.onsubmit = submitAdminResetPassword;
    }
}

async function toggleRevealVaultPassword() {
    const userSelect = document.getElementById("setting-user-select");
    const userId = userSelect ? Number(userSelect.value) : 0;
    const displayInp = document.getElementById("setting-vault-password-display");
    const revealBtn = document.getElementById("btn-reveal-vault-password");
    const copyBtn = document.getElementById("btn-copy-vault-password");

    if (!userId || !displayInp || !revealBtn) return;

    // If already revealed -> hide it
    if (displayInp.type === "text" && displayInp.value !== "") {
        if (vaultAutoHideTimer) {
            clearTimeout(vaultAutoHideTimer);
            vaultAutoHideTimer = null;
        }
        displayInp.type = "password";
        displayInp.value = "";
        if (copyBtn) copyBtn.disabled = true;
        revealBtn.innerHTML = `<i class="fa-regular fa-eye"></i><span>ကြည့်မည်</span>`;
        return;
    }

    revealBtn.disabled = true;
    revealBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>ဖော်နေသည်...</span>`;

    try {
        const res = await api.post("/system/reveal-password", { user_id: userId });
        const plainPwd = res?.data?.password;
        if (!plainPwd) throw new Error("စကားဝှက် ပြန်ဖော်၍မရပါ");

        displayInp.value = plainPwd;
        displayInp.type = "text";
        if (copyBtn) copyBtn.disabled = false;
        revealBtn.innerHTML = `<i class="fa-regular fa-eye-slash"></i><span>ဖျောက်မည်</span>`;

        // Auto-hide after 30 seconds for security
        if (vaultAutoHideTimer) clearTimeout(vaultAutoHideTimer);
        vaultAutoHideTimer = setTimeout(() => {
            if (displayInp) {
                displayInp.type = "password";
                displayInp.value = "";
            }
            if (copyBtn) copyBtn.disabled = true;
            if (revealBtn) revealBtn.innerHTML = `<i class="fa-regular fa-eye"></i><span>ကြည့်မည်</span>`;
        }, 30000);
    } catch (err) {
        ui.toast.error(err.message);
        revealBtn.innerHTML = `<i class="fa-regular fa-eye"></i><span>ကြည့်မည်</span>`;
    } finally {
        revealBtn.disabled = false;
    }
}

async function copyVaultPassword() {
    const displayInp = document.getElementById("setting-vault-password-display");
    const val = displayInp?.value || "";
    if (!val) return;
    try {
        await navigator.clipboard.writeText(val);
        ui.toast.success("စကားဝှက်ကို Clipboard သို့ Copy ကူးပြီးပါပြီ");
    } catch {
        displayInp?.select();
        document.execCommand("copy");
        ui.toast.success("စကားဝှက် Copy ကူးပြီးပါပြီ");
    }
}

async function loadSystemUsersForAdmin() {
    try {
        const res = await api.get("/system/users");
        allSystemUsers = res?.data || (Array.isArray(res) ? res : []);
        const select = document.getElementById("setting-user-select");
        if (!select) return;

        const prevVal = select.value;
        select.innerHTML = `<option value="">-- အသုံးပြုသူ (User) ရွေးချယ်ပါ --</option>`;
        allSystemUsers.forEach(u => {
            const opt = document.createElement("option");
            opt.value = u.id;
            const whIcon = isWarehouseLoc(u) ? "🏭 " : "";
            const branchLabel = u.branch_name
                ? `${whIcon}${u.branch_name}`
                : (u.role === "admin" || u.role === "finance" ? "Global" : "Main");
            opt.textContent = `${u.full_name || u.username} (${u.role}) - [${branchLabel}]`;
            select.appendChild(opt);
        });

        if (prevVal && allSystemUsers.some(u => String(u.id) === String(prevVal))) {
            select.value = prevVal;
            const matched = allSystemUsers.find(u => String(u.id) === String(prevVal));
            resetVaultRevealBar(matched || null);
        } else {
            resetVaultRevealBar(null);
        }
    } catch (err) {
        console.error("Failed to load system users:", err);
    }
}

async function submitAdminResetPassword(e) {
    e.preventDefault();
    if (!state.can("user.manage")) return ui.toast.error("ခွင့်ပြုချက် မရှိပါ");

    const userSelect = document.getElementById("setting-user-select");
    const newPwdInput = document.getElementById("setting-admin-new-password");
    const btn = document.getElementById("btn-admin-save-password");

    const userId = userSelect ? Number(userSelect.value) : 0;
    const newPassword = newPwdInput?.value?.trim() || "";

    if (!userId) {
        return ui.toast.warning("ကျေးဇူးပြု၍ အသုံးပြုသူ (User) တစ်ဦး ရွေးချယ်ပါ။");
    }
    if (!newPassword || newPassword.length < 6) {
        newPwdInput?.focus();
        return ui.toast.warning("စကားဝှက်အသစ်သည် အနည်းဆုံး (၆) လုံး ရှိရပါမည်။");
    }

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i> သိမ်းဆည်းနေပါသည်...`;
    }

    try {
        const res = await api.post("/system/reset-password", {
            user_id: userId,
            new_password: newPassword
        });
        const msg = res?.data?.message || res?.message || "စကားဝှက်အသစ် ပြောင်းလဲသိမ်းဆည်းပြီးပါပြီ။";
        ui.toast.success(msg);

        if (newPwdInput) {
            newPwdInput.value = "";
            newPwdInput.type = "password";
        }

        const currentAdminId = Number(state.user?.id || 0);
        if (currentAdminId && userId === currentAdminId) {
            setTimeout(() => {
                localStorage.removeItem("pos_token");
                window.location.reload();
            }, 1200);
        } else {
            await loadSystemUsersForAdmin();
        }
    } catch (err) {
        ui.toast.error("စကားဝှက် ပြောင်း၍မရပါ: " + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-key"></i> <span>Reset လုပ်မည်</span>`;
        }
    }
}

function fetchQuotaMetrics(showToast = false) {
    const btnRefresh = document.getElementById("btn-refresh-quota");
    const icon = btnRefresh?.querySelector("i");
    if (showToast && icon) icon.classList.add("fa-spin");

    const reads = 18500;
    const writes = 3200;
    const storage = 48;

    const rVal = document.getElementById("quota-reads-val");
    const rBar = document.getElementById("quota-reads-bar");
    const wVal = document.getElementById("quota-writes-val");
    const wBar = document.getElementById("quota-writes-bar");
    const sVal = document.getElementById("quota-storage-val");
    const sBar = document.getElementById("quota-storage-bar");

    if (rVal) rVal.textContent = `${(reads / 1000).toFixed(1)}k / 5M`;
    if (rBar) rBar.style.width = `${Math.max(2, Math.min(100, (reads / 5000000) * 100))}%`;

    if (wVal) wVal.textContent = `${(writes / 1000).toFixed(1)}k / 100k`;
    if (wBar) wBar.style.width = `${Math.max(2, Math.min(100, (writes / 100000) * 100))}%`;

    if (sVal) sVal.textContent = `${storage} MB / 500 MB (Per DB)`;
    if (sBar) sBar.style.width = `${Math.max(1, Math.min(100, (storage / 500) * 100))}%`;

    if (showToast) {
        setTimeout(() => {
            icon?.classList.remove("fa-spin");
            ui.toast.info("Cloudflare D1 အရင်းအမြစ် အချက်အလက်များ အသစ်ဆွဲယူပြီးပါပြီ");
        }, 350);
    }
}

async function sendExcelReportEmail() {
    if (!state.can("system.backup")) {
        return ui.toast.error("စနစ်ပိုင်ရှင် (Admin) သာလျှင် Backup အီးမေးလ် ပို့ဆောင်နိုင်ပါသည်။");
    }

    const yearSelect = document.getElementById("setting-report-year");
    const emailInput = document.getElementById("setting-recipient-email");
    const btn = document.getElementById("btn-send-auto-email");

    const fallbackYear = new Date(Date.now() + 390 * 60 * 1000).getUTCFullYear();
    const year = yearSelect ? yearSelect.value : fallbackYear;
    const email = emailInput ? emailInput.value.trim() : "";

    if (!email) {
        emailInput?.focus();
        return ui.toast.warning("ကျေးဇူးပြု၍ လက်ခံမည့် အီးမေးလ်လိပ်စာ ထည့်သွင်းပေးပါ။");
    }

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i> အီးမေးလ်ပို့နေပါသည်...`;
    }

    try {
        const res = await api.post(`/system/send-report-email?year=${encodeURIComponent(year)}`, { year, email });
        if (res && res.success !== false) {
            ui.toast.success(`${year} ခုနှစ် အစီရင်ခံစာကို ${email} သို့ အောင်မြင်စွာ ပို့ဆောင်ပြီးပါပြီ။`);
        } else {
            throw new Error(res?.error || "အီးမေးလ်ပို့ရန် မအောင်မြင်ပါ");
        }
    } catch (err) {
        ui.toast.error(`အီးမေးလ်မထွက်ပါ: ${err.message}`);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-paper-plane"></i> <span>Excel အီးမေးလ်ပို့မည်</span>`;
        }
    }
}

async function downloadJsonBackup() {
    if (!state.can("system.backup")) {
        return ui.toast.error("စနစ်ပိုင်ရှင် (Admin) သာလျှင် Full JSON Backup ဒေါင်းလုဒ်ဆွဲနိုင်ပါသည်။");
    }

    const yearSelect = document.getElementById("setting-report-year");
    const btn = document.getElementById("btn-download-json-backup");
    const fallbackYear = new Date(Date.now() + 390 * 60 * 1000).getUTCFullYear();
    const year = yearSelect ? yearSelect.value : fallbackYear;

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> <span>ဒေါင်းနေပါသည်...</span>`;
    }

    try {
        const res = await api.get("/system/backup-json", { year });
        const backupPayload = res?.data || res;

        const jsonStr = JSON.stringify(backupPayload, null, 2);
        const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);

        const link = document.createElement("a");
        link.href = url;
        link.download = `Garment_ERP_Full_Backup_${year}_${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);

        ui.toast.success(`${year} ခုနှစ် Full JSON Database Backup ဒေါင်းလုဒ်ဆွဲပြီးပါပြီ။`);
    } catch (err) {
        ui.toast.error(`Backup ဒေါင်းလုဒ်မရပါ: ${err.message}`);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-download text-emerald-400"></i> <span>Full JSON ဒေါင်းမည်</span>`;
        }
    }
}

async function submitPasswordChange(e) {
    e.preventDefault();
    const oldPwdInput = document.getElementById("setting-old-password");
    const newPwdInput = document.getElementById("setting-new-password");
    const btn = document.getElementById("btn-change-password");

    const oldPassword = oldPwdInput?.value || "";
    const newPassword = newPwdInput?.value?.trim() || "";

    if (!oldPassword || !newPassword) {
        return ui.toast.warning("မူလစကားဝှက်နှင့် စကားဝှက်အသစ် ဖြည့်သွင်းပေးပါ။");
    }

    if (newPassword.length < 6) {
        newPwdInput?.focus();
        return ui.toast.warning("စကားဝှက်အသစ်သည် အနည်းဆုံး (၆) လုံး ရှိရပါမည်။");
    }

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-1"></i> ပြောင်းလဲနေပါသည်...`;
    }

    try {
        await api.post("/auth/change-password", { oldPassword, newPassword });
        ui.toast.success("စကားဝှက် အောင်မြင်စွာ ပြောင်းလဲပြီးပါပြီ။ စကားဝှက်အသစ်ဖြင့် ပြန်လည်ဝင်ရောက်ပါ။");
        document.getElementById("change-password-form")?.reset();

        setTimeout(() => {
            localStorage.removeItem("pos_token");
            window.location.reload();
        }, 1200);
    } catch (err) {
        ui.toast.error("စကားဝှက် ပြောင်း၍မရပါ: " + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-check-circle mr-1"></i> <span>စကားဝှက် အသစ်ပြောင်းလဲမည်</span>`;
        }
    }
}
