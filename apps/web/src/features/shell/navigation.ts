import type { MeResponse } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";

export type NavIconName =
  | "home"
  | "key"
  | "catalog"
  | "requests"
  | "people"
  | "approvals"
  | "recertification"
  | "onboarding"
  | "reconciliation"
  | "audit"
  | "users"
  | "systems"
  | "settings"
  | "setup";

export interface NavItem {
  id: string;
  to: string;
  labelKey: TranslationKey;
  icon: NavIconName;
  badgeCount?: number;
  badgeTone?: "me" | "warn";
}

export interface NavGroup {
  id: "primary" | "owners" | "admin";
  labelKey?: TranslationKey;
  items: readonly NavItem[];
}

export type RequiredRouteAccess = "authenticated" | "owner_or_admin" | "admin";

const PRIMARY_ITEMS: readonly NavItem[] = [
  { id: "home", to: "/", labelKey: "nav.home", icon: "home" },
  { id: "my-access", to: "/access", labelKey: "nav.myAccess", icon: "key" },
  { id: "catalog", to: "/catalog", labelKey: "nav.catalog", icon: "catalog" },
  { id: "requests", to: "/requests", labelKey: "nav.requests", icon: "requests" },
  { id: "people", to: "/people", labelKey: "nav.people", icon: "people" },
];

const SERVICE_IDENTITIES_ITEM: NavItem = {
  id: "service-identities",
  to: "/service-identities",
  labelKey: "nav.serviceIdentities",
  icon: "users",
};

const SETUP_ITEM: NavItem = {
  id: "setup",
  to: "/admin/setup",
  labelKey: "nav.setup",
  icon: "setup",
};

const ADMIN_RECERTIFICATION_ITEM: NavItem = {
  id: "admin-recertification",
  to: "/admin/recertification",
  labelKey: "nav.recertification",
  icon: "recertification",
};

const ADMIN_ITEMS: readonly NavItem[] = [
  { id: "onboarding", to: "/onboarding", labelKey: "nav.onboarding", icon: "onboarding" },
  { id: "reconciliation", to: "/drift", labelKey: "nav.reconciliation", icon: "reconciliation" },
  { id: "audit-log", to: "/audit", labelKey: "nav.auditLog", icon: "audit" },
  { id: "users-roles", to: "/admin/users", labelKey: "nav.usersRoles", icon: "users" },
  { id: "systems", to: "/admin/systems", labelKey: "nav.systems", icon: "systems" },
  { id: "metrics", to: "/admin/metrics", labelKey: "nav.metrics", icon: "audit" },
  { id: "settings", to: "/admin/settings", labelKey: "nav.settings", icon: "settings" },
];

export function isOwnerOrAdmin(me: MeResponse): boolean {
  return me.role === "admin" || me.owns.length > 0;
}

export interface NavVisibilityOptions {
  recertificationEnabled?: boolean;
  recertificationPendingCount?: number;
  hasRecertificationTasks?: boolean;
  showServiceIdentities?: boolean;
}

// setupOpenSteps is defined only while initial setup is not finished; 0 hides the counter.
export function getNavGroups(
  me: MeResponse,
  approvalsCount = 0,
  setupOpenSteps?: number,
  options: NavVisibilityOptions = {},
): NavGroup[] {
  const primaryItems = options.showServiceIdentities
    ? [...PRIMARY_ITEMS, SERVICE_IDENTITIES_ITEM]
    : PRIMARY_ITEMS;
  const groups: NavGroup[] = [
    {
      id: "primary",
      items: primaryItems,
    },
  ];

  if (isOwnerOrAdmin(me)) {
    const pendingCount = options.recertificationPendingCount ?? 0;
    const ownerItems: NavItem[] = [
      {
        id: "approvals",
        to: "/approvals",
        labelKey: "nav.approvals",
        icon: "approvals",
        badgeCount: approvalsCount > 0 ? approvalsCount : undefined,
      },
    ];
    if (options.hasRecertificationTasks) {
      ownerItems.push({
        id: "recertification",
        to: "/recertification",
        labelKey: "nav.recertification",
        icon: "recertification",
        badgeCount: pendingCount > 0 ? pendingCount : undefined,
      });
    }
    groups.push({
      id: "owners",
      labelKey: "nav.group.owners",
      items: ownerItems,
    });
  }

  if (me.role === "admin") {
    const adminBase = options.recertificationEnabled
      ? [...ADMIN_ITEMS.slice(0, -1), ADMIN_RECERTIFICATION_ITEM, ...ADMIN_ITEMS.slice(-1)]
      : ADMIN_ITEMS;
    groups.push({
      id: "admin",
      labelKey: "nav.group.admin",
      items:
        setupOpenSteps === undefined
          ? adminBase
          : [
              {
                ...SETUP_ITEM,
                badgeCount: setupOpenSteps > 0 ? setupOpenSteps : undefined,
                badgeTone: "warn",
              },
              ...adminBase,
            ],
    });
  }

  return groups;
}

export function getRequiredRouteAccess(pathname: string): RequiredRouteAccess {
  // /admin/catalog moves to the catalog tab, which checks the role itself.
  if (pathname === "/admin/catalog" || pathname === "/admin/catalog/") {
    return "authenticated";
  }

  if (
    pathname === "/onboarding" ||
    pathname.startsWith("/onboarding/") ||
    pathname === "/drift" ||
    pathname.startsWith("/drift/") ||
    pathname === "/audit" ||
    pathname.startsWith("/audit/") ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname.startsWith("/systems/")
  ) {
    return "admin";
  }

  if (
    pathname === "/approvals" ||
    pathname.startsWith("/approvals/") ||
    pathname === "/recertification" ||
    pathname.startsWith("/recertification/")
  ) {
    return "owner_or_admin";
  }

  return "authenticated";
}

export function canAccessRoute(me: MeResponse, pathname: string): boolean {
  const required = getRequiredRouteAccess(pathname);
  if (required === "admin") {
    return me.role === "admin";
  }
  if (required === "owner_or_admin") {
    return isOwnerOrAdmin(me);
  }
  return true;
}

export function isNavItemActive(pathname: string, itemTo: string): boolean {
  if (itemTo === "/") {
    return pathname === "/";
  }
  // Catalog item forms keep their admin address and belong to Catalog.
  if (itemTo === "/catalog" && pathname.startsWith("/admin/catalog/")) {
    return true;
  }
  return pathname === itemTo || pathname.startsWith(`${itemTo}/`);
}

export function findNavItemByPath(pathname: string): NavItem | undefined {
  for (const item of [
    ...PRIMARY_ITEMS,
    SERVICE_IDENTITIES_ITEM,
    SETUP_ITEM,
    ...ADMIN_ITEMS,
    ADMIN_RECERTIFICATION_ITEM,
  ]) {
    if (isNavItemActive(pathname, item.to)) {
      return item;
    }
  }
  if (isNavItemActive(pathname, "/approvals")) {
    return {
      id: "approvals",
      to: "/approvals",
      labelKey: "nav.approvals",
      icon: "approvals",
    };
  }
  if (isNavItemActive(pathname, "/recertification")) {
    return {
      id: "recertification",
      to: "/recertification",
      labelKey: "nav.recertification",
      icon: "recertification",
    };
  }
  return undefined;
}

export function getRoleLabelKey(me: MeResponse): TranslationKey {
  if (me.role === "admin") {
    return "shell.role.admin";
  }
  if (me.owns.length > 0) {
    return "shell.role.owner";
  }
  return "shell.role.employee";
}
