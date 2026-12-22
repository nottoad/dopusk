import { type EmailTrust, normalizeEmail, type OidcClaimRequirement } from "@dopusk/config";

export { normalizeEmail } from "@dopusk/config";

import type {
  Locale,
  MeResponse,
  PersonKind,
  PersonStatus,
  SignInMethod,
  SignInMethodsResponse,
  SignInMethodUnlinkResponse,
  SignInProviderType,
  UpdateMeBody,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import {
  type Expression,
  type ExpressionBuilder,
  type RawBuilder,
  sql,
  type Transaction,
} from "kysely";
import type { Actor, UserRole } from "./actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditLogger,
  type AuditReceipt,
  auditedTransaction,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "./audit";
import type { Clock } from "./clock";
import { AppError } from "./errors";
import { hasManualAccountLinkFor } from "./external-accounts/manual-link";
import { clearPasswordAccountInstance } from "./external-accounts/set-person";
import { supportedLocale } from "./locale";
import {
  composeFullName,
  lockSyncPeople,
  PERSON_PROFILE_SIGN_IN_SYNC_SOURCE,
  type PersonNameFormat,
  syncPersonProfiles,
} from "./people/sync";
import { readRegistrationSetting, type SettingReadLogger } from "./settings/read-key";

type SignInRejectionCode =
  | "person_disabled"
  | "sign_in_blocked"
  | "registration_closed"
  | "domain_not_allowed"
  | "account_not_linked"
  | "membership_required"
  | "service_identity";

export type SignInMatchStep =
  | "auth_account"
  | "account_link"
  | "external_account"
  | "person_email"
  | "registration_domain"
  | "registration_open";

export interface EvaluateOidcSignInParams {
  action: "sign-in" | "create-user" | "link-account";
  providerId?: string;
  userId?: string;
  sub?: string | null;
  email?: string | null;
  emailVerified: boolean;
  emailTrust?: EmailTrust;
  identitySystem?: string;
  requiredClaim?: OidcClaimRequirement;
  idTokenClaims?: Readonly<Record<string, unknown>> | null;
  clock: Clock;
  logger?: SettingReadLogger;
}

export type OidcSignInDecision =
  | {
      allowed: true;
      matchedStep: SignInMatchStep;
      personId?: string;
    }
  | {
      allowed: false;
      reason: SignInRejectionCode;
    };

export interface ResolvePersonParams {
  sub?: string | null;
  email: string;
  emailVerified: boolean;
  emailTrust?: EmailTrust;
  name?: string | null;
  givenName?: unknown;
  familyName?: unknown;
  nameFormat?: PersonNameFormat;
  preferredUsername?: string | null;
  identitySystem?: string;
  matchedPersonId?: string;
}

export interface SyncSignInPersonProfileParams {
  personId: string;
  userId?: string;
  identitySystem: string;
  providerSystem?: string | null;
  sub?: string | null;
  email?: string | null;
  emailVerified: boolean;
  emailTrust?: EmailTrust;
  givenName?: unknown;
  familyName?: unknown;
  name?: unknown;
  nameFormat?: PersonNameFormat;
  clock: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface SyncSignInPersonProfileResult {
  updated: number;
  emailConflicts: number;
  authUserUpdated: boolean;
}

export function resolveOidcFullName(params: {
  givenName?: unknown;
  familyName?: unknown;
  name?: unknown;
  nameFormat?: PersonNameFormat;
}): string | null {
  const composed = composeFullName(
    params.givenName,
    params.familyName,
    params.nameFormat ?? "lastFirst",
  );
  if (composed !== null) {
    return composed;
  }
  if (typeof params.name !== "string") {
    return null;
  }
  const normalized = params.name.trim().replaceAll(/\s+/g, " ");
  return normalized.length > 0 ? normalized : null;
}

export function resolveTrustedEmailVerified(
  emailTrust: EmailTrust | undefined,
  claimVerified: boolean,
): boolean {
  switch (emailTrust ?? "claim") {
    case "always":
      return true;
    case "never":
      return false;
    case "claim":
      return claimVerified;
  }
}

export interface EnsureIdentityAccountParams {
  identitySystem: string;
  sub: string;
  personId: string;
  login?: string | null;
  clock: Clock;
}

export type UserActor = Extract<Actor, { kind: "user" }>;

export function pickLocaleFromAcceptLanguage(
  header: string | null | undefined,
  fallback: Locale,
): Locale {
  if (!header || header.trim() === "") {
    return fallback;
  }

  const parsed = header
    .split(",")
    .map((entry, index) => {
      const [rawTag = "", ...params] = entry.trim().split(";");
      const primary = rawTag.trim().toLowerCase().split("-")[0] ?? "";
      const qParam = params.find((p) => p.trim().toLowerCase().startsWith("q="));
      let q = 1;
      if (qParam) {
        const parsedQ = Number(qParam.trim().slice(2));
        q = Number.isFinite(parsedQ) && parsedQ >= 0 && parsedQ <= 1 ? parsedQ : 0;
      }
      return { primary, q, index };
    })
    .sort((a, b) => b.q - a.q || a.index - b.index);

  for (const item of parsed) {
    if (item.q <= 0) continue;
    const supported = supportedLocale(item.primary);
    if (supported) {
      return supported;
    }
  }

  return fallback;
}

export function isUserBanned(
  banned: boolean,
  banExpires: Date | string | null | undefined,
  now: Date,
): boolean {
  if (!banned) return false;
  if (banExpires === null || banExpires === undefined) return true;
  const expiresAt = banExpires instanceof Date ? banExpires : new Date(banExpires);
  if (Number.isNaN(expiresAt.getTime())) return true;
  return expiresAt.getTime() > now.getTime();
}

// Whether an imported identity link is trusted through its holder's address (`null` or equal to
// `synced_email`) and import provenance in the system.
export function addressKeepsIdentityLinkTrusted(
  eb: ExpressionBuilder<DB, "external_account">,
  holder: { personIds: readonly Expression<string>[]; email: Expression<string | null> },
): RawBuilder<boolean> {
  const address = sql`${holder.email}::text`;
  return sql<boolean>`coalesce((
    (${address} is null or ${address} = ${eb.ref("external_account.synced_email")})
    and (${eb.ref("external_account.person_imported_at")} is not null or ${eb.exists(
      eb
        .selectFrom("access_grant")
        .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
        .select("access_grant.id")
        .where("access_grant.person_id", "in", holder.personIds)
        .whereRef("entitlement.system_id", "=", "external_account.system_id")
        .where("access_grant.origin", "=", "import"),
    )})
  ), false)`;
}

// Whether sign-in may land on the holder of an identity account: dopusk created the account, the
// snapshot confirms its address, or the holder has no address other than the address this account's
// confirmed snapshot or trusted sign-in wrote into `synced_email`. People import can also write the
// snapshot address of another sign-in provider when it creates the person from that account. A merge
// can rewrite an already-trusted mark to the kept person's final address, with import provenance in the
// system. A manual link is an administrator's claim, not identity proof, so none of this applies to
// it. Sign-in passes the current holder; a merge passes the kept person with the address it will
// hold. Expects `person` joined as the holder of `external_account.person_id`.
export function identityLinkTrustedFor(
  eb: ExpressionBuilder<DB, "external_account">,
  holder: {
    personIds: readonly Expression<string>[];
    email: Expression<string | null>;
    // Whom the account will be linked to; the current holder when omitted.
    accountPersonId?: Expression<string>;
  },
): RawBuilder<boolean> {
  const accountPersonId = holder.accountPersonId ?? sql.ref("external_account.person_id");
  return sql<boolean>`coalesce((
    not ${hasManualAccountLinkFor(accountPersonId)}
    and (
      ${eb.ref("external_account.created_by_dopusk")}
      or ${addressKeepsIdentityLinkTrusted(eb, holder)}
      or ${eb.exists(
        eb
          .selectFrom("external_object")
          .select("external_object.id")
          .whereRef("external_object.system_id", "=", "external_account.system_id")
          .where("external_object.kind", "=", "account")
          .where("external_object.parent_external_id", "=", "")
          .whereRef("external_object.external_id", "=", "external_account.external_id")
          .where(
            sql<boolean>`${sql.ref("external_object.attrs")} @> '{"emailVerified": true}'::jsonb`,
          ),
      )}
    )
  ), false)`;
}

async function findPersonByIdentityExternalAccount(
  db: DopuskDatabase,
  identitySystem: string,
  sub: string,
) {
  return db
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .leftJoin("person", "person.id", "external_account.person_id")
    .leftJoin("auth_user", "auth_user.person_id", "external_account.person_id")
    .select([
      "external_account.person_id as person_id",
      "person.kind as person_kind",
      "person.owner_id as person_owner_id",
      "person.status as person_status",
      "auth_user.id as auth_user_id",
    ])
    .where("target_system.code", "=", identitySystem)
    .where("external_account.external_id", "=", sub)
    .where("external_account.person_id", "is not", null)
    .where((eb) =>
      identityLinkTrustedFor(eb, {
        personIds: [sql.ref("external_account.person_id")],
        email: sql.ref("person.email"),
      }),
    )
    .executeTakeFirst();
}

export async function findEmailIdentity(db: DopuskDatabase, email: string) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    return { user: undefined, person: undefined };
  }
  const [user, person] = await Promise.all([
    db
      .selectFrom("auth_user")
      .select("id")
      .where("auth_user.email", "=", normalizedEmail)
      .executeTakeFirst(),
    db
      .selectFrom("person")
      .leftJoin("auth_user", "auth_user.person_id", "person.id")
      .select(["person.id", "person.status", "auth_user.id as auth_user_id"])
      .where("person.email", "=", normalizedEmail)
      .where("person.kind", "in", ["employee", "guest"])
      .executeTakeFirst(),
  ]);
  return { user, person };
}

function matchesRequiredClaim(
  claims: Readonly<Record<string, unknown>> | null | undefined,
  requirement: OidcClaimRequirement,
): boolean {
  if (!claims || !Object.hasOwn(claims, requirement.claim)) {
    return false;
  }
  const value = claims[requirement.claim];
  if (typeof value === "string") {
    return requirement.anyOf.includes(value);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === "string" && requirement.anyOf.includes(entry));
  }
  return false;
}

export async function evaluateOidcSignIn(
  db: DopuskDatabase,
  params: EvaluateOidcSignInParams,
): Promise<OidcSignInDecision> {
  if (params.requiredClaim && !matchesRequiredClaim(params.idTokenClaims, params.requiredClaim)) {
    return { allowed: false, reason: "membership_required" };
  }
  const emailVerified = resolveTrustedEmailVerified(params.emailTrust, params.emailVerified);
  const normalizedEmail = params.email ? normalizeEmail(params.email) || null : null;
  const identity = normalizedEmail ? await findEmailIdentity(db, normalizedEmail) : undefined;
  if (identity?.user && (params.action === "create-user" || identity.user.id !== params.userId)) {
    return { allowed: false, reason: "account_not_linked" };
  }

  if (params.action === "link-account") {
    if (!params.userId || !emailVerified || !normalizedEmail) {
      return { allowed: false, reason: "account_not_linked" };
    }
    const row = await db
      .selectFrom("auth_user")
      .leftJoin("person", "person.id", "auth_user.person_id")
      .select([
        "auth_user.email",
        "auth_user.email_verified",
        "auth_user.banned",
        "auth_user.ban_expires",
        "auth_user.person_id",
        "person.kind as person_kind",
        "person.owner_id as person_owner_id",
        "person.status as person_status",
      ])
      .where("auth_user.id", "=", params.userId)
      .executeTakeFirst();

    if (!row) {
      return { allowed: false, reason: "account_not_linked" };
    }
    if (row.person_kind === "service" && row.person_owner_id !== null) {
      return { allowed: false, reason: "service_identity" };
    }
    if (isUserBanned(row.banned, row.ban_expires, params.clock.now())) {
      return { allowed: false, reason: "sign_in_blocked" };
    }
    if (row.person_status === "disabled") {
      return { allowed: false, reason: "person_disabled" };
    }
    if (!row.email_verified || normalizeEmail(row.email) !== normalizedEmail) {
      return { allowed: false, reason: "account_not_linked" };
    }
    if (params.providerId) {
      const existingProviderAccount = await db
        .selectFrom("auth_account")
        .select("id")
        .where("user_id", "=", params.userId)
        .where("provider_id", "=", params.providerId)
        .executeTakeFirst();
      if (existingProviderAccount) {
        return { allowed: false, reason: "account_not_linked" };
      }
    }
    return {
      allowed: true,
      matchedStep: "account_link",
      personId: row.person_id ?? undefined,
    };
  }

  if (params.action === "sign-in") {
    if (!params.userId) {
      return { allowed: false, reason: "sign_in_blocked" };
    }
    const row = await db
      .selectFrom("auth_user")
      .leftJoin("person", "person.id", "auth_user.person_id")
      .select([
        "auth_user.banned",
        "auth_user.ban_expires",
        "auth_user.person_id",
        "person.kind as person_kind",
        "person.owner_id as person_owner_id",
        "person.status as person_status",
      ])
      .where("auth_user.id", "=", params.userId)
      .executeTakeFirst();

    if (!row || isUserBanned(row.banned, row.ban_expires, params.clock.now())) {
      return { allowed: false, reason: "sign_in_blocked" };
    }
    if (row.person_kind === "service" && row.person_owner_id !== null) {
      return { allowed: false, reason: "service_identity" };
    }
    if (row.person_status === "disabled") {
      return { allowed: false, reason: "person_disabled" };
    }
    return {
      allowed: true,
      matchedStep: "auth_account",
      personId: row.person_id ?? undefined,
    };
  }

  // Step 2: external_account in auth.identitySystem with that sub
  const sub = params.sub?.trim() || null;
  if (sub && params.identitySystem) {
    const extMatch = await findPersonByIdentityExternalAccount(db, params.identitySystem, sub);
    if (extMatch?.person_id) {
      if (extMatch.person_kind === "service" && extMatch.person_owner_id !== null) {
        return { allowed: false, reason: "service_identity" };
      }
      if (extMatch.person_status === "disabled") {
        return { allowed: false, reason: "person_disabled" };
      }
      if (extMatch.auth_user_id) {
        return { allowed: false, reason: "account_not_linked" };
      }
      return {
        allowed: true,
        matchedStep: "external_account",
        personId: extMatch.person_id,
      };
    }
  }

  // Step 3: verified email matching person.email — only if that person has no auth_user yet
  if (emailVerified && normalizedEmail) {
    const personMatch = identity?.person;
    if (personMatch) {
      if (!personMatch.auth_user_id) {
        if (personMatch.status === "disabled") {
          return { allowed: false, reason: "person_disabled" };
        }
        return {
          allowed: true,
          matchedStep: "person_email",
          personId: personMatch.id,
        };
      }
      const { mode } = await readRegistrationSetting(db, params.logger);
      if (mode === "closed") {
        return { allowed: false, reason: "registration_closed" };
      }
      // Person already has an auth_user and person_email_uq prevents creating a duplicate person
      return { allowed: false, reason: "account_not_linked" };
    }
  }

  // Step 4: registration mode
  if (!normalizedEmail) {
    return { allowed: false, reason: "registration_closed" };
  }
  const registration = await readRegistrationSetting(db, params.logger);
  if (registration.mode === "closed") {
    return { allowed: false, reason: "registration_closed" };
  }
  if (registration.mode === "domain") {
    const parts = normalizedEmail.split("@");
    const domain = parts.length === 2 ? (parts[1] ?? "") : "";
    if (!emailVerified || !registration.allowedDomains.includes(domain)) {
      return { allowed: false, reason: "domain_not_allowed" };
    }
    return { allowed: true, matchedStep: "registration_domain" };
  }

  return { allowed: true, matchedStep: "registration_open" };
}

function sanitizeLoginSeed(raw: string | null | undefined, email: string): string {
  const candidate = raw?.trim() || email.split("@")[0] || "user";
  const cleaned = candidate.replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned.length > 0 ? cleaned : "user";
}

async function allocatePersonLogin(db: DopuskDatabase, seed: string): Promise<string> {
  const existing = await db
    .selectFrom("person")
    .select(["id"])
    .where("login", "=", seed)
    .executeTakeFirst();
  if (!existing) {
    return seed;
  }
  return `${seed}_${crypto.randomUUID().slice(0, 6)}`;
}

export async function resolvePersonForNewAuthUser(
  db: DopuskDatabase,
  params: ResolvePersonParams,
): Promise<string> {
  if (params.matchedPersonId) {
    return params.matchedPersonId;
  }

  const normalizedEmail = normalizeEmail(params.email);
  const sub = params.sub?.trim() || null;
  if (sub && params.identitySystem) {
    const extMatch = await findPersonByIdentityExternalAccount(db, params.identitySystem, sub);
    if (
      extMatch?.person_id &&
      !extMatch.auth_user_id &&
      !(extMatch.person_kind === "service" && extMatch.person_owner_id !== null)
    ) {
      return extMatch.person_id;
    }
  }

  const emailVerified = resolveTrustedEmailVerified(params.emailTrust, params.emailVerified);
  if (emailVerified) {
    const { person: personMatch } = await findEmailIdentity(db, normalizedEmail);
    if (personMatch && !personMatch.auth_user_id) {
      return personMatch.id;
    }
  }

  const loginSeed = sanitizeLoginSeed(params.preferredUsername, normalizedEmail);
  const login = await allocatePersonLogin(db, loginSeed);
  const fullName =
    resolveOidcFullName({
      givenName: params.givenName,
      familyName: params.familyName,
      name: params.name,
      nameFormat: params.nameFormat,
    }) ?? loginSeed;

  const created = await db
    .insertInto("person")
    .values({
      login,
      full_name: fullName,
      email: emailVerified ? normalizedEmail || null : null,
      kind: "employee",
      status: "active",
    })
    .returning(["id"])
    .executeTakeFirstOrThrow();

  return created.id;
}

export async function checkSessionAllowed(
  db: DopuskDatabase,
  userId: string,
  clock: Clock,
): Promise<
  | { ok: true; personId: string | null }
  | { ok: false; reason: "sign_in_blocked" | "person_disabled" | "service_identity" }
> {
  const row = await db
    .selectFrom("auth_user")
    .leftJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.banned",
      "auth_user.ban_expires",
      "auth_user.person_id",
      "person.kind as person_kind",
      "person.status as person_status",
    ])
    .where("auth_user.id", "=", userId)
    .executeTakeFirst();

  if (!row || isUserBanned(row.banned, row.ban_expires, clock.now())) {
    return { ok: false, reason: "sign_in_blocked" };
  }
  if (row.person_kind === "service" && row.person_id !== null) {
    // The owner is read with a row lock: an owner assignment in flight holds the person row
    // until it commits, so this read waits for it and sees the owner. An assignment that starts
    // later finds this auth_user (committed above) and refuses.
    const locked = await db
      .selectFrom("person")
      .select("owner_id")
      .where("id", "=", row.person_id)
      .forShare()
      .executeTakeFirst();
    if (locked && locked.owner_id !== null) {
      return { ok: false, reason: "service_identity" };
    }
  }
  if (row.person_status === "disabled") {
    return { ok: false, reason: "person_disabled" };
  }
  return { ok: true, personId: row.person_id };
}

export async function ensureIdentityExternalAccount(
  db: DopuskDatabase,
  params: EnsureIdentityAccountParams,
): Promise<void> {
  const system = await db
    .selectFrom("target_system")
    .select(["id"])
    .where("code", "=", params.identitySystem)
    .executeTakeFirst();
  if (!system) {
    return;
  }

  const existingBySub = await db
    .selectFrom("external_account")
    .select(["id", "person_id", "login"])
    .where("system_id", "=", system.id)
    .where("external_id", "=", params.sub)
    .executeTakeFirst();

  const existingForPerson = await db
    .selectFrom("external_account")
    .select(["id"])
    .where("system_id", "=", system.id)
    .where("person_id", "=", params.personId)
    .executeTakeFirst();

  if (existingBySub) {
    if (existingBySub.person_id === null && !existingForPerson) {
      await db.transaction().execute(async (trx) => {
        const linked = await trx
          .updateTable("external_account")
          .set({
            person_id: params.personId,
            ...(existingBySub.login === null && params.login ? { login: params.login } : {}),
          })
          .where("id", "=", existingBySub.id)
          .where("person_id", "is", null)
          .returning("id")
          .executeTakeFirst();
        if (linked) await clearPasswordAccountInstance(trx, linked.id, params.clock.now());
      });
    }
    return;
  }

  if (existingForPerson) {
    return;
  }

  await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: params.sub,
      login: params.login ?? null,
      person_id: params.personId,
      created_by_dopusk: false,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

function isAuthUserEmailConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "auth_user_email_key"
  );
}

async function updateAuthUserProfileSafely(
  trx: Transaction<DB>,
  authUserId: string,
  currentEmail: string,
  updates: { email?: string; email_verified?: boolean; name?: string; updated_at: Date },
): Promise<boolean> {
  const next = { ...updates };
  if (next.email !== undefined && next.email !== normalizeEmail(currentEmail)) {
    const taken = await trx
      .selectFrom("auth_user")
      .select("id")
      .where("id", "<>", authUserId)
      .where("email", "=", next.email)
      .limit(1)
      .executeTakeFirst();
    if (taken) {
      delete next.email;
      delete next.email_verified;
    }
  }

  if (next.email === undefined && next.email_verified === undefined && next.name === undefined) {
    return false;
  }

  if (next.email !== undefined) {
    await sql`SAVEPOINT auth_user_profile_email`.execute(trx);
    try {
      await trx.updateTable("auth_user").set(next).where("id", "=", authUserId).execute();
      await sql`RELEASE SAVEPOINT auth_user_profile_email`.execute(trx);
      return true;
    } catch (error) {
      if (!isAuthUserEmailConflict(error)) {
        throw error;
      }
      await sql`ROLLBACK TO SAVEPOINT auth_user_profile_email`.execute(trx);
      await sql`RELEASE SAVEPOINT auth_user_profile_email`.execute(trx);
      delete next.email;
      delete next.email_verified;
      if (next.name === undefined) {
        return false;
      }
    }
  }

  await trx.updateTable("auth_user").set(next).where("id", "=", authUserId).execute();
  return true;
}

export async function syncSignInPersonProfile(
  db: DopuskDatabase,
  params: SyncSignInPersonProfileParams,
): Promise<SyncSignInPersonProfileResult> {
  const sub = params.sub?.trim() || null;
  const providerSystem = params.providerSystem?.trim() || null;
  const identitySystem = params.identitySystem.trim();
  if (!sub || !providerSystem || !identitySystem || providerSystem !== identitySystem) {
    return { updated: 0, emailConflicts: 0, authUserUpdated: false };
  }

  const emailVerified = resolveTrustedEmailVerified(params.emailTrust, params.emailVerified);
  const normalizedEmail = params.email ? normalizeEmail(params.email) || null : null;
  const verifiedEmail = emailVerified && normalizedEmail ? normalizedEmail : null;
  const fullName = resolveOidcFullName({
    givenName: params.givenName,
    familyName: params.familyName,
    name: params.name,
    nameFormat: params.nameFormat,
  });
  if (verifiedEmail === null && fullName === null) {
    return { updated: 0, emailConflicts: 0, authUserUpdated: false };
  }

  let committedTrx: Transaction<DB> | undefined;
  try {
    const outcome = await db.transaction().execute(async (trx) => {
      committedTrx = trx;

      // Lock person first to preserve person -> external_account -> auth_user lock order.
      const lockedPeople = await lockSyncPeople(trx, [params.personId]);
      const person = lockedPeople.get(params.personId);
      if (!person || person.status === "disabled" || (person.merged_into ?? null) !== null) {
        return { updated: 0, emailConflicts: 0, authUserUpdated: false };
      }

      const linkedAccount = await trx
        .selectFrom("external_account")
        .innerJoin("target_system", "target_system.id", "external_account.system_id")
        .select("external_account.id")
        .where("target_system.code", "=", identitySystem)
        .where("external_account.external_id", "=", sub)
        .where("external_account.person_id", "=", params.personId)
        .limit(1)
        .executeTakeFirst();
      if (!linkedAccount) {
        return { updated: 0, emailConflicts: 0, authUserUpdated: false };
      }

      const syncResult = await syncPersonProfiles(
        trx,
        [
          {
            personId: params.personId,
            systemCode: identitySystem,
            accountExternalId: sub,
            profile: {
              email: verifiedEmail,
              fullName,
              title: null,
              team: null,
            },
          },
        ],
        {
          clock: params.clock,
          correlationId: params.correlationId,
          secretValues: params.secretValues,
          source: PERSON_PROFILE_SIGN_IN_SYNC_SOURCE,
          lockedPeople,
        },
      );

      let authUserUpdated = false;
      if (params.userId) {
        const currentPerson = await trx
          .selectFrom("person")
          .select(["email", "full_name"])
          .where("id", "=", params.personId)
          .executeTakeFirst();
        const authUser = await trx
          .selectFrom("auth_user")
          .select(["id", "email", "email_verified", "name"])
          .where("id", "=", params.userId)
          .where("person_id", "=", params.personId)
          .forNoKeyUpdate()
          .executeTakeFirst();

        if (currentPerson && authUser) {
          const authUpdates: {
            email?: string;
            email_verified?: boolean;
            name?: string;
            updated_at: Date;
          } = { updated_at: params.clock.now() };

          if (
            verifiedEmail !== null &&
            currentPerson.email !== null &&
            normalizeEmail(currentPerson.email) === verifiedEmail &&
            (normalizeEmail(authUser.email) !== verifiedEmail || !authUser.email_verified)
          ) {
            authUpdates.email = verifiedEmail;
            authUpdates.email_verified = true;
          }
          if (
            fullName !== null &&
            currentPerson.full_name === fullName &&
            authUser.name !== fullName
          ) {
            authUpdates.name = fullName;
          }

          authUserUpdated = await updateAuthUserProfileSafely(
            trx,
            authUser.id,
            authUser.email,
            authUpdates,
          );
        }
      }

      return {
        updated: syncResult.updated,
        emailConflicts: syncResult.emailConflicts,
        authUserUpdated,
      };
    });

    if (committedTrx) {
      flushTransactionAuditLogs(committedTrx, params.logger);
    }
    return outcome;
  } catch (error) {
    if (committedTrx) {
      discardTransactionAuditLogs(committedTrx);
    }
    throw error;
  }
}

export async function getActorForSession(
  db: DopuskDatabase,
  userId: string,
  clock: Clock,
): Promise<UserActor | null> {
  const row = await db
    .selectFrom("auth_user")
    .innerJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.id as user_id",
      "auth_user.role as role",
      "auth_user.banned as banned",
      "auth_user.ban_expires as ban_expires",
      "auth_user.locale as locale",
      "person.id as person_id",
      "person.login as login",
      "person.status as person_status",
    ])
    .where("auth_user.id", "=", userId)
    .executeTakeFirst();

  if (!row) {
    return null;
  }
  if (isUserBanned(row.banned, row.ban_expires, clock.now())) {
    throw new AppError("unauthenticated", "Sign-in is blocked", { reason: "sign_in_blocked" });
  }
  if (row.person_status === "disabled") {
    throw new AppError("unauthenticated", "Account is disabled", { reason: "person_disabled" });
  }

  const role: UserRole = row.role === "admin" ? "admin" : "user";
  const locale: Locale = supportedLocale(row.locale) ?? "en";

  return {
    kind: "user",
    userId: row.user_id,
    personId: Number(row.person_id),
    login: row.login,
    role,
    locale,
  };
}

export function requireAuth(actor: Actor | null): Actor {
  if (!actor) {
    throw new AppError("unauthenticated", "Authentication required");
  }
  return actor;
}

export function requireAdmin(actor: Actor | null): UserActor {
  const authed = requireAuth(actor);
  if (authed.kind !== "user" || authed.role !== "admin") {
    throw new AppError("forbidden", "Admin role required", { reason: "admin_required" });
  }
  return authed;
}

export async function isOwnerOfEntitlement(
  db: DopuskDatabase,
  personId: number,
  entitlementId: number,
): Promise<boolean> {
  const pid = String(personId);
  const eid = String(entitlementId);

  const direct = await db
    .selectFrom("entitlement_owner")
    .select(["entitlement_id"])
    .where("entitlement_id", "=", eid)
    .where("person_id", "=", pid)
    .executeTakeFirst();
  if (direct) {
    return true;
  }

  const inherited = await db
    .selectFrom("entitlement")
    .innerJoin("system_owner", "system_owner.system_id", "entitlement.system_id")
    .select(["entitlement.id"])
    .where("entitlement.id", "=", eid)
    .where("system_owner.person_id", "=", pid)
    .executeTakeFirst();
  return Boolean(inherited);
}

export async function requireOwnerOf(
  db: DopuskDatabase,
  actor: Actor | null,
  entitlementId: number,
): Promise<UserActor> {
  const authed = requireAuth(actor);
  if (authed.kind !== "user") {
    throw new AppError("forbidden", "Entitlement owner access required", {
      reason: "owner_required",
    });
  }
  const isOwner = await isOwnerOfEntitlement(db, authed.personId, entitlementId);
  if (!isOwner) {
    throw new AppError("forbidden", "Entitlement owner access required", {
      reason: "owner_required",
    });
  }
  return authed;
}

export async function getMe(db: DopuskDatabase, actor: UserActor): Promise<MeResponse> {
  const userRow = await db
    .selectFrom("auth_user")
    .innerJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.role as role",
      "auth_user.email as email",
      "auth_user.locale as locale",
      "auth_user.theme as theme",
      "person.id as person_id",
      "person.login as login",
      "person.full_name as full_name",
      "person.kind as kind",
      "person.status as status",
      "person.title as title",
      "person.team as team",
    ])
    .where("auth_user.id", "=", actor.userId)
    .executeTakeFirst();

  if (!userRow) {
    throw new AppError("unauthenticated", "Authentication required");
  }

  const personId = String(userRow.person_id);
  const ownedRows = await db
    .selectFrom("entitlement")
    .leftJoin("entitlement_owner", (join) =>
      join
        .onRef("entitlement_owner.entitlement_id", "=", "entitlement.id")
        .on("entitlement_owner.person_id", "=", personId),
    )
    .leftJoin("system_owner", (join) =>
      join
        .onRef("system_owner.system_id", "=", "entitlement.system_id")
        .on("system_owner.person_id", "=", personId),
    )
    .select(["entitlement.id as id"])
    .distinct()
    .where((eb) =>
      eb.or([
        eb("entitlement_owner.person_id", "is not", null),
        eb("system_owner.person_id", "is not", null),
      ]),
    )
    .orderBy("entitlement.id", "asc")
    .execute();

  const role: UserRole = userRow.role === "admin" ? "admin" : "user";
  let adminCount: number | undefined;
  if (role === "admin") {
    const countRow = await db
      .selectFrom("auth_user")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("role", "=", "admin")
      .executeTakeFirst();
    adminCount = Number(countRow?.count ?? 0);
  }

  return {
    email: userRow.email,
    person: {
      id: Number(userRow.person_id),
      login: userRow.login,
      fullName: userRow.full_name,
      kind: userRow.kind as PersonKind,
      status: userRow.status as PersonStatus,
      ...(userRow.title !== null ? { title: userRow.title } : {}),
      ...(userRow.team !== null ? { team: userRow.team } : {}),
    },
    role,
    locale: supportedLocale(userRow.locale) ?? "en",
    theme: userRow.theme === "light" || userRow.theme === "dark" ? userRow.theme : "system",
    owns: ownedRows.map((row) => Number(row.id)),
    ...(adminCount !== undefined ? { adminCount } : {}),
  };
}

export async function updateMyProfile(
  db: DopuskDatabase,
  actor: UserActor,
  changes: UpdateMeBody,
  clock: Clock,
): Promise<MeResponse> {
  if (changes.expectedPersonId !== undefined && changes.expectedPersonId !== actor.personId) {
    throw new AppError("conflict", "The session belongs to another user", {
      reason: "session_user_changed",
    });
  }
  await db
    .updateTable("auth_user")
    .set({
      ...(changes.locale !== undefined ? { locale: changes.locale } : {}),
      ...(changes.theme !== undefined ? { theme: changes.theme } : {}),
      updated_at: clock.now(),
    })
    .where("id", "=", actor.userId)
    .execute();

  return getMe(db, actor);
}

export interface SignInProviderInfo {
  id: string;
  name: string;
  type: SignInProviderType;
}

// Only a method of a configured provider lets the person sign in.
function workingSignInMethodIds(
  methods: ReadonlyArray<{ id: string; provider_id: string }>,
  providers: ReadonlyArray<SignInProviderInfo>,
): Set<string> {
  const configured = new Set(providers.map((provider) => provider.id));
  return new Set(
    methods.filter((method) => configured.has(method.provider_id)).map((method) => method.id),
  );
}

// The last working method stays: without it the person could never sign in again. A method of a
// provider removed from the configuration goes while a working one remains.
function unlinkableSignInMethodIds(
  methods: ReadonlyArray<{ id: string; provider_id: string }>,
  providers: ReadonlyArray<SignInProviderInfo>,
): Set<string> {
  const working = workingSignInMethodIds(methods, providers);
  return new Set(
    methods
      .filter((method) => working.size > (working.has(method.id) ? 1 : 0))
      .map((method) => method.id),
  );
}

function toSignInMethods(
  rows: ReadonlyArray<{ id: string; provider_id: string; created_at: Date }>,
  providers: ReadonlyArray<SignInProviderInfo>,
): SignInMethod[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const unlinkable = unlinkableSignInMethodIds(rows, providers);
  return rows.map((row) => {
    const provider = byId.get(row.provider_id);
    return {
      id: row.id,
      providerId: row.provider_id,
      providerName: provider?.name ?? row.provider_id,
      ...(provider ? { type: provider.type } : {}),
      linkedAt: new Date(row.created_at).toISOString(),
      canUnlink: unlinkable.has(row.id),
    };
  });
}

function signInMethodRows(db: DopuskDatabase, userId: string) {
  return db
    .selectFrom("auth_account")
    .select(["id", "provider_id", "created_at"])
    .where("user_id", "=", userId)
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute();
}

export async function listSignInMethods(
  db: DopuskDatabase,
  userId: string,
  providers: ReadonlyArray<SignInProviderInfo>,
): Promise<SignInMethodsResponse> {
  return { items: toSignInMethods(await signInMethodRows(db, userId), providers) };
}

export async function listPersonSignInMethods(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  providers: ReadonlyArray<SignInProviderInfo>,
): Promise<SignInMethodsResponse> {
  requireAdmin(actor);
  const id = String(personId);
  const person = await db.selectFrom("person").select("id").where("id", "=", id).executeTakeFirst();
  if (!person) throw new AppError("not_found", "Person not found");
  const user = await db
    .selectFrom("auth_user")
    .select("id")
    .where("person_id", "=", id)
    .executeTakeFirst();
  return { items: user ? toSignInMethods(await signInMethodRows(db, user.id), providers) : [] };
}

// The user row serializes unlinks of one user: a second caller counts the methods only after
// the first one has committed, so two parallel unlinks cannot both pass the last-method check.
async function removeSignInMethod(
  trx: Transaction<DB>,
  audit: AuditedTransactionContext["audit"],
  target: { userId: string; personId: number; by: "self" | "admin" },
  accountId: string,
  providers: ReadonlyArray<SignInProviderInfo>,
): Promise<{ result: SignInMethodUnlinkResponse; audit: AuditReceipt }> {
  const user = await trx
    .selectFrom("auth_user")
    .select(["id", "email"])
    .where("id", "=", target.userId)
    .forUpdate()
    .executeTakeFirst();
  const methods = await trx
    .selectFrom("auth_account")
    .select(["id", "provider_id", "account_id"])
    .where("user_id", "=", target.userId)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  const method = methods.find((item) => item.id === accountId);
  if (!user || !method) throw new AppError("not_found", "Sign-in method not found");
  if (!unlinkableSignInMethodIds(methods, providers).has(method.id)) {
    throw new AppError("conflict", "The last sign-in method cannot be unlinked", {
      reason: "last_sign_in_method",
    });
  }
  await trx.deleteFrom("auth_account").where("id", "=", method.id).execute();
  const receipt = await audit({
    action: AUDIT_ACTION.AUTH_ACCOUNT_UNLINKED,
    objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
    details: {
      userId: target.userId,
      personId: target.personId,
      userEmail: user.email,
      providerId: method.provider_id,
      accountId: method.account_id,
      by: target.by,
    },
  });
  return { result: { id: method.id, unlinked: true }, audit: receipt };
}

export async function unlinkSignInMethod(
  db: DopuskDatabase,
  actor: UserActor,
  options: {
    accountId: string;
    providers: ReadonlyArray<SignInProviderInfo>;
    clock: Clock;
    correlationId?: string;
    secretValues?: readonly string[];
  },
): Promise<SignInMethodUnlinkResponse> {
  return auditedTransaction(
    db,
    {
      actor,
      clock: options.clock,
      correlationId: options.correlationId,
      secretValues: options.secretValues,
    },
    ({ trx, audit }) =>
      removeSignInMethod(
        trx,
        audit,
        { userId: actor.userId, personId: actor.personId, by: "self" },
        options.accountId,
        options.providers,
      ),
  );
}

export async function unlinkPersonSignInMethod(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  accountId: string,
  options: {
    providers: ReadonlyArray<SignInProviderInfo>;
    clock: Clock;
    correlationId?: string;
    secretValues?: readonly string[];
  },
): Promise<SignInMethodUnlinkResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(
    db,
    {
      actor: admin,
      clock: options.clock,
      correlationId: options.correlationId,
      secretValues: options.secretValues,
    },
    async ({ trx, audit }) => {
      // person -> auth_user -> auth_account, the order sign-in and offboarding take.
      const id = String(personId);
      const person = await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      const user = person
        ? await trx
            .selectFrom("auth_user")
            .select("id")
            .where("person_id", "=", id)
            .executeTakeFirst()
        : undefined;
      if (!person || !user) throw new AppError("not_found", "Person has no sign-in account");
      return removeSignInMethod(
        trx,
        audit,
        { userId: user.id, personId: Number(person.id), by: "admin" },
        accountId,
        options.providers,
      );
    },
  );
}

export type SignInMethodLinkRejection =
  | "membership_required"
  | "sign_in_blocked"
  | "person_disabled"
  | "sign_in_method_in_use";

export interface SignInMethodLinkParams {
  userId: string;
  providerId: string;
  // Known once the provider answered; absent when the link only starts.
  accountId?: string | null;
  requiredClaim?: OidcClaimRequirement;
  idTokenClaims?: Readonly<Record<string, unknown>> | null;
  clock: Clock;
}

// Decision for linking a sign-in method to a live session. The session is the proof of who is
// linking, so no address is compared: the provider's own requirement, the state of the user and
// the uniqueness of the method decide. Another holder of the external account, or a method of
// the same provider the user already holds, refuses the link; nothing is moved between users.
export async function evaluateSignInMethodLink(
  db: DopuskDatabase,
  params: SignInMethodLinkParams,
): Promise<{ allowed: true } | { allowed: false; reason: SignInMethodLinkRejection }> {
  if (params.requiredClaim && !matchesRequiredClaim(params.idTokenClaims, params.requiredClaim)) {
    return { allowed: false, reason: "membership_required" };
  }
  const user = await db
    .selectFrom("auth_user")
    .leftJoin("person", "person.id", "auth_user.person_id")
    .select(["auth_user.banned", "auth_user.ban_expires", "person.status as person_status"])
    .where("auth_user.id", "=", params.userId)
    .executeTakeFirst();

  if (!user || isUserBanned(user.banned, user.ban_expires, params.clock.now())) {
    return { allowed: false, reason: "sign_in_blocked" };
  }
  if (user.person_status === "disabled") {
    return { allowed: false, reason: "person_disabled" };
  }

  const accountId = params.accountId?.trim() || null;
  const held = await db
    .selectFrom("auth_account")
    .select("id")
    .where("provider_id", "=", params.providerId)
    .where((eb) =>
      eb.or([
        eb("user_id", "=", params.userId),
        ...(accountId ? [eb("account_id", "=", accountId)] : []),
      ]),
    )
    .limit(1)
    .executeTakeFirst();

  return held ? { allowed: false, reason: "sign_in_method_in_use" } : { allowed: true };
}
