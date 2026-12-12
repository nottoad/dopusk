import { systemClock } from "@dopusk/config";
import type {
  AdminSettings,
  ApprovalClass,
  CurrentApprovers,
  PersonSummary,
  RequestItemStatus,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import { isUserBanned } from "../auth";
import { asApprovalClass, asApprovals, resolveApprovalsRequired } from "../catalog/service";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { PERSON_COLUMNS, type PersonSummaryRow, toPersonSummary } from "../requests/common";
import { getSettings } from "../settings";

export type ApprovalDb = DopuskDatabase | Transaction<DB>;

export interface ApprovalEntitlementKey {
  id: string;
  system_id: string;
}

export interface PriorApprovalRecord {
  step: number;
  approver_id: string;
  decision: string;
}

export interface StepApprovers extends CurrentApprovers {
  noOwner?: boolean;
  escalationReason?: "no_other_owner";
}

export interface ItemApprovers {
  itemId: number;
  status: RequestItemStatus;
  step?: 1 | 2;
  stepsTotal: 1 | 2;
  approvers?: StepApprovers;
  awaitingBundle?: true;
  eligiblePersonIds: readonly number[];
}

export async function loadActiveAdmins(db: ApprovalDb, now: Date): Promise<PersonSummaryRow[]> {
  const rows = await db
    .selectFrom("auth_user")
    .innerJoin("person", "person.id", "auth_user.person_id")
    .select([...PERSON_COLUMNS, "auth_user.banned", "auth_user.ban_expires"])
    .where("auth_user.role", "=", "admin")
    .where("person.status", "=", "active")
    .orderBy("person.login", "asc")
    .orderBy("person.id", "asc")
    .execute();

  const active: PersonSummaryRow[] = [];
  for (const row of rows) {
    if (isUserBanned(row.banned, row.ban_expires, now)) {
      continue;
    }
    active.push({
      id: row.id,
      login: row.login,
      full_name: row.full_name,
      kind: row.kind,
      status: row.status,
      title: row.title,
      team: row.team,
    });
  }
  return active;
}

export async function loadActiveOwnersByEntitlement(
  db: ApprovalDb,
  entitlements: readonly ApprovalEntitlementKey[],
): Promise<Map<string, { owners: PersonSummaryRow[]; systemOwners: PersonSummaryRow[] }>> {
  const result = new Map<
    string,
    { owners: PersonSummaryRow[]; systemOwners: PersonSummaryRow[] }
  >();
  if (entitlements.length === 0) {
    return result;
  }

  const systemIds = [...new Set(entitlements.map((entry) => entry.system_id))];
  const entitlementIds = [...new Set(entitlements.map((entry) => entry.id))];

  const [systemRows, ownRows] = await Promise.all([
    db
      .selectFrom("system_owner")
      .innerJoin("person", "person.id", "system_owner.person_id")
      .select(["system_owner.system_id", ...PERSON_COLUMNS])
      .where("system_owner.system_id", "in", systemIds)
      .where("person.status", "=", "active")
      .orderBy("person.login", "asc")
      .orderBy("person.id", "asc")
      .execute(),
    db
      .selectFrom("entitlement_owner")
      .innerJoin("person", "person.id", "entitlement_owner.person_id")
      .select(["entitlement_owner.entitlement_id", ...PERSON_COLUMNS])
      .where("entitlement_owner.entitlement_id", "in", entitlementIds)
      .where("person.status", "=", "active")
      .orderBy("person.login", "asc")
      .orderBy("person.id", "asc")
      .execute(),
  ]);

  const bySystem = new Map<string, PersonSummaryRow[]>();
  for (const row of systemRows) {
    const list = bySystem.get(row.system_id) ?? [];
    list.push({
      id: row.id,
      login: row.login,
      full_name: row.full_name,
      kind: row.kind,
      status: row.status,
      title: row.title,
      team: row.team,
    });
    bySystem.set(row.system_id, list);
  }

  const byOwn = new Map<string, PersonSummaryRow[]>();
  for (const row of ownRows) {
    const list = byOwn.get(row.entitlement_id) ?? [];
    list.push({
      id: row.id,
      login: row.login,
      full_name: row.full_name,
      kind: row.kind,
      status: row.status,
      title: row.title,
      team: row.team,
    });
    byOwn.set(row.entitlement_id, list);
  }

  for (const entry of entitlements) {
    result.set(entry.id, {
      owners: byOwn.get(entry.id) ?? [],
      systemOwners: bySystem.get(entry.system_id) ?? [],
    });
  }

  return result;
}

function mergeUniquePeople(
  first: readonly PersonSummaryRow[],
  second: readonly PersonSummaryRow[],
): PersonSummaryRow[] {
  const seen = new Set<string>();
  const merged: PersonSummaryRow[] = [];
  for (const person of [...first, ...second]) {
    if (!seen.has(person.id)) {
      seen.add(person.id);
      merged.push(person);
    }
  }
  return merged;
}

function toSummaryList(rows: readonly PersonSummaryRow[]): PersonSummary[] {
  return rows.map(toPersonSummary);
}

export interface ResolveStepPoolInput {
  itemId: number;
  status: RequestItemStatus;
  approvalClass: ApprovalClass;
  peerApproval?: boolean;
  approvalsRequired: 1 | 2 | null;
  settings: AdminSettings;
  authorId: string;
  beneficiaryId: string;
  beneficiaryOwnerId?: string | null;
  priorApprovals: readonly PriorApprovalRecord[];
  owners: readonly PersonSummaryRow[];
  systemOwners?: readonly PersonSummaryRow[];
  admins: readonly PersonSummaryRow[];
  // Everyone who decided any item of the same access package request: one person decides a package
  // once.
  bundleDeciders?: readonly string[];
  // Every step of the item is passed and it waits for the other items of its access package.
  awaitingBundle?: boolean;
}

export interface BundleItemContext {
  bundleDeciders: string[];
  awaitingBundle: boolean;
}

// An item of an access package request has passed its steps once it holds as many approvals as its
// steps; it then waits for the items that have not, while every item of the request excludes the
// people who decided any of them.
export function bundleItemContexts(
  items: readonly {
    id: string;
    status: string;
    stepsTotal: 1 | 2;
    approvals: readonly PriorApprovalRecord[];
  }[],
): Map<string, BundleItemContext> {
  const deciders = [...new Set(items.flatMap((item) => item.approvals.map((a) => a.approver_id)))];
  const passed = new Set(
    items
      .filter(
        (item) =>
          item.status === "pending" &&
          item.approvals.filter((approval) => approval.decision === "approved").length >=
            item.stepsTotal,
      )
      .map((item) => item.id),
  );
  const waiting = items.some((item) => item.status === "pending" && !passed.has(item.id));
  return new Map(
    items.map((item) => [
      item.id,
      { bundleDeciders: deciders, awaitingBundle: waiting && passed.has(item.id) },
    ]),
  );
}

// Context of the items of the access package requests among `requestIds`, keyed by item.
export async function loadBundleItemContexts(
  db: ApprovalDb,
  requestIds: readonly string[],
  settings: AdminSettings,
): Promise<Map<string, BundleItemContext>> {
  const result = new Map<string, BundleItemContext>();
  if (requestIds.length === 0) {
    return result;
  }
  const items = await db
    .selectFrom("request_item")
    .innerJoin("request", "request.id", "request_item.request_id")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .select([
      "request_item.id",
      "request_item.request_id",
      "request_item.status",
      "request_item.peer_approval",
      "entitlement.approval_class",
      "entitlement.approvals_required",
    ])
    .where("request.id", "in", [...new Set(requestIds)])
    .where("request.bundle_id", "is not", null)
    .execute();
  if (items.length === 0) {
    return result;
  }
  const approvals = await db
    .selectFrom("approval")
    .select(["request_item_id", "step", "approver_id", "decision"])
    .where(
      "request_item_id",
      "in",
      items.map((item) => item.id),
    )
    .execute();
  const approvalsByItem = new Map<string, PriorApprovalRecord[]>();
  for (const row of approvals) {
    const list = approvalsByItem.get(row.request_item_id) ?? [];
    list.push({ step: row.step, approver_id: row.approver_id, decision: row.decision });
    approvalsByItem.set(row.request_item_id, list);
  }
  const byRequest = new Map<string, typeof items>();
  for (const item of items) {
    const list = byRequest.get(item.request_id) ?? [];
    list.push(item);
    byRequest.set(item.request_id, list);
  }
  for (const list of byRequest.values()) {
    const contexts = bundleItemContexts(
      list.map((item) => ({
        id: item.id,
        status: item.status,
        stepsTotal: item.peer_approval
          ? 1
          : resolveApprovalsRequired(
              asApprovals(item.approvals_required),
              asApprovalClass(item.approval_class),
              settings,
            ),
        approvals: approvalsByItem.get(item.id) ?? [],
      })),
    );
    for (const [itemId, context] of contexts) {
      result.set(itemId, context);
    }
  }
  return result;
}

export function resolveItemStepPool(input: ResolveStepPoolInput): ItemApprovers {
  const stepsTotal = input.peerApproval
    ? 1
    : resolveApprovalsRequired(input.approvalsRequired, input.approvalClass, input.settings);

  if (input.status !== "pending") {
    return {
      itemId: input.itemId,
      status: input.status,
      stepsTotal,
      eligiblePersonIds: [],
    };
  }

  if (input.awaitingBundle) {
    return {
      itemId: input.itemId,
      status: input.status,
      stepsTotal,
      awaitingBundle: true,
      eligiblePersonIds: [],
    };
  }

  const approvedCount = input.priorApprovals.filter((row) => row.decision === "approved").length;
  const isSteplessAfterShrink =
    stepsTotal === 1 &&
    input.priorApprovals.length === 1 &&
    approvedCount === 1 &&
    input.priorApprovals[0]?.step === 1;

  let step: 1 | 2 | undefined;
  if (input.priorApprovals.length === 0) {
    step = 1;
  } else if (
    stepsTotal === 2 &&
    input.priorApprovals.length === 1 &&
    approvedCount === 1 &&
    input.priorApprovals[0]?.step === 1
  ) {
    step = 2;
  }

  const excluded = new Set<string>([
    input.authorId,
    input.beneficiaryId,
    ...(input.beneficiaryOwnerId ? [input.beneficiaryOwnerId] : []),
    ...input.priorApprovals.map((row) => row.approver_id),
    ...(input.bundleDeciders ?? []),
  ]);
  const eligibleAdmins = input.admins.filter((admin) => !excluded.has(admin.id));

  if (step === undefined) {
    if (isSteplessAfterShrink) {
      return {
        itemId: input.itemId,
        status: input.status,
        stepsTotal,
        approvers: {
          kind: "admins",
          people: toSummaryList(eligibleAdmins),
          noApprover: true,
        },
        eligiblePersonIds: eligibleAdmins.map((admin) => Number(admin.id)),
      };
    }
    return {
      itemId: input.itemId,
      status: input.status,
      stepsTotal,
      eligiblePersonIds: [],
    };
  }

  const eligibleOwnOwners = input.owners.filter((owner) => !excluded.has(owner.id));
  const eligibleSystemOwners = (input.systemOwners ?? []).filter(
    (owner) => !excluded.has(owner.id),
  );
  const hasOwnOwners = input.owners.length > 0;
  const hasSystemOwners = (input.systemOwners?.length ?? 0) > 0;
  // Item owners override system owners in the primary pool; system owners serve as
  // primary only when no active item owner exists, and as fallback when all item owners
  // are excluded.
  const primaryOwners = hasOwnOwners ? eligibleOwnOwners : eligibleSystemOwners;
  const fallbackOwners = hasOwnOwners ? eligibleSystemOwners : [];
  const effectiveOwners = primaryOwners.length > 0 ? primaryOwners : fallbackOwners;

  if (!input.peerApproval && input.approvalClass === "privileged") {
    return {
      itemId: input.itemId,
      status: input.status,
      step,
      stepsTotal,
      approvers: {
        kind: "admins",
        people: toSummaryList(eligibleAdmins),
        noApprover: eligibleAdmins.length === 0,
      },
      eligiblePersonIds: eligibleAdmins.map((admin) => Number(admin.id)),
    };
  }

  const mode = input.settings.approvals.standardMode;

  if (input.peerApproval || mode === "owner_or_admin") {
    const eligibleAll = mergeUniquePeople(effectiveOwners, eligibleAdmins);
    const noApprover = eligibleAll.length === 0;
    const ownerIds = new Set(effectiveOwners.map((owner) => owner.id));
    const hasOtherAdmins = eligibleAdmins.some((admin) => !ownerIds.has(admin.id));
    const kind: CurrentApprovers["kind"] =
      effectiveOwners.length > 0 && hasOtherAdmins
        ? "owners_or_admins"
        : effectiveOwners.length > 0
          ? "owners"
          : "admins";
    const displayPeople = effectiveOwners.length > 0 ? effectiveOwners : eligibleAdmins;
    return {
      itemId: input.itemId,
      status: input.status,
      step,
      stepsTotal,
      approvers: {
        kind,
        people: toSummaryList(displayPeople),
        noApprover,
      },
      eligiblePersonIds: eligibleAll.map((person) => Number(person.id)),
    };
  }

  // owner_then_admin: step 2 (when present) is admins only.
  if (mode === "owner_then_admin" && step === 2) {
    return {
      itemId: input.itemId,
      status: input.status,
      step,
      stepsTotal,
      approvers: {
        kind: "admins",
        people: toSummaryList(eligibleAdmins),
        noApprover: eligibleAdmins.length === 0,
      },
      eligiblePersonIds: eligibleAdmins.map((admin) => Number(admin.id)),
    };
  }

  if (primaryOwners.length === 0) {
    const people = fallbackOwners.length > 0 ? fallbackOwners : eligibleAdmins;
    return {
      itemId: input.itemId,
      status: input.status,
      step,
      stepsTotal,
      approvers: {
        kind: fallbackOwners.length > 0 ? "owners" : "admins",
        people: toSummaryList(people),
        noApprover: people.length === 0,
        noOwner: !hasOwnOwners && !hasSystemOwners,
        escalationReason: "no_other_owner",
      },
      eligiblePersonIds: people.map((person) => Number(person.id)),
    };
  }

  return {
    itemId: input.itemId,
    status: input.status,
    step,
    stepsTotal,
    approvers: {
      kind: "owners",
      people: toSummaryList(primaryOwners),
      noApprover: false,
      noOwner: false,
    },
    eligiblePersonIds: primaryOwners.map((owner) => Number(owner.id)),
  };
}

export async function resolveApproversForItems(
  db: ApprovalDb,
  itemIds: readonly number[],
  options: { clock?: Clock } = {},
): Promise<Map<number, ItemApprovers>> {
  const result = new Map<number, ItemApprovers>();
  const uniqueIds = [...new Set(itemIds.map(String))];
  if (uniqueIds.length === 0) {
    return result;
  }

  const now = (options.clock ?? systemClock).now();
  const [rows, approvalRows, settings, admins] = await Promise.all([
    db
      .selectFrom("request_item")
      .innerJoin("request", "request.id", "request_item.request_id")
      .innerJoin("person as beneficiary", "beneficiary.id", "request.beneficiary_id")
      .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
      .select([
        "request_item.id",
        "request_item.request_id",
        "request_item.status",
        "request_item.peer_approval",
        "request_item.entitlement_id",
        "request.author_id",
        "request.beneficiary_id",
        "beneficiary.owner_id as beneficiary_owner_id",
        "request.bundle_id",
        "entitlement.system_id",
        "entitlement.approval_class",
        "entitlement.approvals_required",
      ])
      .where("request_item.id", "in", uniqueIds)
      .execute(),
    db
      .selectFrom("approval")
      .select(["request_item_id", "step", "approver_id", "decision"])
      .where("request_item_id", "in", uniqueIds)
      .orderBy("step", "asc")
      .execute(),
    getSettings(db),
    loadActiveAdmins(db, now),
  ]);

  const [ownersByEnt, bundleContexts] = await Promise.all([
    loadActiveOwnersByEntitlement(
      db,
      rows.map((row) => ({ id: row.entitlement_id, system_id: row.system_id })),
    ),
    loadBundleItemContexts(
      db,
      rows.filter((row) => row.bundle_id !== null).map((row) => row.request_id),
      settings,
    ),
  ]);

  const approvalsByItem = new Map<string, PriorApprovalRecord[]>();
  for (const row of approvalRows) {
    const list = approvalsByItem.get(row.request_item_id) ?? [];
    list.push({ step: row.step, approver_id: row.approver_id, decision: row.decision });
    approvalsByItem.set(row.request_item_id, list);
  }

  for (const row of rows) {
    const itemId = Number(row.id);
    result.set(
      itemId,
      resolveItemStepPool({
        itemId,
        status: row.status as RequestItemStatus,
        approvalClass: asApprovalClass(row.approval_class),
        peerApproval: row.peer_approval,
        approvalsRequired: asApprovals(row.approvals_required),
        settings,
        authorId: row.author_id,
        beneficiaryId: row.beneficiary_id,
        beneficiaryOwnerId: row.beneficiary_owner_id,
        priorApprovals: approvalsByItem.get(row.id) ?? [],
        owners: ownersByEnt.get(row.entitlement_id)?.owners ?? [],
        systemOwners: ownersByEnt.get(row.entitlement_id)?.systemOwners ?? [],
        admins,
        ...bundleContexts.get(row.id),
      }),
    );
  }

  return result;
}

export async function approversOf(
  db: ApprovalDb,
  itemId: number,
  options: { clock?: Clock } = {},
): Promise<ItemApprovers> {
  const map = await resolveApproversForItems(db, [itemId], options);
  const found = map.get(itemId);
  if (!found) {
    throw new AppError("not_found", "Request item not found");
  }
  return found;
}
