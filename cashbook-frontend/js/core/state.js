// =============================================================================
// FILE: cashbook-frontend/js/core/state.js
// GLOBAL APPLICATION STATE, RBAC PERMISSION HELPERS & STRICT BRANCH SCOPING
// Version: 4.2.0 (Adds Warehouse Type State & Cashier Stock Entry Permissions)
// =============================================================================

function safeParse(key) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch {
        localStorage.removeItem(key);
        return null;
    }
}

export function normalizeRole(rawRole) {
    const r = String(rawRole || "cashier").trim().toLowerCase();
    if (r === "manager") return "branch_manager";
    if (["admin", "finance", "branch_manager", "cashier"].includes(r)) return r;
    return "cashier";
}

/**
 * Frontend UX Permission Matrix (Matches Backend utils.js v4.2.0)
 */
const FRONTEND_PERMISSIONS = {
    "product.create": ["admin", "finance"],
    "product.update": ["admin", "finance"],
    "product.delete": ["admin", "finance"],
    "product.bulk_import": ["admin", "finance"],
    "product.view_cost": ["admin", "finance", "branch_manager"],

    // All staff (including cashier) can enter opening stock directly without approval wait
    "opening.create": ["admin", "finance", "branch_manager", "cashier"],
    "opening.submit": ["admin", "finance", "branch_manager", "cashier"],
    "opening.delete": ["admin", "finance", "branch_manager", "cashier"],
    "opening.approve": ["admin", "finance"],
    "opening.reject": ["admin", "finance"],

    "adjustment.create": ["admin", "finance", "branch_manager", "cashier"],
    "adjustment.submit": ["admin", "finance", "branch_manager", "cashier"],
    "adjustment.approve": ["admin", "finance"],
    "adjustment.approve_high_value": ["admin"],
    "adjustment.reject": ["admin", "finance"],

    "transfer.create": ["admin", "finance", "branch_manager"],
    "transfer.dispatch": ["admin", "finance", "branch_manager"],
    "transfer.receive": ["admin", "finance", "branch_manager", "cashier"],
    "transfer.cancel": ["admin", "finance", "branch_manager"],

    "waste.create": ["admin", "finance", "branch_manager"],
    "waste.delete": ["admin", "finance"],
    "yarn.issue": ["admin", "finance", "branch_manager"],

    "purchase.view": ["admin", "finance", "branch_manager"],
    "purchase.create": ["admin", "finance", "branch_manager"],
    "purchase.update": ["admin", "finance", "branch_manager"],
    "purchase.void": ["admin", "finance", "branch_manager"],
    "pos.sale": ["admin", "finance", "branch_manager", "cashier"],
    "pos.void": ["admin", "finance", "branch_manager"],
    "pos.override_price": ["admin", "finance"],

    "cashbook.write": ["admin", "finance", "branch_manager", "cashier"],
    "cashbook.delete": ["admin", "finance"],
    "customer.write": ["admin", "finance", "branch_manager", "cashier"],
    "customer.edit_credit_limit": ["admin", "finance"],
    "customer.delete": ["admin", "finance"],

    "user.manage": ["admin"],
    "system.backup": ["admin"],
    "record.delete": ["admin", "finance"]
};

const initialUser = safeParse("pos_user");
if (initialUser) {
    initialUser.role = normalizeRole(initialUser.role);
}

const initialBranch = safeParse("pos_branch");

export const state = {
    user: initialUser,
    currentBranch: initialBranch,
    branches: [],
    cart: [],

    getRole() {
        return normalizeRole(this.user?.role);
    },

    can(permission) {
        if (!this.user) return false;
        const role = this.getRole();
        const allowed = FRONTEND_PERMISSIONS[permission];
        if (!allowed) return role === "admin";
        return allowed.includes(role);
    },

    setUser(userData) {
        if (userData) {
            const role = normalizeRole(userData.role);
            const assignedBranchId = Number(userData.branchId || userData.branch_id || 1);
            const branchType = userData.branchType || userData.branch_type || "main_hub";

            const normalizedUser = {
                ...userData,
                id: Number(userData.id || 1),
                username: userData.username,
                fullName: userData.fullName || userData.full_name || userData.name || userData.username,
                role,
                branchId: assignedBranchId,
                branch_id: assignedBranchId,
                branchCode: userData.branchCode || userData.branch_code || "MAIN",
                branchName: userData.branchName || userData.branch_name || "Main Home Shop (အိမ်ဆိုင်)",
                branchType
            };

            this.user = normalizedUser;
            localStorage.setItem("pos_user", JSON.stringify(normalizedUser));

            this.setBranch({
                id: normalizedUser.branchId,
                code: normalizedUser.branchCode,
                name: normalizedUser.branchName,
                type: normalizedUser.branchType
            });
        } else {
            this.user = null;
            this.currentBranch = null;
            this.branches = [];
            this.cart = [];
            localStorage.removeItem("pos_user");
            localStorage.removeItem("pos_branch");
            localStorage.removeItem("pos_branch_id");
            localStorage.removeItem("pos_token");
        }
    },

    setBranch(branchData) {
        if (!branchData) return;

        const role = this.getRole();
        const canSelectAny = role === "admin" || role === "finance";
        const rawId = branchData.id ?? branchData.branch_id;
        const isAll = String(rawId || "").trim().toUpperCase() === "ALL";

        if (!canSelectAny && this.user?.branchId) {
            const lockedId = Number(this.user.branchId);
            this.currentBranch = {
                id: lockedId,
                code: this.user.branchCode || branchData.code || "MAIN",
                name: this.user.branchName || branchData.name || "Assigned Branch",
                type: branchData.type || this.user.branchType || "branch"
            };
        } else if (isAll && canSelectAny) {
            this.currentBranch = {
                id: "ALL",
                code: "ALL",
                name: "ဆိုင်ခွဲအားလုံး (ALL - Read Only)",
                type: "all"
            };
        } else {
            const parsedId = Number(rawId);
            const validId = Number.isInteger(parsedId) && parsedId > 0
                ? parsedId
                : Number(this.user?.branchId || 1);
            this.currentBranch = {
                id: validId,
                code: branchData.code || branchData.branch_code || `B${validId}`,
                name: branchData.name || branchData.branch_name || `Branch #${validId}`,
                type: branchData.type || branchData.branch_type || "branch"
            };
        }

        localStorage.setItem("pos_branch", JSON.stringify(this.currentBranch));
        localStorage.setItem("pos_branch_id", String(this.currentBranch.id));
    },

    isAllBranches() {
        return String(this.currentBranch?.id || "").toUpperCase() === "ALL";
    },

    isWarehouse() {
        if (this.isAllBranches()) return false;
        const t = String(this.currentBranch?.type || "").toLowerCase();
        const c = String(this.currentBranch?.code || "").toUpperCase();
        return t === "warehouse" || c === "WH";
    },

    getBranchId() {
        const role = this.getRole();
        if (role === "branch_manager" || role === "cashier") {
            return Number(this.user?.branchId || 1);
        }
        if (this.isAllBranches()) {
            return "ALL";
        }
        return Number(this.currentBranch?.id || this.user?.branchId || 1);
    },

    requireWriteBranchId() {
        const role = this.getRole();
        if (role === "branch_manager" || role === "cashier") {
            return Number(this.user?.branchId || 1);
        }
        if (this.isAllBranches()) {
            throw new Error("ဆိုင်ခွဲအားလုံး (ALL View) မှ စာရင်းအသစ်သွင်းခြင်း သို့မဟုတ် ပြင်ဆင်ခြင်း ပြုလုပ်၍ မရပါ။ အပေါ်ညာဘက်တွင် ဆိုင်ခွဲ (သို့မဟုတ် ဂိုဒေါင်) တစ်ခုကို တိကျစွာ ရွေးချယ်ပေးပါ။");
        }
        const bId = Number(this.currentBranch?.id);
        if (!Number.isInteger(bId) || bId <= 0) {
            throw new Error("ဆိုင်ခွဲ / ဂိုဒေါင် တစ်ခုကို အရင်ရွေးချယ်ပေးပါ။");
        }
        return bId;
    },

    isLoggedIn() {
        const token = localStorage.getItem("pos_token");
        return !!(this.user && this.user.username && token);
    },

    isOwnerAdmin() {
        return this.getRole() === "admin";
    },

    isAdmin() {
        const role = this.getRole();
        return role === "admin" || role === "finance";
    },

    canSwitchBranch() {
        return this.isAdmin();
    },

    canManageCatalog() {
        return this.can("product.create");
    },

    canViewCost() {
        return this.can("product.view_cost");
    },

    canApproveStock() {
        return this.can("opening.approve");
    },

    isBranchManager() {
        return this.getRole() === "branch_manager";
    },

    isCashier() {
        return this.getRole() === "cashier";
    },

    logout() {
        this.setUser(null);
        window.location.reload();
    }
};
