import type { ApprovalClass, OwnerPerson } from "@dopusk/contract";

/** True when the person is explicitly assigned to the entitlement (not solely inherited). */
export function isDirectOwner(owner: OwnerPerson): boolean {
  return !owner.inherited || owner.direct === true;
}

/** True when the person is only inherited from the system and not an explicit item owner. */
export function isInheritedOnlyOwner(owner: OwnerPerson): boolean {
  return Boolean(owner.inherited) && !owner.direct;
}

export interface ApproverPreviewInput {
  approvalClass: ApprovalClass;
  owners: readonly OwnerPerson[];
  excludedPersonIds?: readonly (number | undefined)[];
}

export interface ApproverPreview {
  /** Approvers shown in the pre-submit preview (empty means admins). */
  approvers: readonly OwnerPerson[];
  /** True when an excluded participant belongs to the item's primary owner pool. */
  isSelfOwner: boolean;
  /** True when at least one primary or fallback owner remains eligible to approve. */
  hasOtherOwner: boolean;
}

/** Computes the pre-submit approver preview matching the Option B2 approval pool rules. */
export function resolveApproverPreview({
  approvalClass,
  owners,
  excludedPersonIds = [],
}: ApproverPreviewInput): ApproverPreview {
  if (approvalClass === "privileged") {
    return {
      approvers: [],
      isSelfOwner: false,
      hasOtherOwner: false,
    };
  }

  const excluded = new Set<number>();
  for (const id of excludedPersonIds) {
    if (id !== undefined) excluded.add(id);
  }

  const directOwners = owners.filter(isDirectOwner);
  const systemOwners = owners.filter((owner) => owner.inherited === true);
  const hasDirectOwners = directOwners.length > 0;

  const primaryPool = hasDirectOwners ? directOwners : systemOwners;
  const eligiblePrimary = primaryPool.filter((owner) => !excluded.has(owner.id));
  const eligibleFallback = hasDirectOwners
    ? systemOwners.filter((owner) => !excluded.has(owner.id))
    : [];

  const approvers = eligiblePrimary.length > 0 ? eligiblePrimary : eligibleFallback;
  return {
    approvers,
    isSelfOwner: primaryPool.some((owner) => excluded.has(owner.id)),
    hasOtherOwner: approvers.length > 0,
  };
}
