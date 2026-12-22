import { type AppConfig, normalizeEmail, type SystemConfig, systemClock } from "@dopusk/config";
import type { ConnectorSchema } from "@dopusk/connector-kit";
import { vpnConnectionSchema } from "@dopusk/connector-vpn/schema";
import type {
  AdminSettings,
  CatalogTerm,
  GovernancePending,
  ImportMemberCandidate,
  ImportMemberOrphan,
  ImportMembersApplyResponse,
  ImportMembersPreviewResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, Json } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditedTransactionOptions,
  type AuditReceipt,
  auditedTransaction,
} from "../audit";
import { requireAdmin, type UserActor } from "../auth";
import { catalogAccessLevels } from "../catalog/levels";
import { toTerm } from "../catalog/service";
import type { Clock } from "../clock";
import { getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import { lockPersonSystemAccess } from "../external-accounts/snapshot-presence";
import { createGovernanceRequest } from "../governance/request";
import { derivesAccountFromLogin } from "../grants/derived-account";
import {
  type ImportedVpnDevice,
  type ImportedVpnProtocol,
  insertImportedGrantDevices,
  insertMissingImportedGrantDevices,
  parseImportedVpnDevices,
} from "../grants/devices";
import { insertDirectSource } from "../grants/sources";
import type { OutboxService } from "../outbox";
import { composeFullName } from "../people/sync";
import { normalizeAccountIdentifiers } from "../reconcile";
import { getSettings } from "../settings";
import {
  lockSettings,
  readMemberImportApproval,
  readReconcileModeRequiresApproval,
} from "../settings/read-key";
import { getSystemSnapshotMeta } from "../snapshot";
import { parseImportAccountList } from "./account-lists";
import { forbiddenGroupNames, isForbiddenGroup } from "./group-policy";
import { linkedMemberImportScope } from "./groups";
import {
  type AccountRow,
  attachAccountToPerson,
  draftPerson,
  loadPeopleForMembers,
  lockImportPeople,
  matchExistingPerson,
  type PeopleContext,
  type PersonRef,
  type PlannedMember,
  RetryImportWithPeopleError,
  registerPerson,
} from "./person-match";

type ImportDb = DopuskDatabase | Transaction<DB>;

type AccessRow = Pick<
  Selectable<Entitlement>,
  | "id"
  | "system_id"
  | "code"
  | "name"
  | "external_ref"
  | "approval_class"
  | "term_policy"
  | "default_term_days"
  | "max_term_days"
  | "managed_by"
  | "reconcile_mode"
  | "revision"
>;

export type MemberImportResult =
  | ImportMembersApplyResponse
  | (ImportMembersApplyResponse & GovernancePending);

export interface MemberImportOptions {
  config: AppConfig;
  outbox?: OutboxService;
  clock?: Clock;
  correlationId?: string;
  secretValues?: readonly string[];
  // Creates a person under a numbered login instead of holding the account back.
  createPossibleDuplicates?: boolean;
}

// Account lists of the system's `connection.import`; an account is matched by login or external id.
interface ImportRules {
  connection: SystemConfig["connection"] | undefined;
  schema: ConnectorSchema | undefined;
  forbiddenGroups: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  service: ReadonlySet<string>;
  legacy: ReadonlySet<string>;
  external: ReadonlySet<string>;
  linkedAccountsOnly: boolean;
  materializeImportedGrants: boolean;
  // The snapshot holds no account objects: a member belongs to the person whose login it carries.
  derivedLogins: boolean;
}

interface OpenGrant {
  readonly id: string;
  readonly origin: string;
}

interface AccessPlan {
  row: AccessRow;
  externalObject: string | null;
  vpnProtocol?: ImportedVpnProtocol;
  term: CatalogTerm;
  memberCount: number;
  toImport: PlannedMember[];
  skipped: number;
  orphans: ImportMemberOrphan[];
}

interface ImportPlan {
  plans: AccessPlan[];
  accounts: ReadonlyMap<string, AccountRow>;
  openPairs: Map<string, OpenGrant>;
}

interface ImportHierarchy {
  schema: ConnectorSchema;
  existingLevels: Map<string, string>;
  importedLevels: Map<string, string>;
}

interface LoadedAccesses {
  systemId: string;
  systemCode: string;
  systemName: string;
  connectorType: string;
  rows: AccessRow[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_IMPORT_LOCK_ATTEMPTS = 10;
const OPEN_GRANT_STATUSES = ["pending", "active", "revoking"] as const;
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = normalizeEmail(value);
  return normalized.length > 0 ? normalized : null;
}

function normalizeIdentifier(value: string): string {
  return normalizeEmail(value);
}

function auditOptions(
  admin: UserActor,
  options: MemberImportOptions,
  clock: Clock,
): AuditedTransactionOptions {
  return {
    actor: admin,
    clock,
    correlationId: options.correlationId,
    secretValues: options.secretValues,
  };
}

function importRules(accesses: LoadedAccesses, config: AppConfig): ImportRules {
  const system = config.systems.find((entry) => entry.code === accesses.systemCode);
  const connection = system?.type === accesses.connectorType ? system.connection : undefined;
  const schema = getConnectorSchema(accesses.connectorType, connection);
  const linkedScope = linkedMemberImportScope(schema);
  const hasObjectScope = schema?.supportsGroupImport && schema.inScope;
  if (
    (linkedScope || hasObjectScope || schema?.groupImportExcluded) &&
    accesses.rows.some((row) => {
      const object = externalObject(row);
      return (
        object === null ||
        linkedScope?.has(object) === false ||
        schema?.inScope?.(connection, object) === false ||
        schema?.groupImportExcluded?.(object) === true
      );
    })
  ) {
    throw new AppError("validation", "Access item is outside the configured member import scope", {
      issues: [
        { path: "entitlementIds", message: "Select access items allowed for member import" },
      ],
    });
  }
  const excluded = parseImportAccountList(system?.connection, "excludeAccounts");
  if (linkedScope && !schema?.importLoginAllowed) {
    for (const name of normalizeAccountIdentifiers(schema?.membershipProtectedAccounts ?? [])) {
      excluded.add(name);
    }
  }
  return {
    connection,
    schema,
    forbiddenGroups: forbiddenGroupNames(system?.connection),
    excluded,
    service: parseImportAccountList(system?.connection, "serviceAccounts"),
    legacy: parseImportAccountList(system?.connection, "legacyAccounts"),
    external: parseImportAccountList(system?.connection, "externalAccounts"),
    linkedAccountsOnly: linkedScope !== undefined,
    materializeImportedGrants: schema?.materializeImportedGrants === true,
    derivedLogins: schema !== undefined && derivesAccountFromLogin(schema),
  };
}

function memberImportOutbox(rules: ImportRules, outbox?: OutboxService): OutboxService | undefined {
  if (!rules.materializeImportedGrants) return undefined;
  if (!outbox) throw new AppError("internal", "Member import requires an outbox");
  return outbox;
}

function listed(set: ReadonlySet<string>, ...identifiers: Array<string | null>): boolean {
  return identifiers.some((id) => id !== null && set.has(normalizeIdentifier(id)));
}

async function loadAccesses(
  db: ImportDb,
  ids: readonly number[],
  lock: boolean,
): Promise<LoadedAccesses> {
  let query = db
    .selectFrom("entitlement")
    .select([
      "id",
      "system_id",
      "code",
      "name",
      "external_ref",
      "approval_class",
      "term_policy",
      "default_term_days",
      "max_term_days",
      "managed_by",
      "reconcile_mode",
      "revision",
    ])
    .where("id", "in", ids.map(String));
  if (lock) {
    // Locked in id order, so concurrent imports of the same access never deadlock.
    query = query.forUpdate();
  }
  const found = new Map(
    (await query.orderBy("id", "asc").execute()).map((row) => [Number(row.id), row]),
  );
  const rows: AccessRow[] = [];
  for (const id of ids) {
    const row = found.get(id);
    if (!row) {
      throw new AppError("not_found", `Access item ${id} not found`);
    }
    rows.push(row);
  }
  const systemId = rows[0]?.system_id;
  if (systemId === undefined || rows.some((row) => row.system_id !== systemId)) {
    throw new AppError("validation", "Access items must belong to one system", {
      issues: [{ path: "entitlementIds", message: "Select access items of one system" }],
    });
  }
  const system = await db
    .selectFrom("target_system")
    .select(["code", "name", "connector_type"])
    .where("id", "=", systemId)
    .executeTakeFirstOrThrow();
  return {
    systemId,
    systemCode: system.code,
    systemName: system.name,
    connectorType: system.connector_type,
    rows,
  };
}

function externalObject(row: AccessRow): string | null {
  const ref = row.external_ref;
  return isPlainRecord(ref) && typeof ref.object === "string" && ref.object.trim() !== ""
    ? ref.object
    : null;
}

function memberLevel(attrs: Json | undefined): string | null {
  return isPlainRecord(attrs) ? nonEmpty(attrs.level) : null;
}

function vpnEndpointProtocol(
  rules: ImportRules,
  object: string | null,
  groupAttr: Json | undefined,
): ImportedVpnProtocol | undefined {
  if (!rules.schema?.capabilities.includes("devices") || object === null) {
    return undefined;
  }
  const parsedConn = vpnConnectionSchema.safeParse(rules.connection);
  const configured =
    parsedConn.success && Object.hasOwn(parsedConn.data.endpoints, object)
      ? parsedConn.data.endpoints[object]?.protocol
      : undefined;
  const rawSnapshot = isPlainRecord(groupAttr) ? groupAttr.protocol : undefined;
  const fromSnapshot: ImportedVpnProtocol | undefined =
    rawSnapshot === "openvpn" || rawSnapshot === "wireguard" || rawSnapshot === "amneziawg"
      ? rawSnapshot
      : undefined;
  if (configured !== undefined && fromSnapshot !== undefined && configured !== fromSnapshot) {
    throw new AppError(
      "conflict",
      `VPN endpoint "${object}" protocol differs between config and snapshot`,
    );
  }
  return configured ?? fromSnapshot;
}

// Devices a member of a system that stores devices carries in the snapshot.
function snapshotDevices(
  access: AccessPlan,
  rules: ImportRules,
  member: PlannedMember,
): { endpoint: string; devices: ImportedVpnDevice[] } | undefined {
  if (!rules.schema?.capabilities.includes("devices")) return undefined;
  const rawDevices = isPlainRecord(member.memberAttrs) ? member.memberAttrs.devices : undefined;
  if (rawDevices === undefined) return undefined;
  if (access.externalObject === null || access.vpnProtocol === undefined) {
    throw new AppError(
      "conflict",
      `VPN endpoint "${access.externalObject ?? access.row.code}" protocol is unavailable`,
    );
  }
  return {
    endpoint: access.externalObject,
    devices: parseImportedVpnDevices(access.vpnProtocol, member.memberAttrs),
  };
}

async function loadImportHierarchy(
  db: ImportDb,
  accesses: LoadedAccesses,
  rules: ImportRules,
  now: Date,
): Promise<ImportHierarchy | undefined> {
  const schema = getConnectorSchema(accesses.connectorType, rules.connection);
  if (!schema?.ancestors || !schema.levels) return undefined;
  const ancestors = new Set(
    accesses.rows.flatMap((row) => schema.ancestors?.(externalObject(row) ?? "") ?? []),
  );
  if (ancestors.size === 0) return undefined;

  const object = sql<string>`${sql.ref("entitlement.external_ref")} ->> 'object'`;
  const grants = await db
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select([
      "access_grant.person_id",
      object.as("object"),
      sql<
        string | null
      >`coalesce(${sql.ref("access_grant.level")}, ${sql.ref("entitlement.external_ref")} ->> 'level')`.as(
        "level",
      ),
    ])
    .where("entitlement.system_id", "=", accesses.systemId)
    .where(object, "in", [...ancestors])
    .where("access_grant.status", "=", "active")
    .where("access_grant.valid_from", "<=", now)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
    .execute();
  return {
    schema,
    existingLevels: new Map(
      grants.flatMap((grant) =>
        grant.level === null ? [] : [[`${grant.person_id}:${grant.object}`, grant.level]],
      ),
    ),
    importedLevels: new Map(),
  };
}

function isCovered(
  hierarchy: ImportHierarchy | undefined,
  access: AccessPlan,
  member: PlannedMember,
  personId: string | undefined,
): boolean {
  const object = externalObject(access.row);
  if (!hierarchy || object === null || member.level === null) return false;
  const ladder = hierarchy.schema.levels?.(object) ?? [];
  const rank = ladder.indexOf(member.level);
  return (
    rank >= 0 &&
    (hierarchy.schema.ancestors?.(object) ?? []).some((ancestor) => {
      const imported = hierarchy.importedLevels.get(`${ancestor}:${member.externalId}`);
      const existing = hierarchy.existingLevels.get(`${personId}:${ancestor}`);
      return ladder.indexOf(imported ?? existing ?? "") >= rank;
    })
  );
}

function recordImportedLevel(
  hierarchy: ImportHierarchy | undefined,
  access: AccessPlan,
  member: PlannedMember,
): void {
  const object = externalObject(access.row);
  if (hierarchy && object !== null && member.level !== null) {
    hierarchy.importedLevels.set(`${object}:${member.externalId}`, member.level);
  }
}

function importOrder(
  rows: readonly AccessRow[],
  hierarchy: ImportHierarchy | undefined,
): readonly AccessRow[] {
  const ancestors = hierarchy?.schema.ancestors;
  if (!ancestors) return rows;
  return [...rows].sort(
    (left, right) =>
      ancestors(externalObject(left) ?? "").length - ancestors(externalObject(right) ?? "").length,
  );
}

function recordPlannedOrphan(
  access: AccessPlan,
  member: PlannedMember,
  reason: ImportMemberOrphan["reason"],
  candidate?: ImportMemberCandidate,
): void {
  access.orphans.push({
    entitlementId: Number(access.row.id),
    externalId: member.externalId,
    ...(member.login === null ? {} : { login: member.login }),
    reason,
    ...(candidate ? { candidate } : {}),
  });
}

async function loadPlans(
  db: ImportDb,
  systemId: string,
  isIdentitySystem: boolean,
  connectorType: string,
  rows: readonly AccessRow[],
  settings: AdminSettings,
  rules: ImportRules,
  hierarchy: ImportHierarchy | undefined,
  lockAccounts = false,
): Promise<ImportPlan> {
  const objects = [
    ...new Set(rows.map(externalObject).filter((object): object is string => object !== null)),
  ];
  const supportsDevices = rules.schema?.capabilities.includes("devices") === true;
  const groupRows =
    (rules.forbiddenGroups.size > 0 || supportsDevices) && objects.length > 0
      ? await db
          .selectFrom("external_object")
          .select(["external_id", "attrs"])
          .where("system_id", "=", systemId)
          .where("kind", "=", "group")
          .where("external_id", "in", objects)
          .execute()
      : [];
  const groupAttrs = new Map(groupRows.map((row) => [row.external_id, row.attrs]));
  const memberRows =
    objects.length === 0
      ? []
      : await db
          .selectFrom("external_object as member")
          .leftJoin("external_object as account", (join) =>
            join
              .onRef("account.system_id", "=", "member.system_id")
              .on("account.kind", "=", "account")
              .onRef("account.external_id", "=", "member.external_id"),
          )
          .select([
            "member.parent_external_id",
            "member.external_id",
            "member.name as member_name",
            "member.attrs as member_attrs",
            "account.attrs as account_attrs",
          ])
          .where("member.system_id", "=", systemId)
          .where("member.kind", "=", "membership")
          .where("member.parent_external_id", "in", objects)
          .where(sql<boolean>`member.attrs ->> 'state' is distinct from 'pending'`)
          .orderBy("member.external_id", "asc")
          .execute();
  const memberIds = [...new Set(memberRows.map((row) => row.external_id))];
  const accountRows =
    memberIds.length === 0
      ? []
      : await db
          .selectFrom("external_account")
          .select(["id", "external_id", "person_id", "disabled_at"])
          .where("system_id", "=", systemId)
          .where("external_id", "in", memberIds)
          .$if(lockAccounts, (qb) => qb.orderBy("id").forUpdate())
          .execute();
  const openGrantRows = await db
    .selectFrom("access_grant")
    .select(["person_id", "entitlement_id", "id", "origin"])
    .where(
      "entitlement_id",
      "in",
      rows.map((row) => row.id),
    )
    .where("status", "in", [...OPEN_GRANT_STATUSES])
    .execute();

  const membersByObject = new Map<string, typeof memberRows>();
  for (const row of memberRows) {
    const members = membersByObject.get(row.parent_external_id) ?? [];
    members.push(row);
    membersByObject.set(row.parent_external_id, members);
  }
  const accountByExternalId = new Map(accountRows.map((row) => [row.external_id, row]));
  const openPairs = new Map(
    openGrantRows.map(
      (row) =>
        [`${row.person_id}:${row.entitlement_id}`, { id: row.id, origin: row.origin }] as const,
    ),
  );

  const plans = importOrder(rows, hierarchy).map((row) => {
    const object = externalObject(row);
    const members =
      object !== null && !isForbiddenGroup(rules.forbiddenGroups, object, groupAttrs.get(object))
        ? (membersByObject.get(object) ?? [])
        : [];
    const policy = catalogAccessLevels(connectorType, row.external_ref, rules.connection);
    const entitlementId = Number(row.id);
    const toImport: PlannedMember[] = [];
    const orphans: ImportMemberOrphan[] = [];
    let skipped = 0;

    for (const member of members) {
      const attrs = isPlainRecord(member.account_attrs) ? member.account_attrs : {};
      const login = nonEmpty(member.member_name) ?? nonEmpty(attrs.login);
      const account = accountByExternalId.get(member.external_id);
      if (
        attrs.bot === true ||
        listed(rules.excluded, login, member.external_id) ||
        (rules.linkedAccountsOnly &&
          (attrs.tokenAccount === true ||
            account?.disabled_at != null ||
            (rules.schema?.memberImportRequiresLoginRole &&
              (attrs.canLogin !== true ||
                !isPlainRecord(member.member_attrs) ||
                member.member_attrs.canLogin !== true)))) ||
        rules.schema?.importLoginAllowed?.(
          rules.connection,
          rules.linkedAccountsOnly ? member.external_id : login,
        ) === false
      ) {
        skipped += 1;
        continue;
      }
      const email = rules.linkedAccountsOnly ? null : normalizedEmail(attrs.email);
      const personId = account?.person_id ?? null;
      const orphan = (reason: ImportMemberOrphan["reason"]): void => {
        orphans.push({
          entitlementId,
          externalId: member.external_id,
          ...(login !== null ? { login } : {}),
          reason,
        });
      };
      if (attrs.external === true) {
        orphan("external_member");
        continue;
      }
      if (attrs.enabled === false || account?.disabled_at != null) {
        orphan("disabled");
        continue;
      }
      if (
        supportsDevices &&
        isPlainRecord(member.member_attrs) &&
        member.member_attrs.unmanaged === true
      ) {
        if (personId === null) {
          orphan("no_email");
        } else {
          skipped += 1;
        }
        continue;
      }
      const linkByLogin = rules.derivedLogins && personId === null && login !== null;
      if (personId === null && !linkByLogin && (rules.linkedAccountsOnly || email === null)) {
        orphan(
          rules.materializeImportedGrants || rules.derivedLogins ? "unlinked_account" : "no_email",
        );
        continue;
      }
      const openGrant = personId === null ? undefined : openPairs.get(`${personId}:${row.id}`);
      if (openGrant !== undefined && !supportsDevices) {
        skipped += 1;
        continue;
      }
      const actualLevel = memberLevel(member.member_attrs);
      const actualRole = isPlainRecord(member.member_attrs)
        ? nonEmpty(member.member_attrs.memberRole)
        : null;
      const expectedRole = isPlainRecord(row.external_ref)
        ? (nonEmpty(row.external_ref.memberRole) ?? "MEMBER")
        : "MEMBER";
      const levelAllowed =
        policy === undefined || (actualLevel !== null && policy.levels.includes(actualLevel));
      if (
        (rules.materializeImportedGrants && policy === undefined) ||
        (!levelAllowed && !hierarchy) ||
        (actualRole !== null && actualRole !== expectedRole)
      ) {
        orphan("level_not_allowed");
        continue;
      }
      toImport.push({
        externalId: member.external_id,
        login,
        email,
        linkByEmail: email !== null && (!isIdentitySystem || attrs.emailVerified === true),
        linkByLogin,
        fullName:
          nonEmpty(attrs.fullName) ?? composeFullName(attrs.firstName, attrs.lastName, "firstLast"),
        title: nonEmpty(attrs.title),
        team: nonEmpty(attrs.team),
        accountId: account?.id ?? null,
        level: policy !== undefined ? actualLevel : null,
        memberAttrs: member.member_attrs,
        orphanReason: levelAllowed ? undefined : "level_not_allowed",
      });
    }

    return {
      row,
      externalObject: object,
      vpnProtocol: vpnEndpointProtocol(
        rules,
        object,
        object === null ? undefined : groupAttrs.get(object),
      ),
      term: row.managed_by === "leads" ? { perpetual: true } : toTerm(row, settings),
      memberCount: members.length,
      toImport,
      skipped,
      orphans,
    };
  });

  return { plans, accounts: accountByExternalId, openPairs };
}

async function loadPeople(
  db: ImportDb,
  systemId: string,
  plan: ImportPlan,
  withLogins = true,
): Promise<PeopleContext> {
  return loadPeopleForMembers(
    db,
    systemId,
    plan.plans.flatMap((access) => access.toImport),
    plan.accounts,
    withLogins,
  );
}

// Mirrors the apply loop without writing. `confirmedHierarchy` tracks the levels of the import
// that also creates people for possible duplicates.
function previewAccess(
  access: AccessPlan,
  openPairs: ReadonlyMap<string, OpenGrant>,
  rules: ImportRules,
  people: PeopleContext,
  hierarchy: ImportHierarchy | undefined,
  confirmedHierarchy: ImportHierarchy | undefined,
): { count: number; covered: number; possibleDuplicates: number; newPeople: number } {
  let count = 0;
  let covered = 0;
  let possibleDuplicates = 0;
  let newPeople = 0;
  for (const member of access.toImport) {
    const matched = matchExistingPerson(member, people);
    if (
      matched?.person.status !== "disabled" &&
      isCovered(hierarchy, access, member, matched?.person.id)
    ) {
      covered += 1;
      continue;
    }
    if (member.orphanReason) {
      recordPlannedOrphan(access, member, member.orphanReason);
      continue;
    }
    if (matched) {
      if (matched.person.status === "disabled") {
        continue;
      }
      if (matched.kind !== "linked") {
        people.withAccount.add(matched.person.id);
        people.accountOwner.set(member.externalId, matched.person.id);
      }
      if (openPairs.has(`${matched.person.id}:${access.row.id}`)) {
        continue;
      }
    } else {
      if (member.email === null) {
        recordPlannedOrphan(access, member, "unlinked_account");
        continue;
      }
      const draft = draftPerson(member, member.email, rules, people);
      if (draft.candidate) {
        recordPlannedOrphan(access, member, "possible_duplicate", draft.candidate);
        if (!isCovered(confirmedHierarchy, access, member, undefined)) {
          possibleDuplicates += 1;
          recordImportedLevel(confirmedHierarchy, access, member);
        }
        continue;
      }
      registerPerson(
        people,
        member,
        {
          id: `new:${member.externalId}`,
          login: draft.login,
          kind: draft.kind,
          status: "active",
          ownerId: null,
        },
        { login: draft.login, fullName: draft.fullName },
      );
      newPeople += 1;
    }
    count += 1;
    recordImportedLevel(hierarchy, access, member);
    recordImportedLevel(confirmedHierarchy, access, member);
  }
  return { count, covered, possibleDuplicates, newPeople };
}

// A person has at most one account per system. A disabled person gets neither the account nor
// a grant: the membership stays as extra access for the reconciler.
async function resolvePerson(
  trx: Transaction<DB>,
  systemId: string,
  member: PlannedMember,
  rules: ImportRules,
  people: PeopleContext,
  createPossibleDuplicates: boolean,
  now: Date,
): Promise<
  | { person: PersonRef; created: boolean }
  | { candidate: ImportMemberCandidate }
  | { unlinked: true }
  | null
> {
  const matched = matchExistingPerson(member, people);
  if (matched) {
    if (matched.person.status === "disabled") {
      return null;
    }
    if (matched.kind !== "linked") {
      await attachAccountToPerson(trx, systemId, member, matched.person.id, now);
      people.withAccount.add(matched.person.id);
      people.accountOwner.set(member.externalId, matched.person.id);
    }
    return { person: matched.person, created: false };
  }

  if (member.email === null) return { unlinked: true };
  const draft = draftPerson(member, member.email, rules, people);
  if (draft.candidate && !createPossibleDuplicates) {
    return { candidate: draft.candidate };
  }

  const created = await trx
    .insertInto("person")
    .values({
      login: draft.login,
      full_name: draft.fullName,
      email: member.linkByEmail ? member.email : null,
      title: member.title,
      team: member.team,
      kind: draft.kind,
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person: PersonRef = {
    id: created.id,
    login: draft.login,
    kind: draft.kind,
    status: "active",
    ownerId: null,
  };
  registerPerson(people, member, person, {
    id: Number(created.id),
    login: draft.login,
    fullName: draft.fullName,
  });
  await attachAccountToPerson(trx, systemId, member, person.id, now);
  return { person, created: true };
}

export async function previewMemberImport(
  db: DopuskDatabase,
  actor: Actor | null,
  entitlementIds: readonly number[],
  options: MemberImportOptions,
): Promise<ImportMembersPreviewResponse> {
  requireAdmin(actor);
  const ids = [...new Set(entitlementIds)];
  const accesses = await loadAccesses(db, ids, false);
  const rules = importRules(accesses, options.config);
  const meta = await getSystemSnapshotMeta(db, accesses.systemId);
  if (meta.snapshotMissing || meta.snapshotAt === null) {
    return {
      snapshotAt: null,
      snapshotMissing: true,
      grants: [],
      orphans: [],
      termRange: { perpetualCount: 0 },
    };
  }

  const hierarchy = await loadImportHierarchy(
    db,
    accesses,
    rules,
    (options.clock ?? systemClock).now(),
  );
  const plan = await loadPlans(
    db,
    accesses.systemId,
    accesses.systemCode === options.config.auth.identitySystem,
    accesses.connectorType,
    accesses.rows,
    await getSettings(db),
    rules,
    hierarchy,
  );
  const people = await loadPeople(db, accesses.systemId, plan);
  const days = plan.plans.flatMap((access) =>
    !access.term.perpetual && access.term.defaultDays !== undefined
      ? [access.term.defaultDays]
      : [],
  );
  const confirmedHierarchy = hierarchy && {
    ...hierarchy,
    importedLevels: new Map<string, string>(),
  };
  let newPeople = 0;
  const grants = plan.plans.map((access) => {
    const outcome = previewAccess(
      access,
      plan.openPairs,
      rules,
      people,
      hierarchy,
      confirmedHierarchy,
    );
    newPeople += outcome.newPeople;
    return {
      entitlementId: Number(access.row.id),
      entitlementName: access.row.name,
      count: outcome.count,
      ...(outcome.covered > 0 ? { covered: outcome.covered } : {}),
      ...(outcome.possibleDuplicates > 0 ? { possibleDuplicates: outcome.possibleDuplicates } : {}),
      perpetual: access.term.perpetual,
      ...(!access.term.perpetual && access.term.defaultDays !== undefined
        ? { defaultDays: access.term.defaultDays }
        : {}),
    };
  });
  return {
    snapshotAt: meta.snapshotAt.toISOString(),
    snapshotMissing: false,
    grants,
    orphans: plan.plans.flatMap((access) => access.orphans),
    ...(newPeople > 0 ? { newPeople } : {}),
    termRange: {
      perpetualCount: plan.plans.filter((access) => access.term.perpetual).length,
      ...(days.length > 0 ? { minDays: Math.min(...days), maxDays: Math.max(...days) } : {}),
    },
  };
}

function assertSnapshotPresent(
  meta: { snapshotMissing: boolean; snapshotAt: Date | null },
  systemCode: string,
): void {
  if (meta.snapshotMissing || meta.snapshotAt === null) {
    throw new AppError(
      "conflict",
      `System "${systemCode}" has no snapshot yet; refresh it before importing members`,
      { reason: "snapshot_missing" },
    );
  }
}

function canonicalImportValue(value: unknown): string {
  if (value instanceof Map) {
    return canonicalImportValue(
      [...value.entries()].sort(([a], [b]) => {
        const left = String(a);
        const right = String(b);
        return left < right ? -1 : left > right ? 1 : 0;
      }),
    );
  }
  if (value instanceof Set) return canonicalImportValue([...value].sort());
  if (Array.isArray(value)) return `[${value.map(canonicalImportValue).join(",")}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === "object" && value !== null) {
    const record = Object.fromEntries(Object.entries(value));
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalImportValue(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function compareImportValue(a: unknown, b: unknown): number {
  const left = canonicalImportValue(a);
  const right = canonicalImportValue(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

async function importFingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalImportValue(value));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function importOutcome(
  trx: Transaction<DB>,
  plan: ImportPlan,
  sourcePeople: PeopleContext,
  rules: ImportRules,
  sourceHierarchy: ImportHierarchy | undefined,
  createPossibleDuplicates: boolean,
) {
  const people: PeopleContext = {
    byEmail: new Map(sourcePeople.byEmail),
    byLogin: new Map(sourcePeople.byLogin),
    byId: new Map(sourcePeople.byId),
    accountOwner: new Map(sourcePeople.accountOwner),
    withAccount: new Set(sourcePeople.withAccount),
    loginOwners: new Map(sourcePeople.loginOwners),
  };
  const hierarchy = sourceHierarchy && {
    ...sourceHierarchy,
    importedLevels: new Map(sourceHierarchy.importedLevels),
  };
  const openPairs = new Map(plan.openPairs);
  const grantIds = [
    ...new Set(
      [...openPairs.values()].filter((grant) => grant.origin === "import").map((grant) => grant.id),
    ),
  ];
  const storedDevices =
    grantIds.length === 0
      ? []
      : await trx
          .selectFrom("vpn_device")
          .select(["grant_id", "public_key", "cert_serial", "cert_issuer"])
          .where("grant_id", "in", grantIds)
          .execute();
  const deviceKeys = new Map<string, Set<string>>();
  for (const device of storedDevices) {
    const keys = deviceKeys.get(device.grant_id) ?? new Set<string>();
    if (device.public_key !== null) keys.add(`key:${device.public_key}`);
    if (device.cert_serial !== null) keys.add(`cert:${device.cert_issuer}:${device.cert_serial}`);
    deviceKeys.set(device.grant_id, keys);
  }
  const grants: unknown[] = [];
  const peopleCreated: unknown[] = [];
  const links: unknown[] = [];
  const candidates: unknown[] = [];
  const deviceUpdates: unknown[] = [];
  const modeChanges: unknown[] = [];
  for (const access of plan.plans) {
    if (access.row.reconcile_mode === "off")
      modeChanges.push({ entitlementId: Number(access.row.id), from: "off", to: "observe" });
    for (const member of access.toImport) {
      const coveredMatch = hierarchy ? matchExistingPerson(member, people) : null;
      if (
        coveredMatch?.person.status !== "disabled" &&
        isCovered(hierarchy, access, member, coveredMatch?.person.id)
      )
        continue;
      if (member.orphanReason) continue;
      const matched = matchExistingPerson(member, people);
      let person: PersonRef;
      let needsLink = false;
      if (matched) {
        if (matched.person.status === "disabled") continue;
        person = matched.person;
        if (matched.kind !== "linked") {
          needsLink = true;
          people.withAccount.add(person.id);
          people.accountOwner.set(member.externalId, person.id);
        }
      } else {
        if (member.email === null) continue;
        const draft = draftPerson(member, member.email, rules, people);
        if (draft.candidate)
          candidates.push({
            entitlementId: Number(access.row.id),
            externalId: member.externalId,
            candidate: { id: draft.candidate.id, login: draft.candidate.login },
          });
        if (draft.candidate && !createPossibleDuplicates) continue;
        person = {
          id: `new:${member.externalId}`,
          login: draft.login,
          kind: draft.kind,
          status: "active",
          ownerId: null,
        };
        peopleCreated.push({
          id: person.id,
          login: draft.login,
          fullName: draft.fullName,
          kind: draft.kind,
          email: member.linkByEmail ? member.email : null,
          title: member.title,
          team: member.team,
        });
        registerPerson(people, member, person, { login: draft.login, fullName: draft.fullName });
      }
      const pair = `${person.id}:${access.row.id}`;
      const open = openPairs.get(pair);
      const devices =
        !open || open.origin === "import" ? snapshotDevices(access, rules, member) : undefined;
      if (devices) devices.devices.sort(compareImportValue);
      if (open) {
        if (needsLink)
          links.push({
            externalId: member.externalId,
            accountId: member.accountId,
            personId: person.id,
          });
        if (open.origin === "import" && devices) {
          const known = deviceKeys.get(open.id) ?? new Set<string>();
          const missing = devices.devices.filter(
            (device) =>
              !known.has(
                device.protocol === "openvpn"
                  ? `cert:${device.certIssuer}:${device.certSerial}`
                  : `key:${device.publicKey}`,
              ),
          );
          if (missing.length > 0)
            deviceUpdates.push({ grantId: open.id, endpoint: devices.endpoint, devices: missing });
        }
        continue;
      }
      grants.push({
        entitlementId: Number(access.row.id),
        personId: person.id,
        externalId: member.externalId,
        accountId: member.accountId,
        level: member.level,
        termDays: access.term.perpetual ? null : (access.term.defaultDays ?? 0),
        devices,
      });
      openPairs.set(pair, { id: `new:${pair}`, origin: "import" });
      recordImportedLevel(hierarchy, access, member);
    }
  }
  const sorted = (entries: unknown[]) => entries.sort(compareImportValue);
  return {
    grants: sorted(grants),
    people: sorted(peopleCreated),
    links: sorted(links),
    candidates: sorted(candidates),
    deviceUpdates: sorted(deviceUpdates),
    modeChanges: sorted(modeChanges),
  };
}

export async function applyMemberImportInTransaction(
  ctx: AuditedTransactionContext,
  admin: UserActor,
  entitlementIds: readonly number[],
  options: MemberImportOptions,
  forceLockPersonIds: ReadonlySet<string>,
  approvedFingerprint?: string,
  approvedPlan?: unknown,
): Promise<
  | {
      result: MemberImportResult;
      audits: [AuditReceipt, ...AuditReceipt[]];
    }
  | { result: ImportMembersApplyResponse & GovernancePending; audit: AuditReceipt }
> {
  const { trx, audit: record, clock } = ctx;
  await lockSettings(trx);
  const now = clock.now();
  const ids = [...new Set(entitlementIds)];
  const previewAccesses = await loadAccesses(trx, ids, false);
  await trx
    .selectFrom("target_system")
    .select("id")
    .where("id", "=", previewAccesses.systemId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const previewRules = importRules(previewAccesses, options.config);
  memberImportOutbox(previewRules, options.outbox);
  assertSnapshotPresent(
    await getSystemSnapshotMeta(trx, previewAccesses.systemId),
    previewAccesses.systemCode,
  );
  const previewHierarchy = await loadImportHierarchy(trx, previewAccesses, previewRules, now);
  const previewSettings = await getSettings(trx);
  const previewPlan = await loadPlans(
    trx,
    previewAccesses.systemId,
    previewAccesses.systemCode === options.config.auth.identitySystem,
    previewAccesses.connectorType,
    previewAccesses.rows,
    previewSettings,
    previewRules,
    previewHierarchy,
  );
  const previewPeople = await loadPeople(trx, previewAccesses.systemId, previewPlan, false);
  // Lock people before entitlements and accounts to match createRequest and snapshot order.
  const lockedPeople = await lockImportPeople(trx, previewPeople, forceLockPersonIds);

  const accesses = await loadAccesses(trx, ids, true);
  const rules = importRules(accesses, options.config);
  const outbox = memberImportOutbox(rules, options.outbox);
  assertSnapshotPresent(await getSystemSnapshotMeta(trx, accesses.systemId), accesses.systemCode);
  const hierarchy = await loadImportHierarchy(trx, accesses, rules, now);
  const settings = await getSettings(trx);
  const plan = await loadPlans(
    trx,
    accesses.systemId,
    accesses.systemCode === options.config.auth.identitySystem,
    accesses.connectorType,
    accesses.rows,
    settings,
    rules,
    hierarchy,
    true,
  );
  const people = await loadPeople(trx, accesses.systemId, plan);
  const missingIds = [...people.byId.keys()].filter((id) => !lockedPeople.has(id));
  if (missingIds.length > 0) {
    throw new RetryImportWithPeopleError(missingIds);
  }

  const adminPersonId = String(admin.personId);
  const containsOwnAccount = plan.plans.some((access) =>
    access.toImport.some((member) => {
      const person = matchExistingPerson(member, people)?.person;
      return person?.id === adminPersonId || person?.ownerId === adminPersonId;
    }),
  );
  const importPolicy =
    approvedFingerprint === undefined ? await readMemberImportApproval(trx) : "off";
  const modeApproval =
    approvedFingerprint === undefined ? await readReconcileModeRequiresApproval(trx) : false;
  const needsApproval =
    importPolicy === "all" ||
    (importPolicy === "own_account" && containsOwnAccount) ||
    (modeApproval && plan.plans.some((access) => access.row.reconcile_mode === "off"));
  if (approvedFingerprint !== undefined || needsApproval) {
    const outcome = await importOutcome(
      trx,
      plan,
      people,
      rules,
      hierarchy,
      options.createPossibleDuplicates === true,
    );
    const storedOutcome = JSON.parse(JSON.stringify(outcome)) as Json;
    const fingerprint = await importFingerprint(storedOutcome);
    if (approvedFingerprint !== undefined) {
      if (
        !isPlainRecord(approvedPlan) ||
        !Array.isArray(approvedPlan.links) ||
        (await importFingerprint(approvedPlan)) !== approvedFingerprint
      ) {
        throw new AppError("conflict", "Invalid governance import plan", {
          reason: "stale_revision",
        });
      }
      const accounts = await trx
        .selectFrom("external_account")
        .select(["external_id", "person_id"])
        .where("system_id", "=", accesses.systemId)
        .execute();
      const owners = new Map(accounts.map((account) => [account.external_id, account.person_id]));
      const outstanding = approvedPlan.links.filter(
        (link: unknown) =>
          !isPlainRecord(link) ||
          typeof link.externalId !== "string" ||
          typeof link.personId !== "string" ||
          owners.get(link.externalId) !== link.personId,
      );
      const expected = { ...approvedPlan, links: outstanding };
      if (fingerprint !== (await importFingerprint(expected))) {
        throw new AppError("conflict", "Member import changed since it was requested", {
          reason: "stale_revision",
        });
      }
    }
    if (approvedFingerprint === undefined) {
      const existing = await trx
        .selectFrom("governance_request")
        .select("id")
        .where("kind", "=", "member_import")
        .where("status", "=", "pending")
        .where("system_id", "=", accesses.systemId)
        .where(
          sql<boolean>`payload->'entitlementIds' @> ${JSON.stringify(ids)}::jsonb AND payload->'entitlementIds' <@ ${JSON.stringify(ids)}::jsonb`,
        )
        .where(
          sql<boolean>`coalesce(payload->>'createPossibleDuplicates', 'false') = ${String(options.createPossibleDuplicates === true)}`,
        )
        .limit(1)
        .executeTakeFirst();
      if (existing)
        throw new AppError("conflict", "Member import already requested", {
          reason: "already_requested",
        });
      const pending = await createGovernanceRequest(ctx, admin, {
        kind: "member_import",
        systemId: accesses.systemId,
        containsOwnAccount,
        payload: {
          entitlementIds: ids,
          createPossibleDuplicates: options.createPossibleDuplicates === true,
          fingerprint,
          plan: storedOutcome,
        },
        summary: {
          system: accesses.systemCode,
          systemName: accesses.systemName,
          entitlementIds: ids,
          memberCount: outcome.grants.length,
          entitlements: accesses.rows.map((row) => ({
            id: Number(row.id),
            name: row.name,
            code: row.code,
          })),
        },
      });
      return {
        result: {
          ...pending.result,
          created: 0,
          skipped: 0,
          byEntitlement: [],
          orphans: [],
          emptyEntitlements: [],
        },
        audit: pending.audit,
      };
    }
  }

  const report: ImportMembersApplyResponse = {
    created: 0,
    skipped: 0,
    byEntitlement: [],
    orphans: [],
    emptyEntitlements: [],
  };
  const receipts: AuditReceipt[] = [];

  for (const access of plan.plans) {
    const entitlementId = Number(access.row.id);
    const expiresAt = access.term.perpetual
      ? null
      : new Date(now.getTime() + (access.term.defaultDays ?? 0) * DAY_MS);
    let createdCount = 0;
    let skippedCount = access.skipped;
    let covered = 0;
    for (const member of access.toImport) {
      const matched = hierarchy ? matchExistingPerson(member, people) : null;
      if (
        matched?.person.status !== "disabled" &&
        isCovered(hierarchy, access, member, matched?.person.id)
      ) {
        covered += 1;
        continue;
      }
      if (member.orphanReason) {
        recordPlannedOrphan(access, member, member.orphanReason);
        continue;
      }
      const resolved = await resolvePerson(
        trx,
        accesses.systemId,
        member,
        rules,
        people,
        options.createPossibleDuplicates === true,
        now,
      );
      if (resolved === null) {
        skippedCount += 1;
        continue;
      }
      if ("unlinked" in resolved) {
        recordPlannedOrphan(access, member, "unlinked_account");
        continue;
      }
      if ("candidate" in resolved) {
        recordPlannedOrphan(access, member, "possible_duplicate", resolved.candidate);
        continue;
      }
      const { person, created } = resolved;
      const pair = `${person.id}:${access.row.id}`;
      const openGrant = plan.openPairs.get(pair);
      if (openGrant) {
        skippedCount += 1;
        // Serials assigned in the agent after the import grant was created would otherwise be
        // revoked by the next device sync, which sends only the devices stored here.
        if (openGrant.origin === "import") {
          const devices = snapshotDevices(access, rules, member);
          if (devices) {
            const added = await insertMissingImportedGrantDevices(
              trx,
              {
                grantId: openGrant.id,
                personId: person.id,
                systemId: accesses.systemId,
                endpoint: devices.endpoint,
              },
              devices.devices,
              now,
            );
            if (added.length > 0) {
              receipts.push(
                await record({
                  action: AUDIT_ACTION.IMPORT_APPLIED,
                  objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
                  objectId: Number(openGrant.id),
                  details: {
                    system: accesses.systemCode,
                    entitlementId,
                    code: access.row.code,
                    personId: Number(person.id),
                    personLogin: person.login,
                    externalId: member.externalId,
                    devicesImported: added.length,
                  },
                }),
              );
            }
          }
        }
        continue;
      }
      await lockPersonSystemAccess(trx, person.id, accesses.systemId, {
        entitlementIds: [access.row.id],
      });
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: access.row.id,
          request_item_id: null,
          origin: "import",
          status: "active",
          valid_from: now,
          expires_at: expiresAt,
          level: member.level,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await insertDirectSource(trx, {
        grantId: grant.id,
        requestItemId: null,
        level: member.level,
        expiresAt,
        createdAt: now,
      });
      let devicesImported = 0;
      const devices = snapshotDevices(access, rules, member);
      if (devices) {
        devicesImported = await insertImportedGrantDevices(
          trx,
          {
            grantId: grant.id,
            personId: person.id,
            systemId: accesses.systemId,
            endpoint: devices.endpoint,
          },
          devices.devices,
          now,
        );
      }
      await outbox?.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "active",
        expiresAt,
        requestedBy: admin.personId,
      });
      plan.openPairs.set(pair, { id: grant.id, origin: "import" });
      recordImportedLevel(hierarchy, access, member);
      createdCount += 1;
      report.created += 1;
      receipts.push(
        await record({
          action: AUDIT_ACTION.IMPORT_APPLIED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(grant.id),
          details: {
            system: accesses.systemCode,
            entitlementId,
            code: access.row.code,
            personId: Number(person.id),
            personLogin: person.login,
            externalId: member.externalId,
            expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
            ...(member.level !== null ? { level: member.level } : {}),
            ...(devicesImported > 0 ? { devicesImported } : {}),
            personCreated: created,
          },
        }),
      );
    }

    const modeSwitched = access.row.reconcile_mode === "off";
    if (modeSwitched) {
      await trx
        .updateTable("entitlement")
        .set({ reconcile_mode: "observe", revision: access.row.revision + 1 })
        .where("id", "=", access.row.id)
        .execute();
    }
    report.skipped += skippedCount;
    report.byEntitlement.push({
      entitlementId,
      created: createdCount,
      skipped: skippedCount,
      ...(covered > 0 ? { covered } : {}),
    });
    report.orphans.push(...access.orphans);
    if (access.memberCount === 0) {
      report.emptyEntitlements.push(entitlementId);
    }
    receipts.push(
      await record({
        action: AUDIT_ACTION.IMPORT_APPLIED,
        objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
        objectId: entitlementId,
        details: {
          system: accesses.systemCode,
          code: access.row.code,
          created: createdCount,
          skipped: skippedCount,
          ...(covered > 0 ? { covered } : {}),
          orphans: access.orphans.length,
          empty: access.memberCount === 0,
          ...(modeSwitched
            ? {
                reconcileMode: { before: "off", after: "observe" },
                revision: access.row.revision + 1,
              }
            : {}),
        },
      }),
    );
  }

  const summary = await record({
    action: AUDIT_ACTION.IMPORT_APPLIED,
    objectType: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
    objectId: Number(accesses.systemId),
    details: {
      created: report.created,
      skipped: report.skipped,
      orphans: report.orphans.length,
      emptyEntitlements: report.emptyEntitlements.length,
      entitlements: plan.plans.length,
    },
  });
  return { result: report, audits: [summary, ...receipts] };
}

export async function applyMemberImport(
  db: DopuskDatabase,
  actor: Actor | null,
  entitlementIds: readonly number[],
  options: MemberImportOptions,
): Promise<MemberImportResult> {
  const admin = requireAdmin(actor);
  const clock = options.clock ?? systemClock;
  const forceLockPersonIds = new Set<string>();
  for (let attempt = 1; attempt <= MAX_IMPORT_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await auditedTransaction(db, auditOptions(admin, options, clock), (ctx) =>
        applyMemberImportInTransaction(ctx, admin, entitlementIds, options, forceLockPersonIds),
      );
    } catch (error) {
      if (!(error instanceof RetryImportWithPeopleError)) throw error;
      if (attempt === MAX_IMPORT_LOCK_ATTEMPTS) {
        throw new AppError("conflict", "Member import exceeded lock retry limit");
      }
      for (const id of error.personIds) forceLockPersonIds.add(id);
    }
  }
  throw new AppError("conflict", "Member import exceeded lock retry limit");
}
