import type {
  GrantStatus,
  MeResponse,
  OffboardOwnershipTransfer,
  OutboxStatus,
  PersonCard,
  RequestStatus,
  ServiceIdentity,
  SystemSummaryRef,
} from "@dopusk/contract";

export interface OffboardingSummary {
  totalSteps: number;
  doneSteps: number;
  failedAccountsCount: number;
  failedGrantsCount: number;
  failedCount: number;
  inProgressCount: number;
  unknownCount: number;
  remainingCount: number;
  isInProgress: boolean;
  isCompleted: boolean;
}

export interface SummarizableOffboarding {
  status: RequestStatus;
  accounts: readonly { status: OutboxStatus }[];
  grants: readonly { status: GrantStatus | "unknown" }[];
}

export function summarizeOffboarding(offboarding: SummarizableOffboarding): OffboardingSummary {
  const doneAccounts = offboarding.accounts.filter((a) => a.status === "done").length;
  const doneGrants = offboarding.grants.filter((g) => g.status === "revoked").length;
  const failedAccountsCount = offboarding.accounts.filter((a) => a.status === "failed").length;
  const failedGrantsCount = offboarding.grants.filter((g) => g.status === "failed").length;
  const queuedAccounts = offboarding.accounts.filter((a) => a.status === "queued").length;
  const activeGrants = offboarding.grants.filter(
    (g) => g.status === "revoking" || g.status === "pending" || g.status === "active",
  ).length;
  const unknownCount = offboarding.grants.filter((g) => g.status === "unknown").length;

  const totalSteps = offboarding.accounts.length + offboarding.grants.length;
  const doneSteps = doneAccounts + doneGrants;
  const failedCount = failedAccountsCount + failedGrantsCount;
  const inProgressCount = queuedAccounts + activeGrants;
  const remainingCount = failedCount + inProgressCount;
  const isInProgress =
    inProgressCount > 0 || offboarding.status === "in_progress" || offboarding.status === "pending";
  const isCompleted = !isInProgress && failedCount === 0 && offboarding.status === "completed";

  return {
    totalSteps,
    doneSteps,
    failedAccountsCount,
    failedGrantsCount,
    failedCount,
    inProgressCount,
    unknownCount,
    remainingCount,
    isInProgress,
    isCompleted,
  };
}

export function hasInFlightPersonOperations(card: PersonCard | undefined): boolean {
  if (!card) return false;
  if (card.grants.some((grant) => grant.status === "pending" || grant.status === "revoking")) {
    return true;
  }
  if (card.offboarding) {
    return summarizeOffboarding(card.offboarding).isInProgress;
  }
  return false;
}

export function isLastAdminTarget(card: PersonCard, me: MeResponse | undefined): boolean {
  return (
    card.authUser?.role === "admin" &&
    !card.authUser.banned &&
    me?.adminCount !== undefined &&
    me.adminCount <= 1
  );
}

export interface OffboardingConsequences {
  hasAuthUser: boolean;
  activeAccountsCount: number;
  accountSystemsText: string;
  activeGrantsCount: number;
  grantSystemsText: string;
}

export function computeOffboardingConsequences(card: PersonCard): OffboardingConsequences {
  const activeAccounts = (card.accounts ?? []).filter((a) => !a.disabledAt);
  const activeGrants = card.grants.filter((g) => g.status !== "revoked");

  const accountSystems = Array.from(new Set(activeAccounts.map((a) => a.system.name)));
  const grantSystems = Array.from(new Set(activeGrants.map((g) => g.entitlement.system.name)));

  return {
    hasAuthUser: Boolean(card.authUser),
    activeAccountsCount: activeAccounts.length,
    accountSystemsText: accountSystems.join(", "),
    activeGrantsCount: activeGrants.length,
    grantSystemsText: grantSystems.join(", "),
  };
}

export const OWNERSHIP_NONE_VALUE = "__none__";
export const OWNERSHIP_MIXED_VALUE = "__mixed__";

export interface OffboardingOwnedItems {
  systems: readonly SystemSummaryRef[];
  directEntitlements: readonly PersonCard["owns"][number][];
  serviceIdentities: readonly ServiceIdentity[];
  totalCount: number;
  hasOwnership: boolean;
}

export function getOffboardingOwnedItems(card: PersonCard): OffboardingOwnedItems {
  const systems = card.ownedSystems ?? [];
  const directEntitlements = card.owns.filter((item) => !item.inherited);
  const serviceIdentities = (card.serviceIdentities ?? []).filter(
    (item) => item.status !== "disabled",
  );
  const totalCount = systems.length + directEntitlements.length + serviceIdentities.length;
  return {
    systems,
    directEntitlements,
    serviceIdentities,
    totalCount,
    hasOwnership: totalCount > 0,
  };
}

export function computeUniformTransferSelection(
  systems: readonly SystemSummaryRef[],
  directEntitlements: readonly PersonCard["owns"][number][],
  serviceIdentities: readonly ServiceIdentity[],
  systemRecipients: Readonly<Record<string, string>>,
  entitlementRecipients: Readonly<Record<number, string>>,
  serviceIdentityRecipients: Readonly<Record<number, string>>,
): string {
  const values: string[] = [
    ...systems.map((sys) => systemRecipients[sys.code] ?? OWNERSHIP_NONE_VALUE),
    ...directEntitlements.map((ent) => entitlementRecipients[ent.id] ?? OWNERSHIP_NONE_VALUE),
    ...serviceIdentities.map((si) => serviceIdentityRecipients[si.id] ?? OWNERSHIP_NONE_VALUE),
  ];
  if (values.length === 0) return OWNERSHIP_NONE_VALUE;
  const first = values[0] ?? OWNERSHIP_NONE_VALUE;
  return values.every((val) => val === first) ? first : OWNERSHIP_MIXED_VALUE;
}

export function hasOwnershipTransferSelections(
  systemRecipients: Readonly<Record<string, string>>,
  entitlementRecipients: Readonly<Record<number, string>>,
  serviceIdentityRecipients: Readonly<Record<number, string>> = {},
): boolean {
  return (
    Object.values(systemRecipients).some((val) => val !== "" && val !== OWNERSHIP_NONE_VALUE) ||
    Object.values(entitlementRecipients).some(
      (val) => val !== "" && val !== OWNERSHIP_NONE_VALUE,
    ) ||
    Object.values(serviceIdentityRecipients).some(
      (val) => val !== "" && val !== OWNERSHIP_NONE_VALUE,
    )
  );
}

function parseRecipientId(value: string | undefined): number | undefined {
  if (!value || value === OWNERSHIP_NONE_VALUE || value === OWNERSHIP_MIXED_VALUE) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function buildOffboardingOwnershipTransfer(
  systems: readonly SystemSummaryRef[],
  directEntitlements: readonly PersonCard["owns"][number][],
  serviceIdentities: readonly ServiceIdentity[],
  systemRecipients: Readonly<Record<string, string>>,
  entitlementRecipients: Readonly<Record<number, string>>,
  serviceIdentityRecipients: Readonly<Record<number, string>>,
): OffboardOwnershipTransfer | undefined {
  const systemTransfers: Array<{ systemCode: string; toPersonId: number }> = [];
  for (const sys of systems) {
    const toPersonId = parseRecipientId(systemRecipients[sys.code]);
    if (toPersonId !== undefined) {
      systemTransfers.push({ systemCode: sys.code, toPersonId });
    }
  }

  const entitlementTransfers: Array<{ entitlementId: number; toPersonId: number }> = [];
  for (const ent of directEntitlements) {
    const toPersonId = parseRecipientId(entitlementRecipients[ent.id]);
    if (toPersonId !== undefined) {
      entitlementTransfers.push({ entitlementId: ent.id, toPersonId });
    }
  }

  const serviceIdentityTransfers: Array<{ personId: number; toPersonId: number }> = [];
  for (const si of serviceIdentities) {
    const toPersonId = parseRecipientId(serviceIdentityRecipients[si.id]);
    if (toPersonId !== undefined) {
      serviceIdentityTransfers.push({ personId: si.id, toPersonId });
    }
  }

  if (
    systemTransfers.length === 0 &&
    entitlementTransfers.length === 0 &&
    serviceIdentityTransfers.length === 0
  ) {
    return undefined;
  }

  return {
    ...(systemTransfers.length > 0 ? { systems: systemTransfers } : {}),
    ...(entitlementTransfers.length > 0 ? { entitlements: entitlementTransfers } : {}),
    ...(serviceIdentityTransfers.length > 0 ? { serviceIdentities: serviceIdentityTransfers } : {}),
  };
}
