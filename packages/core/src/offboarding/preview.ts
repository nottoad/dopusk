import { type SystemConfig, systemClock } from "@dopusk/config";
import {
  type OffboardOutcome,
  type OffboardPreview,
  type OffboardPreviewBlocker,
  type OffboardPreviewQuery,
  offboardPreviewQuerySchema,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { isUserBanned } from "../auth";
import type { Clock } from "../clock";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { isDriftAccountProtected } from "../drift/service";
import { AppError } from "../errors";
import { loadActiveAdminProtection } from "../reconcile/account-state";
import { toPersonSummary } from "../requests/common";
import { readOffboardingRequiresApproval } from "../settings/read-key";
import { requireOffboardAdmin } from "./access";
import {
  findOpenOffboardingPlanId,
  type NormalizedOwnershipTransfer,
  normalizeOwnershipTransfer,
  normalizePersonId,
  validateOwnershipTransfer,
} from "./service";
import { toStepSystem } from "./steps";

const OPEN_GRANT_STATUSES = ["pending", "active", "failed", "revoking"] as const;

// What the protection of an account depends on besides its own row: the installation's systems and
// its bootstrap administrator, the same inputs the worker reads before it disables an account.
export interface OffboardPlanContext {
  readonly systems: readonly SystemConfig[];
  readonly bootstrapAdmin?: string;
}

export interface OffboardPreviewOptions extends OffboardPlanContext {
  readonly clock?: Clock;
}

export interface OffboardPlanInput {
  readonly targetPersonId: string;
  readonly transfer: NormalizedOwnershipTransfer | undefined;
  readonly effectiveAt: Date | undefined;
  readonly allowRetireServiceIdentities: boolean;
}

export function normalizeOffboardPlanInput(raw: OffboardPreviewQuery): OffboardPlanInput {
  const parsed = offboardPreviewQuerySchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid offboarding preview", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const targetPersonId = normalizePersonId(parsed.data.personId);
  return {
    targetPersonId,
    transfer: normalizeOwnershipTransfer(parsed.data.ownershipTransfer, targetPersonId),
    effectiveAt:
      parsed.data.effectiveAt !== undefined ? new Date(parsed.data.effectiveAt) : undefined,
    allowRetireServiceIdentities: parsed.data.allowRetireServiceIdentities === true,
  };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

function byKey<T>(entries: Iterable<[string, T]>): [string, T][] {
  return [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function offboardPlanParams(input: OffboardPlanInput) {
  const transfer = input.transfer;
  const pairs = (map: ReadonlyMap<string, { toPersonId: string }>) =>
    byKey(map).map(([key, { toPersonId }]) => [key, toPersonId]);
  return {
    personId: input.targetPersonId,
    ownershipTransfer: transfer
      ? {
          defaultToPersonId: transfer.defaultToPersonId ?? null,
          systems: pairs(transfer.systems),
          entitlements: pairs(transfer.entitlements),
          serviceIdentities: pairs(transfer.serviceIdentities),
        }
      : null,
    effectiveAt: input.effectiveAt?.toISOString() ?? null,
    allowRetireServiceIdentities: input.allowRetireServiceIdentities,
  };
}

function isPlainRecord(value: Json | null): value is { [key: string]: Json | undefined } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(attrs: Json | null, key: string): string | undefined {
  if (!isPlainRecord(attrs)) {
    return undefined;
  }
  const value = attrs[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

interface AccountRow {
  readonly id: string;
  readonly person_id: string | null;
  readonly system_id: string;
  readonly external_id: string;
  readonly login: string | null;
  readonly connector_type: string;
  readonly source: string;
  readonly panel_connection_json: Json | null;
  readonly system_code: string;
}

// An account is protected when the worker would refuse to disable it or to remove its leftover
// access: an active administrator's account, a token or bot account, an excluded import account,
// or one named by the system's protected accounts. Errs on the side of protected.
async function loadProtectedAccountIds(
  trx: Transaction<DB>,
  accounts: readonly AccountRow[],
  emailByPerson: ReadonlyMap<string, string | null>,
  context: OffboardPlanContext,
  now: Date,
): Promise<ReadonlySet<string>> {
  if (accounts.length === 0) {
    return new Set();
  }
  const systemIds = [...new Set(accounts.map((account) => account.system_id))];
  const activeAdmins = await loadActiveAdminProtection(trx, now, {
    bootstrapAdmin: context.bootstrapAdmin ?? null,
  });
  const [snapshots, adminAccounts] = await Promise.all([
    trx
      .selectFrom("external_object")
      .select(["system_id", "external_id", "name", "attrs"])
      .where("system_id", "in", systemIds)
      .where("kind", "=", "account")
      .where("parent_external_id", "=", "")
      .where((eb) =>
        eb.or([
          eb("external_id", "in", [...new Set(accounts.map((account) => account.external_id))]),
          sql<boolean>`attrs -> 'tokenAccount' = 'true'::jsonb`,
        ]),
      )
      .execute(),
    activeAdmins.adminPersonIds.size === 0
      ? []
      : trx
          .selectFrom("external_account")
          .select(["system_id", "external_id", "login"])
          .where("system_id", "in", systemIds)
          .where("person_id", "in", [...activeAdmins.adminPersonIds])
          .execute(),
  ]);

  const identifiersBySystem = new Map<string, string[]>();
  const identifiersOf = (systemId: string): string[] => {
    const list = identifiersBySystem.get(systemId) ?? [...activeAdmins.adminEmails];
    identifiersBySystem.set(systemId, list);
    return list;
  };
  for (const row of adminAccounts) {
    identifiersOf(row.system_id).push(row.external_id, ...(row.login !== null ? [row.login] : []));
  }
  const snapshotByAccount = new Map<string, Json | null>();
  for (const row of snapshots) {
    snapshotByAccount.set(`${row.system_id}\u0000${row.external_id}`, row.attrs);
    if (isPlainRecord(row.attrs) && row.attrs.tokenAccount === true) {
      identifiersOf(row.system_id).push(
        row.external_id,
        ...[
          row.name ?? undefined,
          readString(row.attrs, "login"),
          readString(row.attrs, "email"),
        ].filter((value): value is string => value !== undefined),
      );
    }
  }

  const protectedIds = new Set<string>();
  for (const account of accounts) {
    const connection =
      account.source === "panel"
        ? isPlainRecord(account.panel_connection_json)
          ? account.panel_connection_json
          : undefined
        : findSystemConnection(context.systems, account.system_code, account.connector_type);
    const configured = Array.isArray(connection?.protectedAccounts)
      ? connection.protectedAccounts.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )
      : [];
    const schema = getConnectorSchema(account.connector_type, connection);
    const protectedAccounts = [
      ...identifiersOf(account.system_id),
      ...configured,
      ...(schema?.membershipProtectedAccounts ?? []),
    ];
    const snapshotAttrs = snapshotByAccount.get(`${account.system_id}\u0000${account.external_id}`);
    const personEmail =
      (account.person_id !== null && emailByPerson.get(account.person_id)?.trim()) || undefined;
    if (
      (account.person_id !== null && activeAdmins.adminPersonIds.has(account.person_id)) ||
      [undefined, personEmail].some((snapshotEmail) =>
        isDriftAccountProtected({
          account: { external_id: account.external_id, login: account.login },
          snapshotAttrs,
          snapshotEmail,
          protectedAccounts,
          connection,
        }),
      )
    ) {
      protectedIds.add(account.id);
    }
  }
  return protectedIds;
}

// Computes what offboarding the person would do and refuse, and a digest of everything that
// decision depends on. Writes nothing; the execution recomputes it under its locks and compares.
export async function computeOffboardPlan(
  trx: Transaction<DB>,
  callerPersonId: number,
  input: OffboardPlanInput,
  context: OffboardPlanContext,
  now: Date,
): Promise<OffboardPreview> {
  const person = await trx
    .selectFrom("person")
    .select(["id", "login", "full_name", "kind", "status", "title", "team", "email", "merged_into"])
    .where("id", "=", input.targetPersonId)
    .executeTakeFirst();
  if (!person) {
    throw new AppError("not_found", "Person not found");
  }

  const transfer = input.transfer;
  if (transfer) {
    const recipients =
      transfer.uniqueRecipientIds.length === 0
        ? []
        : await trx
            .selectFrom("person")
            .select(["id", "login", "full_name", "kind", "status", "merged_into"])
            .where("id", "in", [...transfer.uniqueRecipientIds])
            .execute();
    await validateOwnershipTransfer(
      trx,
      person,
      transfer,
      new Map(recipients.map((row) => [row.id, row])),
    );
  }

  const serviceIdentities =
    person.kind === "service"
      ? []
      : await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "kind", "status", "title", "team", "email"])
          .where("kind", "=", "service")
          .where("owner_id", "=", person.id)
          .where("status", "!=", "disabled")
          .where("merged_into", "is", null)
          .orderBy("id", "asc")
          .execute();

  const systemColumns = [
    "target_system.code as system_code",
    "target_system.name as system_name",
    "target_system.mark as system_mark",
    "target_system.icon_at as system_icon_at",
  ] as const;
  const [
    users,
    requiresApproval,
    openPlanId,
    accounts,
    grants,
    bundles,
    pendingItems,
    ownedSystems,
    ownedEntitlements,
  ] = await Promise.all([
    trx
      .selectFrom("auth_user")
      .leftJoin("person", "person.id", "auth_user.person_id")
      .select([
        "auth_user.id",
        "auth_user.role",
        "auth_user.banned",
        "auth_user.ban_expires",
        "auth_user.person_id",
        "person.status as person_status",
      ])
      .where((eb) =>
        eb.or([eb("auth_user.role", "=", "admin"), eb("auth_user.person_id", "=", person.id)]),
      )
      .orderBy("auth_user.id", "asc")
      .execute(),
    readOffboardingRequiresApproval(trx),
    findOpenOffboardingPlanId(trx, person.id),
    trx
      .selectFrom("external_account")
      .innerJoin("target_system", "target_system.id", "external_account.system_id")
      .select([
        "external_account.id",
        "external_account.person_id",
        "external_account.system_id",
        "external_account.external_id",
        "external_account.login",
        "external_account.disabled_at",
        "target_system.connector_type",
        "target_system.source",
        "target_system.panel_connection_json",
        ...systemColumns,
      ])
      .where("external_account.person_id", "in", [
        person.id,
        ...serviceIdentities.map((si) => si.id),
      ])
      .orderBy("external_account.id", "asc")
      .execute(),
    trx
      .selectFrom("access_grant")
      .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select([
        "access_grant.id",
        "access_grant.entitlement_id",
        "access_grant.status",
        "access_grant.level",
        "access_grant.expires_at",
        "entitlement.name as entitlement_name",
        ...systemColumns,
      ])
      .where("access_grant.person_id", "=", person.id)
      .where("access_grant.status", "in", [...OPEN_GRANT_STATUSES])
      .orderBy("access_grant.id", "asc")
      .execute(),
    trx
      .selectFrom("bundle_grant")
      .innerJoin("access_bundle", "access_bundle.id", "bundle_grant.bundle_id")
      .select([
        "bundle_grant.id",
        "bundle_grant.bundle_id",
        "bundle_grant.expires_at",
        "access_bundle.code as bundle_code",
        "access_bundle.name as bundle_name",
      ])
      .where("bundle_grant.person_id", "=", person.id)
      .where("bundle_grant.status", "=", "active")
      .orderBy("bundle_grant.id", "asc")
      .execute(),
    trx
      .selectFrom("request_item")
      .innerJoin("request", "request.id", "request_item.request_id")
      .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
      .select([
        "request_item.id",
        "request_item.request_id",
        "request_item.entitlement_id",
        "entitlement.name as entitlement_name",
      ])
      .where("request.beneficiary_id", "=", person.id)
      .where("request_item.status", "=", "pending")
      .orderBy("request_item.id", "asc")
      .execute(),
    trx
      .selectFrom("system_owner")
      .innerJoin("target_system", "target_system.id", "system_owner.system_id")
      .select(["system_owner.system_id", ...systemColumns])
      .where("system_owner.person_id", "=", person.id)
      .orderBy("system_owner.system_id", "asc")
      .execute(),
    trx
      .selectFrom("entitlement_owner")
      .innerJoin("entitlement", "entitlement.id", "entitlement_owner.entitlement_id")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select(["entitlement_owner.entitlement_id", "entitlement.name", ...systemColumns])
      .where("entitlement_owner.person_id", "=", person.id)
      .orderBy("entitlement_owner.entitlement_id", "asc")
      .execute(),
  ]);

  const protectedIds = await loadProtectedAccountIds(
    trx,
    accounts,
    new Map([person, ...serviceIdentities].map((row) => [row.id, row.email])),
    context,
    now,
  );

  const targetUser = users.find((row) => row.person_id === person.id);
  const isAdmin = targetUser?.role === "admin";
  const hasAnotherActiveAdmin = users.some(
    (row) =>
      row.role === "admin" &&
      row.id !== targetUser?.id &&
      !isUserBanned(row.banned, row.ban_expires, now) &&
      row.person_status !== "disabled",
  );

  const siPlans = serviceIdentities.map((si) => {
    const toPersonId =
      transfer?.serviceIdentities.get(si.id)?.toPersonId ?? transfer?.defaultToPersonId;
    return {
      si,
      toPersonId,
      protectedAccount: accounts.some(
        (account) => account.person_id === si.id && protectedIds.has(account.id),
      ),
    };
  });
  const retiring = siPlans.filter((plan) => plan.toPersonId === undefined);
  const targetAccounts = accounts.filter((account) => account.person_id === person.id);

  const blocked: Record<OffboardPreviewBlocker, boolean> = {
    own_account: Number(person.id) === callerPersonId,
    person_disabled: person.status === "disabled",
    last_admin: isAdmin && !hasAnotherActiveAdmin,
    admin_target: isAdmin,
    service_identity_target: person.kind === "service",
    protected_account:
      targetAccounts.some((account) => protectedIds.has(account.id)) ||
      retiring.some((plan) => plan.protectedAccount),
    offboarding_already_open: openPlanId !== undefined,
    confirmation_required: retiring.length > 0 && !input.allowRetireServiceIdentities,
  };
  const blockers = (Object.keys(blocked) as OffboardPreviewBlocker[]).filter(
    (blocker) => blocked[blocker],
  );

  const outcome: OffboardOutcome = requiresApproval
    ? "pending_approval"
    : input.effectiveAt !== undefined && input.effectiveAt > now
      ? "scheduled"
      : "offboarded";

  const state = {
    person: {
      id: person.id,
      kind: person.kind,
      status: person.status,
      mergedInto: person.merged_into,
      admin: isAdmin,
    },
    requiresApproval,
    openPlanId: openPlanId ?? null,
    accounts: accounts.map((account) => ({
      id: account.id,
      personId: account.person_id,
      systemId: account.system_id,
      externalId: account.external_id,
      login: account.login,
      disabledAt: account.disabled_at?.toISOString() ?? null,
      protected: protectedIds.has(account.id),
    })),
    grants: grants.map((grant) => ({
      id: grant.id,
      entitlementId: grant.entitlement_id,
      status: grant.status,
      level: grant.level,
      expiresAt: grant.expires_at?.toISOString() ?? null,
    })),
    bundles: bundles.map((bundle) => ({
      id: bundle.id,
      bundleId: bundle.bundle_id,
      expiresAt: bundle.expires_at?.toISOString() ?? null,
    })),
    pendingItems: pendingItems.map((item) => ({
      id: item.id,
      requestId: item.request_id,
      entitlementId: item.entitlement_id,
    })),
    ownedSystems: ownedSystems.map((row) => row.system_id),
    ownedEntitlements: ownedEntitlements.map((row) => row.entitlement_id),
    serviceIdentities: serviceIdentities.map((si) => ({ id: si.id, status: si.status })),
    params: offboardPlanParams(input),
  };

  const personIdOf = (id: string | undefined) => (id !== undefined ? Number(id) : undefined);
  return {
    person: toPersonSummary(person),
    planDigest: await sha256Hex(JSON.stringify(state)),
    requiresApproval,
    outcome,
    ...(input.effectiveAt !== undefined ? { effectiveAt: input.effectiveAt.toISOString() } : {}),
    blockers,
    accounts: targetAccounts.map((account) => ({
      accountId: Number(account.id),
      system: toStepSystem(account),
      ...(account.login !== null ? { login: account.login } : {}),
      protected: protectedIds.has(account.id),
    })),
    grants: grants.map((grant) => ({
      grantId: Number(grant.id),
      entitlementId: Number(grant.entitlement_id),
      entitlementName: grant.entitlement_name,
      system: toStepSystem(grant),
      status: grant.status as OffboardPreview["grants"][number]["status"],
    })),
    bundles: bundles.map((bundle) => ({
      bundleGrantId: Number(bundle.id),
      bundleId: Number(bundle.bundle_id),
      bundleCode: bundle.bundle_code,
      bundleName: bundle.bundle_name,
    })),
    pendingItems: pendingItems.map((item) => ({
      itemId: Number(item.id),
      requestId: Number(item.request_id),
      entitlementName: item.entitlement_name,
    })),
    ownedSystems: ownedSystems.map((row) => {
      const toPersonId = personIdOf(
        transfer?.systems.get(row.system_code)?.toPersonId ?? transfer?.defaultToPersonId,
      );
      return {
        system: toStepSystem(row),
        ...(toPersonId !== undefined ? { toPersonId } : {}),
      };
    }),
    ownedEntitlements: ownedEntitlements.map((row) => {
      const toPersonId = personIdOf(
        transfer?.entitlements.get(row.entitlement_id)?.toPersonId ?? transfer?.defaultToPersonId,
      );
      return {
        entitlementId: Number(row.entitlement_id),
        entitlementName: row.name,
        system: toStepSystem(row),
        ...(toPersonId !== undefined ? { toPersonId } : {}),
      };
    }),
    serviceIdentities: siPlans.map(({ si, toPersonId, protectedAccount }) => ({
      person: toPersonSummary(si),
      action: toPersonId !== undefined ? ("transfer" as const) : ("retire" as const),
      ...(toPersonId !== undefined ? { toPersonId: Number(toPersonId) } : {}),
      protectedAccount,
    })),
  };
}

export async function previewOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  input: OffboardPreviewQuery,
  options: OffboardPreviewOptions,
): Promise<OffboardPreview> {
  const admin = requireOffboardAdmin(actor);
  const planInput = normalizeOffboardPlanInput(input);
  const clock = options.clock ?? systemClock;
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .setAccessMode("read only")
    .execute((trx) => computeOffboardPlan(trx, admin.personId, planInput, options, clock.now()));
}
