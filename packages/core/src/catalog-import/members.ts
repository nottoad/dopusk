import { type AppConfig, normalizeEmail, type SystemConfig, systemClock } from "@dopusk/config";
import type { ConnectorSchema } from "@dopusk/connector-kit";
import { vpnConnectionSchema } from "@dopusk/connector-vpn/schema";
import type {
  AdminSettings,
  CatalogTerm,
  ImportMemberCandidate,
  ImportMemberOrphan,
  ImportMembersApplyResponse,
  ImportMembersPreviewResponse,
  PersonKind,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, Json } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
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
import { derivedAccount, derivesAccountFromLogin } from "../grants/derived-account";
import {
  type ImportedVpnDevice,
  type ImportedVpnProtocol,
  insertImportedGrantDevices,
  insertMissingImportedGrantDevices,
  parseImportedVpnDevices,
} from "../grants/devices";
import type { OutboxService } from "../outbox";
import { normalizeAccountIdentifiers } from "../reconcile";
import { getSettings } from "../settings";
import { getSystemSnapshotMeta } from "../snapshot";
import { parseImportAccountList } from "./account-lists";
import { forbiddenGroupNames, isForbiddenGroup } from "./group-policy";
import { linkedMemberImportScope } from "./groups";
import {
  type IdentityLookup,
  type IdentitySource,
  linkIdentityAccount,
  lookupIdentityAccounts,
} from "./identity-accounts";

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

export interface MemberImportOptions {
  config: AppConfig;
  outbox?: OutboxService;
  clock?: Clock;
  correlationId?: string;
  secretValues?: readonly string[];
  // Creates a separate person instead of holding the account back.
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
  identity: IdentitySource;
}

interface PlannedMember {
  externalId: string;
  login: string | null;
  email: string | null;
  linkByEmail: boolean;
  linkByLogin: boolean;
  fullName: string | null;
  title: string | null;
  team: string | null;
  accountId: string | null;
  level: string | null;
  memberAttrs: Json | undefined;
  orphanReason?: ImportMemberOrphan["reason"];
  // Set for a derived member whose login no person has.
  identity?: IdentityLookup;
}

interface OpenGrant {
  readonly id: string;
  readonly origin: string;
}

interface AccountRow {
  id: string;
  external_id: string;
  person_id: string | null;
  disabled_at: Date | null;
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

interface PersonRef {
  id: string;
  login: string;
  kind: string;
  status: string;
}

// Persons as seen by one import: updated while linking, so an account met in several
// access items keeps its first person.
interface PeopleContext {
  byEmail: Map<string, PersonRef[]>;
  byLogin: Map<string, PersonRef>;
  byId: Map<string, PersonRef>;
  accountOwner: Map<string, string | null>;
  withAccount: Set<string>;
  loginOwners: Map<string, ImportMemberCandidate>;
  foldedLogins: Map<string, ImportMemberCandidate>;
}

interface LoadedAccesses {
  systemId: string;
  systemCode: string;
  connectorType: string;
  rows: AccessRow[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_IMPORT_LOCK_ATTEMPTS = 10;
const OPEN_GRANT_STATUSES = ["pending", "active", "revoking"] as const;
// Employee and guest emails are unique; a second account of such a person becomes `legacy`.
const EMAIL_OWNER_KINDS: ReadonlySet<string> = new Set(["employee", "guest"]);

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

function accountProfile(attrs: Record<string, unknown>) {
  const names = [nonEmpty(attrs.firstName), nonEmpty(attrs.lastName)]
    .filter((part): part is string => part !== null)
    .join(" ");
  return {
    email: normalizedEmail(attrs.email),
    fullName: nonEmpty(attrs.fullName) ?? (names.length > 0 ? names : null),
    title: nonEmpty(attrs.title),
    team: nonEmpty(attrs.team),
  };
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
    identity: {
      system: config.auth.identitySystem,
      excluded: parseImportAccountList(
        config.systems.find((entry) => entry.code === config.auth.identitySystem)?.connection,
        "excludeAccounts",
      ),
    },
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
    .select(["code", "connector_type"])
    .where("id", "=", systemId)
    .executeTakeFirstOrThrow();
  return { systemId, systemCode: system.code, connectorType: system.connector_type, rows };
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
        ...accountProfile(attrs),
        externalId: member.external_id,
        login,
        email,
        linkByEmail: email !== null && (!isIdentitySystem || attrs.emailVerified === true),
        linkByLogin,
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

  await attachIdentityAccounts(db, rules, plans, lockAccounts);
  return { plans, accounts: accountByExternalId, openPairs };
}

// A derived member whose login nobody has may become a person from the sign-in account of that name.
async function attachIdentityAccounts(
  db: ImportDb,
  rules: ImportRules,
  plans: readonly AccessPlan[],
  lock: boolean,
): Promise<void> {
  const members = plans.flatMap((access) => access.toImport).filter((member) => member.linkByLogin);
  const logins = [...new Set(members.flatMap((member) => member.login ?? []))];
  if (logins.length === 0) return;
  const taken = new Set(
    (await db.selectFrom("person").select("login").where("login", "in", logins).execute()).map(
      (row) => row.login,
    ),
  );
  const lookups = await lookupIdentityAccounts(
    db,
    rules.identity,
    logins.filter((login) => !taken.has(login)),
    lock,
  );
  for (const member of members) {
    const found = member.login === null ? undefined : lookups.get(member.login);
    if (!found) continue;
    member.identity = found;
    if ("account" in found) {
      Object.assign(member, accountProfile(found.account.attrs));
      member.linkByEmail = member.email !== null && found.account.attrs.emailVerified === true;
    }
  }
}

function emptyPeople(): PeopleContext {
  return {
    byEmail: new Map(),
    byLogin: new Map(),
    byId: new Map(),
    accountOwner: new Map(),
    withAccount: new Set(),
    loginOwners: new Map(),
    foldedLogins: new Map(),
  };
}

async function loadPeople(
  db: ImportDb,
  systemId: string,
  plan: ImportPlan,
  withLogins = true,
): Promise<PeopleContext> {
  const members = plan.plans.flatMap((access) => access.toImport);
  if (members.length === 0) {
    return emptyPeople();
  }
  const emails = [
    ...new Set(
      members.flatMap((member) =>
        member.linkByEmail && member.email !== null ? [member.email] : [],
      ),
    ),
  ];
  const linkedIds = [
    ...new Set(
      members
        .map((member) => plan.accounts.get(member.externalId)?.person_id ?? null)
        .filter((id): id is string => id !== null),
    ),
  ];
  const accountLogins = [
    ...new Set(
      members.flatMap((member) =>
        member.linkByLogin && member.login !== null ? [member.login] : [],
      ),
    ),
  ];
  const personColumns = ["id", "login", "kind", "email", "status"] as const;
  const [emailOwners, linkedPersons, loginOwners, linkedAccounts, loginRows] = await Promise.all([
    emails.length === 0
      ? []
      : db.selectFrom("person").select(personColumns).where("email", "in", emails).execute(),
    linkedIds.length === 0
      ? []
      : db.selectFrom("person").select(personColumns).where("id", "in", linkedIds).execute(),
    accountLogins.length === 0
      ? []
      : db.selectFrom("person").select(personColumns).where("login", "in", accountLogins).execute(),
    db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", systemId)
      .where("person_id", "is not", null)
      .execute(),
    withLogins ? db.selectFrom("person").select(["id", "login", "full_name"]).execute() : [],
  ]);

  const people = emptyPeople();
  for (const row of [...emailOwners, ...linkedPersons]) {
    if (people.byId.has(row.id)) {
      continue;
    }
    const person: PersonRef = { id: row.id, login: row.login, kind: row.kind, status: row.status };
    people.byId.set(person.id, person);
    if (row.email !== null) {
      const key = normalizeEmail(row.email);
      if (key.length > 0) {
        people.byEmail.set(key, [...(people.byEmail.get(key) ?? []), person]);
      }
    }
  }
  for (const row of loginOwners) {
    const person = people.byId.get(row.id) ?? {
      id: row.id,
      login: row.login,
      kind: row.kind,
      status: row.status,
    };
    people.byId.set(person.id, person);
    people.byLogin.set(derivedAccount(person).login, person);
  }
  for (const row of linkedAccounts) {
    if (row.person_id !== null) {
      people.withAccount.add(row.person_id);
    }
  }
  for (const row of loginRows) {
    rememberLogin(people, { id: Number(row.id), login: row.login, fullName: row.full_name });
  }
  for (const [externalId, account] of plan.accounts) {
    people.accountOwner.set(externalId, account.person_id);
  }
  return people;
}

function rememberLogin(people: PeopleContext, owner: ImportMemberCandidate): void {
  people.loginOwners.set(owner.login, owner);
  people.foldedLogins.set(owner.login.toLowerCase(), owner);
}

class RetryImportWithPeopleError extends Error {
  readonly personIds: readonly string[];

  constructor(personIds: readonly string[]) {
    super("Retry member import after pre-locking discovered people");
    this.personIds = personIds;
  }
}

// Lock candidates in one ordered batch before accounts; recheck after account locks.
async function lockImportPeople(
  trx: Transaction<DB>,
  people: PeopleContext,
  forceLockPersonIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const ids = [...new Set([...people.byId.keys(), ...forceLockPersonIds])];
  if (ids.length === 0) return new Set();
  const rows = await trx
    .selectFrom("person")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  return new Set(rows.map((row) => row.id));
}

async function attachAccountToPerson(
  trx: Transaction<DB>,
  systemId: string,
  member: PlannedMember,
  personId: string,
): Promise<void> {
  if (member.accountId === null) {
    await trx
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: member.externalId,
        login: member.login,
        person_id: personId,
        created_by_dopusk: false,
      })
      .onConflict((oc) =>
        oc
          .columns(["system_id", "external_id"])
          .doUpdateSet({ person_id: personId })
          .where("external_account.person_id", "is", null),
      )
      .execute();
    return;
  }
  await trx
    .updateTable("external_account")
    .set({ person_id: personId })
    .where("id", "=", member.accountId)
    .where("person_id", "is", null)
    .execute();
}

function matchExistingPerson(
  member: PlannedMember,
  people: PeopleContext,
): { kind: "linked" | "email" | "login"; person: PersonRef } | null {
  const linkedId = people.accountOwner.get(member.externalId) ?? null;
  if (linkedId !== null) {
    const linked = people.byId.get(linkedId);
    if (!linked) {
      throw new AppError("internal", `Person ${linkedId} of an account not found`);
    }
    return { kind: "linked", person: linked };
  }

  if (member.linkByLogin) {
    const person = member.login === null ? undefined : people.byLogin.get(member.login);
    return person && person.status !== "disabled" && !people.withAccount.has(person.id)
      ? { kind: "login", person }
      : null;
  }

  if (!member.linkByEmail || member.email === null) {
    return null;
  }
  const matches = people.byEmail.get(member.email) ?? [];
  const single = matches.length === 1 ? matches[0] : undefined;
  if (single && !people.withAccount.has(single.id)) {
    return { kind: "email", person: single };
  }
  return null;
}

// A person for a member nobody matches. `candidate` holds the login the member would take.
function draftPerson(
  member: PlannedMember,
  email: string,
  rules: ImportRules,
  people: PeopleContext,
): { login: string; fullName: string; kind: PersonKind; candidate?: ImportMemberCandidate } {
  const matches = member.linkByEmail ? (people.byEmail.get(email) ?? []) : [];
  const identifiers = [member.login, member.externalId] as const;
  let kind: PersonKind = listed(rules.service, ...identifiers)
    ? "service"
    : listed(rules.legacy, ...identifiers)
      ? "legacy"
      : listed(rules.external, ...identifiers)
        ? "guest"
        : "employee";
  if (EMAIL_OWNER_KINDS.has(kind) && matches.some((person) => EMAIL_OWNER_KINDS.has(person.kind))) {
    kind = "legacy";
  }

  const base = member.login ?? email.split("@")[0] ?? member.externalId;
  let login = base;
  for (let suffix = 2; people.loginOwners.has(login); suffix += 1) {
    login = `${base}-${suffix}`;
  }
  return {
    login,
    fullName: member.fullName ?? base,
    kind,
    candidate: people.loginOwners.get(base),
  };
}

// A derived login must stay equal to the gateway account, so it is never numbered. A duplicate
// shows by a confirmed address or by a login that differs only in letter case.
function derivedDuplicate(
  member: PlannedMember,
  login: string,
  people: PeopleContext,
): ImportMemberCandidate | undefined {
  const holder =
    member.linkByEmail && member.email !== null
      ? people.byEmail.get(member.email)?.find((person) => person.kind !== "service")
      : undefined;
  return (
    (holder && people.loginOwners.get(holder.login)) ?? people.foldedLogins.get(login.toLowerCase())
  );
}

// What an import does with a member nobody matches: report it, or create the drafted person.
function planNewPerson(
  member: PlannedMember,
  rules: ImportRules,
  people: PeopleContext,
): { orphan: ImportMemberOrphan["reason"] } | ReturnType<typeof draftPerson> {
  if (!member.linkByLogin) {
    return member.email === null
      ? { orphan: "unlinked_account" }
      : draftPerson(member, member.email, rules, people);
  }
  const { identity, login } = member;
  if (identity === undefined || login === null || people.loginOwners.has(login)) {
    return { orphan: "unlinked_account" };
  }
  if ("refusal" in identity) return { orphan: identity.refusal };
  if (member.email === null) return { orphan: "no_email" };
  return {
    ...draftPerson(member, member.email, rules, people),
    candidate: derivedDuplicate(member, login, people),
  };
}

function registerPerson(
  people: PeopleContext,
  member: PlannedMember,
  person: PersonRef,
  owner: ImportMemberCandidate,
): void {
  people.byId.set(person.id, person);
  if (member.linkByEmail && member.email !== null) {
    people.byEmail.set(member.email, [...(people.byEmail.get(member.email) ?? []), person]);
  }
  people.withAccount.add(person.id);
  people.accountOwner.set(member.externalId, person.id);
  rememberLogin(people, owner);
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
      const draft = planNewPerson(member, rules, people);
      if ("orphan" in draft) {
        recordPlannedOrphan(access, member, draft.orphan);
        continue;
      }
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
        { id: `new:${member.externalId}`, login: draft.login, kind: draft.kind, status: "active" },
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
): Promise<
  | { person: PersonRef; created: boolean }
  | { candidate: ImportMemberCandidate }
  | { orphan: ImportMemberOrphan["reason"] }
  | null
> {
  const matched = matchExistingPerson(member, people);
  if (matched) {
    if (matched.person.status === "disabled") {
      return null;
    }
    if (matched.kind !== "linked") {
      await attachAccountToPerson(trx, systemId, member, matched.person.id);
      people.withAccount.add(matched.person.id);
      people.accountOwner.set(member.externalId, matched.person.id);
    }
    return { person: matched.person, created: false };
  }

  const draft = planNewPerson(member, rules, people);
  if ("orphan" in draft) return draft;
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
  };
  registerPerson(people, member, person, {
    id: Number(created.id),
    login: draft.login,
    fullName: draft.fullName,
  });
  await attachAccountToPerson(trx, systemId, member, person.id);
  if (member.identity && "account" in member.identity) {
    await linkIdentityAccount(trx, member.identity.account, person.id);
  }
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

async function applyMemberImportAttempt(
  db: DopuskDatabase,
  actor: Actor | null,
  entitlementIds: readonly number[],
  options: MemberImportOptions,
  forceLockPersonIds: ReadonlySet<string>,
): Promise<ImportMembersApplyResponse> {
  const admin = requireAdmin(actor);
  const clock = options.clock ?? systemClock;
  return auditedTransaction(
    db,
    auditOptions(admin, options, clock),
    async ({ trx, audit: record }) => {
      const now = clock.now();
      const ids = [...new Set(entitlementIds)];
      const previewAccesses = await loadAccesses(trx, ids, false);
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
      assertSnapshotPresent(
        await getSystemSnapshotMeta(trx, accesses.systemId),
        accesses.systemCode,
      );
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
          );
          if (resolved === null) {
            skippedCount += 1;
            continue;
          }
          if ("orphan" in resolved) {
            recordPlannedOrphan(access, member, resolved.orphan);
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
    },
  );
}

export async function applyMemberImport(
  db: DopuskDatabase,
  actor: Actor | null,
  entitlementIds: readonly number[],
  options: MemberImportOptions,
): Promise<ImportMembersApplyResponse> {
  const forceLockPersonIds = new Set<string>();
  for (let attempt = 1; attempt <= MAX_IMPORT_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await applyMemberImportAttempt(db, actor, entitlementIds, options, forceLockPersonIds);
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
